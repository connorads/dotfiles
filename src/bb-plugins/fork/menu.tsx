import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useSdk } from '@get-bb/plugin-sdk/app';
import { ChipPopover } from '@bb-plugins/chip';
import type { ForkPlan, ModelChoice, Placement, ReasoningLevel } from './fork.ts';

export interface MenuSource { threadId: string; sourceSeqEnd?: number }

interface Props {
  source: MenuSource;
  returnFocus: HTMLElement | null;
  onRun: (plan: ForkPlan) => void;
  onClose: () => void;
}

interface Model { model: string; label: string; efforts: ReasoningLevel[]; defaultEffort: ReasoningLevel | null }

const levels = new Set<string>(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode']);
const isLevel = (value: string): value is ReasoningLevel => levels.has(value);

const width = 380;
// Centred near the top. The focus to return to is often the composer, and the
// popover would otherwise sit under it at the bottom of the window.
function centred() {
  const w = Math.min(width, window.innerWidth - 24);
  return { width: w, top: Math.round(window.innerHeight * 0.15), left: (window.innerWidth - w) / 2, origin: 'top center' };
}

async function loadModels(sdk: ReturnType<typeof useSdk>, threadId: string): Promise<Model[]> {
  const thread = await sdk.threads.get({ threadId });
  const options = await sdk.providers.models(thread.environmentId
    ? { providerId: thread.providerId, environmentId: thread.environmentId }
    : { providerId: thread.providerId });
  if (options.modelLoadError) throw new Error(options.modelLoadError.detail ?? options.modelLoadError.code);
  return options.models.map(entry => ({
    model: entry.model,
    label: entry.displayName,
    efforts: entry.supportedReasoningEfforts.map(effort => effort.reasoningEffort).filter(isLevel),
    defaultEffort: isLevel(entry.defaultReasoningEffort) ? entry.defaultReasoningEffort : null,
  }));
}

type Step = { kind: 'main' } | { kind: 'model' } | { kind: 'effort'; model: Model };

function Row({ keys, label, detail, onPick }: { keys: string; label: string; detail?: string; onPick: () => void }) {
  return <button type="button" className="fork-menu-row" onClick={onPick}>
    <kbd>{keys}</kbd><span>{label}</span>{detail ? <span className="fork-menu-detail">{detail}</span> : null}
  </button>;
}

export function ForkMenu({ source, returnFocus, onRun, onClose }: Props) {
  const sdk = useSdk();
  const [step, setStep] = useState<Step>({ kind: 'main' });
  const [model, setModel] = useState<ModelChoice | null>(null);
  const [models, setModels] = useState<Model[] | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (step.kind !== 'model' || models) return;
    let live = true;
    loadModels(sdk, source.threadId).then(list => { if (live) setModels(list); }, cause => { if (live) setModelError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { live = false; };
  }, [step.kind, models, sdk, source.threadId]);

  // A step swaps its rows out; focus the new first row so keys still reach the dialog.
  useEffect(() => {
    dialog.current?.querySelector<HTMLButtonElement>('.fork-menu-row')?.focus();
  }, [step, models]);

  const run = (placement: Placement) => {
    onRun({
      sourceThreadId: source.threadId,
      ...(source.sourceSeqEnd === undefined ? {} : { sourceSeqEnd: source.sourceSeqEnd }),
      placement,
      ...(model ? { model } : {}),
    });
  };
  // A failed load is retried each time the model step opens.
  const openModels = () => { setModelError(null); setStep({ kind: 'model' }); };
  const pickModel = (entry: Model, effort: ReasoningLevel | null) => {
    setModel({ model: entry.model, label: effort ? `${entry.label} · ${effort}` : entry.label, ...(effort ? { reasoningLevel: effort } : {}) });
    setStep({ kind: 'main' });
  };

  function keyboard(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    const onRow = event.target instanceof HTMLButtonElement;
    const digit = /^[1-9]$/u.test(event.key) ? Number(event.key) : null;
    const handled = () => event.preventDefault();
    switch (step.kind) {
      case 'model':
        if (digit !== null && models?.[digit - 1]) { handled(); setStep({ kind: 'effort', model: models[digit - 1]! }); }
        else if (event.key === 'x') { handled(); setModel(null); setStep({ kind: 'main' }); }
        return;
      case 'effort':
        if (digit !== null && step.model.efforts[digit - 1]) { handled(); pickModel(step.model, step.model.efforts[digit - 1]!); }
        else if (event.key === 'Enter' && !onRow) { handled(); pickModel(step.model, step.model.defaultEffort); }
        return;
      case 'main':
        break;
    }
    if (event.key === 's') { handled(); run('sidebar'); }
    else if (event.key === 'Enter' && !onRow) { handled(); run('switch'); }
    else if (event.key === 'm') { handled(); openModels(); }
  }

  const heading = source.sourceSeqEnd === undefined ? 'Fork thread' : 'Fork from this message';

  let body: ReactNode;
  switch (step.kind) {
    case 'main':
      body = <>
        <div className="fork-menu-group">
          <Row keys="⏎" label="Fork in new chat" onPick={() => run('switch')} />
          <Row keys="s" label="Fork in side panel" detail="stay here" onPick={() => run('sidebar')} />
        </div>
        <div className="fork-menu-group">
          <Row keys="m" label="Model" detail={model?.label ?? 'same'} onPick={openModels} />
        </div>
      </>;
      break;
    case 'model':
      // Keep the source model stays as a row while loading or after a failure, so focus and the x key stay in the menu.
      body = <>
        {modelError ? <p role="alert" className="fork-menu-note">Models failed to load: {modelError}</p>
          : !models ? <p role="status" className="fork-menu-note">Loading models…</p>
          : null}
        <div className="fork-menu-group">
          {models && !modelError ? models.map((entry, index) =>
            <Row key={entry.model} keys={index < 9 ? String(index + 1) : ''} label={entry.label} onPick={() => setStep({ kind: 'effort', model: entry })} />) : null}
          <Row keys="x" label="Keep the source model" onPick={() => { setModel(null); setStep({ kind: 'main' }); }} />
        </div>
      </>;
      break;
    case 'effort':
      body = <div className="fork-menu-group">
        <Row keys="⏎" label="Default effort" detail={step.model.defaultEffort ?? undefined} onPick={() => pickModel(step.model, step.model.defaultEffort)} />
        {step.model.efforts.slice(0, 9).map((effort, index) =>
          <Row key={effort} keys={String(index + 1)} label={effort} onPick={() => pickModel(step.model, effort)} />)}
      </div>;
      break;
  }

  return <ChipPopover ref={dialog} aria-label={heading} trigger={() => returnFocus} anchor={null} width={width} place={centred} instant
    panelClassName="fork-menu" onClose={onClose} onKeyDown={keyboard}
    onEscape={step.kind === 'main' ? onClose : () => setStep(step.kind === 'effort' ? { kind: 'model' } : { kind: 'main' })}>
    <header className="fork-menu-heading">
      <span>{step.kind === 'model' || step.kind === 'effort' ? 'Fork with model' : heading}</span>
      {model ? <span className="fork-menu-detail">{model.label}</span> : null}
    </header>
    {body}
  </ChipPopover>;
}
