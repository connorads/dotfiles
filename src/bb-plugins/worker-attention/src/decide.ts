import { classifyInteraction, type InteractionLike } from './request-kind.ts';

/** The thread fields the decision reads, a subset of the SDK's ThreadResponse. */
export type WorkerThread = {
  id: string;
  title: string | null;
  titleFallback?: string | null;
  visibility: string;
  originPluginId: string | null;
  lifecycleOwnerThreadId: string | null;
};

export interface PendingInteraction extends InteractionLike {
  id: string;
  status?: string;
}

export type Alert = {
  interactionId: string;
  workerThreadId: string;
  ownerThreadId: string;
  pushTitle: string;
  pushBody: string;
  ownerMessage: string;
};

export function decide(thread: WorkerThread, interaction: PendingInteraction, request = classifyInteraction(interaction)): Alert | null {
  if (interaction.status !== undefined && interaction.status !== 'pending') return null;
  if (thread.visibility !== 'hidden' || thread.originPluginId !== 'workflows') return null;
  const owner = thread.lifecycleOwnerThreadId;
  if (!owner) return null;

  const name = thread.title ?? thread.titleFallback ?? thread.id;
  const needs = { approval: 'approval', question: 'input', request: 'action' }[request.category];
  const action = {
    approval: 'approve or deny the action',
    question: 'answer the prompt',
    request: 'review the request',
  }[request.category];
  return {
    interactionId: interaction.id,
    workerThreadId: thread.id,
    ownerThreadId: owner,
    pushTitle: `Workflow worker needs ${needs}`,
    pushBody: `${name}: ${request.summary}`,
    ownerMessage: [
      `[worker-attention] Workflow worker @thread:${thread.id} (${name}) needs ${needs}.`,
      request.summary,
      `Point the user to that thread to ${action}. Leave the response to the user.`,
    ].join('\n'),
  };
}
