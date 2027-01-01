import { describe, expect, it } from 'vitest';
import { bytesPerToken, wireCategories, wireParts, type WirePart } from './codex-wire';

const message = (role: string, ...texts: string[]) => ({ type: 'message', role, content: texts.map(text => ({ type: 'input_text', text })) });
const find = (parts: WirePart[], path: string) => { const part = parts.find(value => value.path === path); if (!part) throw new Error(`No part at ${path}`); return part; };

describe('bytesPerToken', () => {
  it('uses the prose divisor for sentences and the code divisor for JSON and source', () => {
    expect(bytesPerToken('Synthetic notes about a workspace, with ordinary punctuation. Nothing more.')).toBe(4);
    expect(bytesPerToken('{"name":"demo","values":[1,2,3],"nested":{"a":true}}')).toBe(3.5);
    expect(bytesPerToken('const total = items.map((x) => x.size).reduce((a, b) => a + b, 0);\nif (total > 0) { run(total); }')).toBe(3.5);
    expect(bytesPerToken('')).toBe(4);
  });
});

describe('wireParts', () => {
  it('puts parts in wire order with the tokens before each', () => {
    const parts = wireParts({ instructions: 'a'.repeat(40), tools: [{ type: 'function', name: 'shell', parameters: {} }], input: [message('user', 'b'.repeat(8))] });
    expect(parts.map(part => [part.index, part.slot, part.path])).toEqual([[0, 'system', 'instructions'], [1, 'tools', 'tools[0]'], [2, 'messages', 'input[0].content[0]']]);
    expect(parts.map(part => part.offset)).toEqual([0, 10, 10 + (parts[1].tokens ?? 0)]);
    expect(parts[2].tokens).toBe(2);
  });
  it('separates global from project instructions at the marker', () => {
    const text = '# AGENTS.md instructions for /workspace/demo\n\n<INSTRUCTIONS>\nBe brief.\n\n--- project-doc ---\n\nRun the synthetic tests.\n</INSTRUCTIONS>';
    const parts = wireParts({ input: [message('user', text)] });
    expect(parts.map(part => part.bucket)).toEqual(['agents_global', 'agents_local']);
    const joined = parts.flatMap(part => part.sections).map(section => section.text).join('');
    expect(joined).toBe(text);
    expect(parts[1].title).toBe('/workspace/demo/AGENTS.md');
  });
  it('treats unmarked instructions as the project file they name', () => {
    expect(wireParts({ input: [message('user', '# AGENTS.md instructions for /workspace/demo\n\nRules.')] })).toMatchObject([{ bucket: 'agents_local' }]);
  });
  it('recognises the skill list, developer messages and MCP definitions', () => {
    const parts = wireParts({ tools: [{ type: 'function', name: 'mcp__demo__search' }, { type: 'web_search' }], input: [message('developer', '<skills_instructions>\n- demo', 'Sandbox rules.'), message('assistant', 'Done.')] });
    expect(parts.map(part => part.bucket)).toEqual(['mcp', 'cm_catalog', 'skills', 'baseline', 'chat']);
    expect(parts[1].title).toBe('web_search');
  });
  it('pairs a call with its output without counting either twice', () => {
    const parts = wireParts({ input: [
      { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: 'c1' },
      { type: 'function_call_output', call_id: 'c1', output: 'Process exited with code 0\nOutput:\nREADME.md' },
    ] });
    const [call, result] = parts;
    expect([call.bucket, result.bucket]).toEqual(['shell', 'shell']);
    expect([call.side, result.side]).toEqual(['input', 'output']);
    expect(call.sections).toEqual([{ kind: 'input', text: '{"cmd":"ls"}' }, { kind: 'output', text: 'Process exited with code 0\nOutput:\nREADME.md', from: 1 }]);
    expect(result.sections.map(section => section.from)).toEqual([0, undefined]);
    expect(result.title).toBe('exec_command result 1');
    expect(call.chars).toBe(12);
  });
  it('files a failed output under Error alone', () => {
    const failed = (output: string) => wireParts({ input: [{ type: 'function_call', name: 'shell', arguments: '{}', call_id: 'c' }, { type: 'function_call_output', call_id: 'c', output }] })[1].sections[1].kind;
    expect(failed('Exit code: 2\nWall time: 0.1 seconds\nOutput:\nno such file')).toBe('error');
    expect(failed('Process exited with code 127\nOutput:\n')).toBe('error');
    expect(failed('{"output":"bad","metadata":{"exit_code":1}}')).toBe('error');
    expect(failed('Exit code: 0\nOutput:\nExit code: 2')).toBe('output');
    expect(failed('Exit code: 2 was in the log')).toBe('output');
  });
  it('reads custom calls, structured outputs and visible reasoning', () => {
    const parts = wireParts({ input: [
      { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch', call_id: 'c' },
      { type: 'custom_tool_call_output', call_id: 'c', output: [{ type: 'input_text', text: 'Applied.' }] },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Checking the plan.' }], encrypted_content: 'xxxx' },
    ] });
    expect(parts.map(part => part.bucket)).toEqual(['files', 'files', 'reasoning']);
    expect(find(parts, 'input[2]').tokens).toBe(5);
  });
  it('lists what it cannot measure with no token figure', () => {
    const parts = wireParts({ input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:' }] }, { type: 'reasoning', summary: [], encrypted_content: 'xxxx' }, { type: 'novel' }, 7] });
    expect(parts.every(part => part.tokens === null)).toBe(true);
    expect(parts.map(part => part.bucket)).toEqual(['media', 'reasoning', 'other', 'other']);
  });
});

describe('wireCategories', () => {
  it('lists the largest parts of a bucket, wherever they come in the request', () => {
    const parts = wireParts({ input: [...Array.from({ length: 500 }, () => message('user', 'tiny')), message('user', 'b'.repeat(100_000))] });
    const { categories: [chat], total, omitted } = wireCategories(parts);
    expect(chat.entries).toHaveLength(500);
    expect(chat.entries[0]).toMatchObject({ tokens: 25_000, rawIndex: 500 });
    expect([chat.tokens, total, omitted]).toEqual([25_500, 25_500, 1]);
  });
});
