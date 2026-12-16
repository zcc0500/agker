import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { createCliChatAdapter, parseAgentStdoutLine, windowsCmdInvocation } from './runtime.js';

type FakeChild = EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: (signal?: NodeJS.Signals) => boolean; pid?: number };
function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = (signal?: NodeJS.Signals) => { child.emit('killed', signal); return true; };
  return child;
}

const input = (signal = new AbortController().signal) => ({ agent: 'claude', executable: 'C:\\Agent Tools\\claude.cmd', text: 'prompt & not a command', modelId: 'model&name', signal, onText: (text: string) => { texts.push(text); }, onTool: () => {} });
let texts: string[];

test('Agent CLI JSONL parser emits text deltas and tool step state without raw provider frames', () => {
  const text: string[] = [];
  const tools: Array<{ name: string; state: string }> = [];
  parseAgentStdoutLine('{"type":"content_block_delta","delta":{"type":"text_delta","text":"hello"},"text":"hello"}', value => text.push(value), (name, state) => tools.push({ name, state }));
  parseAgentStdoutLine('{"type":"tool_use","name":"read_file","state":"running"}', value => text.push(value), (name, state) => tools.push({ name, state }));
  parseAgentStdoutLine('plain fallback', value => text.push(value), () => {});
  assert.deepEqual(text, ['hello', 'plain fallback']);
  assert.deepEqual(tools, [{ name: 'read_file', state: 'running' }]);
});

test('Agent CLI JSONL parser accepts the real E2E fixture text and tool event shapes', async () => {
  const { parseAgentStdoutLine } = await import('./runtime.js');
  const parsedText: string[] = []; const tools: Array<{ name: string; state: string }> = [];
  parseAgentStdoutLine('{"type":"content_block_delta","text":"FAKE_STREAM_BEGIN"}', value => parsedText.push(value), () => {});
  parseAgentStdoutLine('{"type":"tool_use","name":"fixture-tool","state":"running","detail":"fake CLI step"}', () => {}, (name, state) => tools.push({ name, state }));
  assert.deepEqual(parsedText, ['FAKE_STREAM_BEGIN']);
  assert.deepEqual(tools, [{ name: 'fixture-tool', state: 'running' }]);
});

test('Windows batch shim uses fixed ComSpec invocation and quotes a path containing spaces', async () => {
  texts = [];
  const child = fakeChild(); let call: { command: string; args: string[]; options: SpawnOptions } | undefined;
  const adapter = createCliChatAdapter({ platform: 'win32', comSpec: 'C:\\Windows\\System32\\cmd.exe', spawnProcess: ((command: string, args: readonly string[], options: SpawnOptions) => { call = { command, args: [...args], options }; return child as unknown as ChildProcess; }) as typeof import('node:child_process').spawn });
  const promise = adapter(input());
  assert.equal(call?.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(call?.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.ok(call?.args[3]?.startsWith('""C:\\Agent Tools\\claude.cmd"'));
  assert.match(call?.args[3] ?? '', /\"model&name\"/);
  assert.equal(call?.options.shell, false);
  assert.equal(call?.options.windowsVerbatimArguments, true);
  assert.equal(child.stdin!.read()?.toString(), input().text);
  assert.equal(call?.args.join(' ').includes(input().text), false);
  child.stdout.write('{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}\n');
  child.emit('close', 0);
  await promise;
  assert.deepEqual(texts, ['ok']);
});

test('Windows shell expansion and quote injection characters are rejected before spawn', async () => {
  for (const modelId of ['model%PATH%', 'model!PATH!', 'bad" & whoami']) {
    let spawned = false;
    const adapter = createCliChatAdapter({ platform: 'win32', spawnProcess: (() => { spawned = true; throw new Error('must not spawn'); }) as typeof import('node:child_process').spawn });
    await assert.rejects(adapter({ ...input(), modelId }), /Windows shell 字符/);
    assert.equal(spawned, false);
  }
  assert.throws(() => windowsCmdInvocation('C:\\bad%path%\\agent.cmd', ['--version']), /Windows shell 字符/);
});

test('Windows CLI stderr and non-zero exit remain visible as a failed adapter result', async () => {
  const child = fakeChild();
  const adapter = createCliChatAdapter({ platform: 'win32', spawnProcess: (() => child as unknown as ChildProcess) as typeof import('node:child_process').spawn });
  const promise = adapter(input());
  child.stderr.write('fixture failure'); child.emit('close', 7);
  await assert.rejects(promise, /退出码异常（7）.*fixture failure/);
});

test('Windows CLI cancellation terminates the cmd process tree by PID and resolves after close', async () => {
  const controller = new AbortController(); const child = fakeChild(); child.pid = 4321;
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const adapter = createCliChatAdapter({ platform: 'win32', spawnProcess: ((command: string, args: readonly string[]) => { calls.push({ command, args }); return (calls.length === 1 ? child : fakeChild()) as unknown as ChildProcess; }) as typeof import('node:child_process').spawn });
  const promise = adapter(input(controller.signal)); controller.abort();
  assert.equal(calls.length, 2);
  const killCall = calls[1];
  assert.ok(killCall);
  assert.match(killCall.command, /taskkill\.exe$/i);
  assert.deepEqual(killCall.args, ['/pid', '4321', '/t']);
  child.emit('close', null);
  await promise;
});

test('non-Windows CLI keeps direct spawn with shell disabled', async () => {
  const child = fakeChild(); let call: { command: string; args: readonly string[]; options: SpawnOptions } | undefined;
  const adapter = createCliChatAdapter({ platform: 'linux', spawnProcess: ((command: string, args: readonly string[], options: SpawnOptions) => { call = { command, args, options }; return child as unknown as ChildProcess; }) as typeof import('node:child_process').spawn });
  const promise = adapter(input());
  assert.equal(call?.command, input().executable);
  assert.equal(call?.options.shell, false);
  assert.deepEqual(call?.args.slice(0, 3), ['-p', '--model', 'model&name']);
  child.emit('close', 0); await promise;
});
