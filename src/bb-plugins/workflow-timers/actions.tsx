import type { ReactNode } from 'react';
import { hasFlag, waitingOn, type Flag, type RepairPlan, type Row } from './activity';

export type Fix = (text: string, plan: RepairPlan) => Promise<'staged' | 'copied' | 'failed'>;

const requests = [
  { flag: 'approval', action: 'Review approval' }, { flag: 'question', action: 'Answer question' }, { flag: 'request', action: 'Open request' },
] as const;
export function requestLabel(row: Row, only: Flag | null = null) {
  const pending = requests.filter(({ flag }) => hasFlag(row, flag));
  const match = pending.find(({ flag }) => flag === only) ?? (pending.length === 1 ? pending[0] : undefined);
  return match?.action ?? 'Review requests';
}

/** The button and its caption say where a repair prompt goes before it is pressed. */
export function repairText(plan: RepairPlan, row: Row): { action: string; caption: ReactNode } {
  if (plan.kind === 'stage') {
    return plan.into === 'thread' ? { action: 'Fix in this thread', caption: 'Adds a prompt to this draft. Nothing is sent.' }
      : { action: 'Fix in new thread', caption: 'Adds a prompt to your new thread. Nothing is sent.' };
  }
  const caption = plan.reason === 'composer' ? 'Copies a repair prompt to the clipboard.'
    : row.projectName ? <>Copies the prompt. Failed in <strong>{row.projectName}</strong>.</> : 'Copies the prompt. It may belong to another project.';
  return { action: 'Copy repair prompt', caption };
}

export function copyText(result: 'copied' | 'failed', plan: RepairPlan, row: Row) {
  if (result === 'failed') return 'Copy failed. Select the output to copy it manually.';
  const away = plan.kind === 'copy' && plan.reason === 'project' && row.projectName;
  return 'Repair prompt copied' + (away ? '. Paste it into a thread in ' + away + '.' : '');
}

/** The row whose thread opens. A phase has no thread, and a call without its own borrows the workflow's. */
export const destination = (row: Row, parent: Row | undefined) =>
  parent && (row.kind === 'phase' || parent.threadId === row.threadId) ? parent : row;

const places: Partial<Record<Row['kind'], string>> = { automation: 'run', codemode: 'origin thread' };
export function openLabel(row: Row, parent: Row | undefined) {
  // A group borrows the thread of the row above it, and still names it as its origin.
  const { kind } = row.kind === 'codemode' ? row : destination(row, parent);
  return 'Open ' + (places[kind] ?? kind);
}

/** Time since the last event, which quiet and stalled workers show beside their status. */
export const silentFor = (row: Row) => row.silence === null ? null : Math.floor(row.silence / 60_000) + 'm';

/** The one action a quick peek offers for a row. */
export function primaryAction(row: Row, parent: Row | undefined, plan: RepairPlan) {
  if (waitingOn(row)) return requestLabel(row);
  return row.status === 'failed' ? repairText(plan, row).action : openLabel(row, parent);
}
