import type { PluginComposerApi } from '@get-bb/plugin-sdk/app';
import { withAttachmentProject, type Draft } from './prompt-input.ts';
import type { Sdk } from './thread-events.ts';

export const projectOf = async (sdk: Sdk, { scope }: PluginComposerApi) =>
  scope.kind === 'new-thread' ? scope.projectId : (await sdk.threads.get({ threadId: scope.threadId })).projectId;

export const ownedDraft = async (sdk: Sdk, composer: PluginComposerApi, draft: Draft) =>
  draft.attachments.length === 0 ? draft : withAttachmentProject(draft, await projectOf(sdk, composer));
