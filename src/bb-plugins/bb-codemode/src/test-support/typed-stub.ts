import type { BbPluginApi } from '@get-bb/plugin-sdk';
import {
  createFakePluginHost,
  makeQueueEntry,
  makeThreadResponse,
  type CreateFakePluginHostOptions,
  type FakePluginHost,
  type FakeSdkHarness,
} from '@get-bb/plugin-sdk/testing';

export type Sdk = BbPluginApi['sdk'];

/**
 * `bb.sdk` stubs whose return values must match the real SDK return types.
 * The SDK's own override tree lets a stub return `unknown`, so drift there only shows at runtime.
 */
export type TypedSdkStubs<T = Sdk> = {
  readonly [K in keyof T]?: T[K] extends (...args: infer A) => infer R ? (...args: A) => R : TypedSdkStubs<T[K]>;
};

type Result<F> = F extends (...args: never[]) => Promise<infer R> ? R : never;

export type ThreadResponse = Result<Sdk['threads']['spawn']>;
export type EnvironmentResponse = Result<Sdk['environments']['get']>;
export type SendResponse = Result<Sdk['threads']['send']>;
export type OperationResponse = Result<Sdk['environments']['delete']>;
export type ArchiveResponse = Result<Sdk['threads']['archive']>;
export type StopResponse = Result<Sdk['threads']['stop']>;
export type ExecutionOptionsResponse = Result<Sdk['threads']['defaultExecutionOptions']>;
export type StorageLocationResponse = Result<Sdk['threads']['storageLocation']>;
export type ProviderResponse = Result<Sdk['providers']['list']>[number];
export type FileReadResponse = Result<Sdk['files']['read']>;
export type FileWriteResponse = Result<Sdk['files']['write']>;
export type ThreadEventRows = Result<Sdk['threads']['events']['list']>;
export type QueuedDeleteResponse = Result<Sdk['threads']['queuedMessages']['delete']>;

const isStubFunction = (value: unknown): value is (...args: never[]) => unknown => typeof value === 'function';

const isStubTree = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const installStubs = (harness: FakeSdkHarness, tree: Readonly<Record<string, unknown>>, prefix: string): void => {
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (isStubFunction(value)) harness.stub(path, value);
    else if (isStubTree(value)) installStubs(harness, value, path);
  }
};

/** Installs typed stubs on a running fake host, replacing earlier stubs at the same paths. */
export function stubSdk(harness: FakeSdkHarness, stubs: TypedSdkStubs): void {
  installStubs(harness, stubs, '');
}

export interface TypedHostOptions extends Omit<CreateFakePluginHostOptions, 'sdk'> {
  readonly sdk?: TypedSdkStubs;
}

/** `createFakePluginHost` for bb-codemode, with typed SDK stubs. */
export function createTypedHost(options: TypedHostOptions = {}): FakePluginHost {
  const { sdk, ...rest } = options;
  const host = createFakePluginHost({ pluginId: 'bb-codemode', agentSkillIds: ['bb-codemode'], ...rest });
  if (sdk !== undefined) stubSdk(host.harness.sdk, sdk);
  return host;
}

export const makeThread = (overrides: Partial<ThreadResponse> = {}): ThreadResponse => makeThreadResponse(overrides);

export const makeEnvironment = (overrides: Partial<EnvironmentResponse> = {}): EnvironmentResponse => ({
  additionalPaths: [],
  baseBranch: null,
  branchName: null,
  createdAt: 0,
  defaultBranch: null,
  environmentProviderId: null,
  environmentProviderInstanceKey: null,
  environmentProviderSelection: null,
  heldBy: null,
  hostId: 'host_1',
  hostLifecycle: 'active',
  id: 'env_1',
  isGitRepo: true,
  isWorktree: false,
  lifecycle: { phase: 'active', retireAt: null, teardown: null },
  managed: false,
  mergeBaseBranch: null,
  name: null,
  path: '/workspace',
  projectId: 'proj_1',
  status: 'ready',
  statusMessage: null,
  updatedAt: 0,
  workspaceProvisionType: null,
  ...overrides,
});

export const sentResponse = (): SendResponse => ({ ok: true, delivery: 'sent', messageSequence: 1 });

export const queuedResponse = (queuedMessageId: string): SendResponse => ({
  ok: true,
  delivery: 'queued',
  queuedMessage: makeQueueEntry({ id: queuedMessageId }),
});

export const operationResponse = (): OperationResponse => ({ ok: true, progress: 'complete' });

export const archiveResponse = (threadId: string): ArchiveResponse => ({ ok: true, archivedThreadIds: [threadId] });

export const stopResponse = (): StopResponse => ({ ok: true, progress: 'complete', status: 'idle' });

export const executionOptions = (overrides: Partial<NonNullable<ExecutionOptionsResponse>> = {}): ExecutionOptionsResponse => ({
  model: 'gpt-5.4',
  permissionMode: 'auto',
  reasoningLevel: 'medium',
  serviceTier: '',
  source: 'client/thread/start',
  ...overrides,
});

/** Error shaped like an SDK HTTP failure, which the adapters classify by `status`. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export const makeProvider = (overrides: Partial<ProviderResponse> = {}): ProviderResponse => ({
  available: true,
  capabilities: {
    modelCatalogScope: 'host',
    permissionModes: ['accept-edits', 'auto', 'full'],
    supportsFork: false,
    supportsNativeUserQuestion: false,
    supportsServiceTier: false,
    supportsSessionRewind: false,
    supportsThreadArchive: true,
    supportsThreadRename: true,
  },
  completedTurnDisplay: 'flat',
  composerActions: [],
  displayName: 'Provider',
  id: 'codex',
  logoUrl: null,
  maintenance: { health: false, installation: false, usage: false },
  pluginId: 'codex',
  ...overrides,
});

export const fileReadResponse = (path: string, content: string): FileReadResponse => ({
  content,
  contentEncoding: 'utf8',
  path,
  sha256: '0'.repeat(64),
  sizeBytes: Buffer.byteLength(content, 'utf8'),
});

export const fileWriteResponse = (content: string): FileWriteResponse => ({
  outcome: 'written',
  sha256: '0'.repeat(64),
  sizeBytes: Buffer.byteLength(content, 'utf8'),
});

export const storageLocation = (storageRootPath: string, hostId = 'host_1'): StorageLocationResponse => ({
  hostId,
  storageRootPath,
});

type ItemStartedRow = Extract<ThreadEventRows[number], { type: 'item/started' }>;
export type StartedItem = ItemStartedRow['data']['item'];

export const itemStartedRow = (threadId: string, seq: number, item: StartedItem): ItemStartedRow => ({
  id: `evt_${seq}`,
  seq,
  type: 'item/started',
  scope: { kind: 'thread' },
  createdAt: 0,
  threadId,
  data: { item, providerThreadId: `p_${threadId}` },
});

export const agentMessageItem = (text: string): StartedItem => ({ type: 'agentMessage', id: 'item_msg', text });

export const commandItem = (command: string): StartedItem => ({
  type: 'commandExecution',
  id: 'item_cmd',
  approvalStatus: null,
  command,
  cwd: '/',
  status: 'completed',
});

export const toolCallItem = (tool: string): StartedItem => ({ type: 'toolCall', id: 'item_tool', status: 'completed', tool });
