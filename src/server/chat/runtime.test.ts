import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentStdoutLine } from './runtime.js';

test('Agent CLI JSONL parser emits text deltas and tool step state without raw provider frames', () => {
  const text: string[] = [];
  const tools: Array<{ name: string; state: string }> = [];
  parseAgentStdoutLine('{"type":"content_block_delta","delta":{"type":"text_delta","text":"hello"},"text":"hello"}', (value) => text.push(value), (name, state) => tools.push({ name, state }));
  parseAgentStdoutLine('{"type":"tool_use","name":"read_file","state":"running"}', (value) => text.push(value), (name, state) => tools.push({ name, state }));
  parseAgentStdoutLine('plain fallback', (value) => text.push(value), () => {});
  assert.deepEqual(text, ['hello', 'plain fallback']);
  assert.deepEqual(tools, [{ name: 'read_file', state: 'running' }]);
});
