import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import { nativeHostContract } from './native-contract';
import { exportSnapshot, prepareTraceRoot, purgeCodex, readCodex, readRawIndex, readRawPart, readTraceStatus } from './codex-native';
import { collectClaude } from './claude-native';
import { readTranscript } from './src/claude-transcript';

export default experimental_defineHostEntry({ contract: nativeHostContract, handlers: {
  traceRoot: input => prepareTraceRoot(input.threadId),
  traceStatus: input => readTraceStatus(input.threadId),
  codex: input => readCodex(input.threadId, input.sessionId),
  rawIndex: input => readRawIndex(input.threadId, input.sessionId),
  rawPart: input => readRawPart(input),
  exportSnapshot: input => exportSnapshot(input),
  purge: input => purgeCodex(input.threadId),
  claude: (input, context) => collectClaude(input, context.signal),
  transcript: input => readTranscript(input),
} });
