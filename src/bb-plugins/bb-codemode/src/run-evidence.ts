import { Effect, FiberMap, Scope, Semaphore } from 'effect';
import { displayRepair, type View } from './embedded/src/apps.ts';
import { repairInput } from './embedded/src/repair.ts';
import type { RunExtras } from './extras.ts';
import type { WorkspaceHostInterface, WorkspaceTarget } from './ports.ts';

const optionSchemas = {
  search: {
    type: 'object',
    properties: { query: { type: 'string' }, namespace: { type: 'string' }, limit: { type: 'integer' } },
  },
  describe: {
    type: 'object',
    properties: { paths: { type: 'array', items: { type: 'string' } } },
    required: ['paths'],
  },
};

export interface EvidenceConfig {
  readonly extras?: RunExtras;
  readonly onDiff?: (runId: string, threadId: string) => void;
}

export type RunEvidence = Effect.Success<ReturnType<typeof makeRunEvidence>>;

export function makeRunEvidence(
  { extras, onDiff }: EvidenceConfig,
  host: WorkspaceHostInterface,
  { runId, originThreadId, originTarget }: {
    readonly runId: string;
    readonly originThreadId: string;
    readonly originTarget: WorkspaceTarget | null;
  },
) {
  return Effect.gen(function* () {
    const shared = yield* FiberMap.make<string, void, never>();
    const limit = yield* Semaphore.make(4);
    const onView = (view: View) => extras?.capture(runId, view);

    function collect(target: WorkspaceTarget, branch: string, path?: string) {
      return Effect.suspend(() => host.diff(target, path)).pipe(
        Effect.tap(({ patch, onlyPath }) => Effect.sync(() => {
          if (extras?.diff(runId, branch, patch, onlyPath)) onDiff?.(runId, originThreadId);
        })),
        effect => limit.withPermit(effect),
        Effect.timeoutOption('2 seconds'),
        Effect.ignoreCause,
      );
    }

    return {
      onView,
      repairOptions(method: keyof typeof optionSchemas, raw: unknown) {
        const repair = repairInput(optionSchemas[method], raw);
        if (repair.rulesApplied.length) onView({ apps: [], repair: displayRepair(repair) });
        return repair.after;
      },
      // Only explicit writes are safe to show in a shared workspace.
      sharedWrite(path?: string) {
        if (!extras || !originTarget || !path) return Effect.void;
        return FiberMap.run(shared, path, collect(originTarget, 'workspace', path), {
          startImmediately: false,
        }).pipe(Effect.asVoid);
      },
      drain: FiberMap.awaitEmpty(shared).pipe(Effect.timeoutOption('2 seconds'), Effect.asVoid),
      watch(target: WorkspaceTarget, branch: string, threadScope: Scope.Scope, worktreeScope: Scope.Scope) {
        return Effect.gen(function* () {
          if (!extras) return () => Effect.void;
          const refresh = collect(target, branch);
          // The thread scope stops polling first. The worktree scope releases the checkout last.
          yield* Scope.addFinalizer(worktreeScope, refresh);
          yield* Effect.sleep('3 seconds').pipe(
            Effect.andThen(refresh),
            Effect.forever,
            Effect.forkIn(threadScope),
          );
          return () => refresh.pipe(Effect.forkIn(threadScope), Effect.asVoid);
        });
      },
    };
  });
}
