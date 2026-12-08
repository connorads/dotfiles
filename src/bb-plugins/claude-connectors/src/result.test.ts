import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverToolResult, formatConnectorToolList, type ConnectorToolListPayload } from './result.ts';

function makePayload(toolCount: number, schemaPad = 1500): ConnectorToolListPayload {
  return {
    profile: 'work',
    connector: 'LargeApp',
    mode: 'ask-writes',
    readOnlyThread: false,
    note: 'Tools marked ask prompt inline.',
    tools: Array.from({ length: toolCount }, (_, i) => ({
      name: `tool_${i}`,
      description: `Action ${i}`,
      readOnly: true,
      access: 'allow',
      inputSchema: { type: 'object', properties: { body: { type: 'string', description: 'x'.repeat(schemaPad) } } },
    })),
  };
}

test('formatConnectorToolList keeps schemas for small payloads', () => {
  const out = formatConnectorToolList(makePayload(2, 20), 60_000);
  const parsed = JSON.parse(out);
  assert.equal(parsed.tools.length, 2);
  assert.ok(parsed.tools[0].inputSchema);
  assert.equal(parsed.schemasOmitted, undefined);
});

test('formatConnectorToolList omits schemas as valid JSON instead of slicing mid-JSON', () => {
  const out = formatConnectorToolList(makePayload(40, 1500), 60_000);
  assert.ok(out.length <= 60_000, `expected <= 60000 chars, got ${out.length}`);
  const parsed = JSON.parse(out);
  assert.equal(parsed.schemasOmitted, true);
  assert.equal(parsed.tools.length, 40);
  assert.equal(parsed.tools[0].inputSchema, undefined);
  assert.match(parsed.next, /connector.*tool/);
});

test('formatConnectorToolList returns valid JSON even when schema-less list exceeds limit', () => {
  const out = formatConnectorToolList(makePayload(200, 100), 1_500);
  assert.ok(out.length <= 1_500, `expected <= 1500 chars, got ${out.length}`);
  const parsed = JSON.parse(out);
  assert.equal(parsed.schemasOmitted, true);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.totalTools, 200);
  assert.equal(parsed.returnedTools, parsed.tools.length);
  assert.ok(parsed.tools.length > 0);
});

test('deliverToolResult unwraps MCP isError replies after detached approval so idle threads wake up', () => {
  const mcpError = {
    content: [{ type: 'text', text: 'root: could not verify the publish base' }],
    isError: true,
  };
  const direct = deliverToolResult(mcpError, { askedUser: false, connector: 'Claude Code Artifacts', tool: 'Artifact', maxChars: 1000 });
  assert.deepEqual(direct, {
    content: [{ type: 'text', text: 'root: could not verify the publish base' }],
    isError: true,
  });

  const detached = deliverToolResult(mcpError, { askedUser: true, connector: 'Claude Code Artifacts', tool: 'Artifact', maxChars: 1000 });
  assert.equal(typeof detached, 'string');
  assert.deepEqual(JSON.parse(detached as string), {
    status: 'error',
    connector: 'Claude Code Artifacts',
    tool: 'Artifact',
    error: 'root: could not verify the publish base',
  });

  const detachedOk = deliverToolResult(
    { content: [{ type: 'text', text: 'published' }, { type: 'image', data: 'abc', mimeType: 'image/png' }], isError: false },
    { askedUser: true, connector: 'Claude Code Artifacts', tool: 'Artifact', maxChars: 1000 },
  );
  assert.deepEqual(detachedOk, {
    content: [{ type: 'text', text: 'published' }, { type: 'image', data: 'abc', mimeType: 'image/png' }],
    isError: false,
  });
});
