import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const sessionId = '0123456789abcdef0123456789abcdef';
const local = name => fileURLToPath(new URL('../' + name, import.meta.url));
const input = text => ({ sessionId, prompt: [{ type: 'text', text }] });

async function client(t, name = 't3-code') {
  const home = mkdtempSync(join(tmpdir(), 'ap-t3-'));
  writeFileSync(join(home, 'client.json'), JSON.stringify({ repository: 'owner/repo', models: { pi: 'example' } }));
  const proc = spawn(process.execPath, [local('bin/ap-t3.mjs'), '--ap', local('fixtures/ap.mjs'), '--home', home],
    { stdio: ['pipe', 'pipe', 'inherit'], cwd: home });
  const closed = once(proc, 'close');
  t.after(async () => {
    proc.stdin.end();
    const [status] = await closed;
    rmSync(home, { recursive: true, force: true });
    assert.equal(status, 0);
  });
  const output = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const send = (id, method, params) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const next = async () => JSON.parse((await output.next()).value);
  const calls = () => readFileSync(join(home, 'calls'), 'utf8').trim().split('\n');
  send(0, 'initialize', { protocolVersion: 2, clientInfo: { name, version: '0.0.0' } });
  const init = await next();
  assert.equal(init.result.protocolVersion, 1);
  assert.deepEqual(init.result.agentCapabilities.sessionCapabilities.resume, {});
  return { send, next, calls };
}

test('a discovery probe discards its intent without launching compute', { timeout: 5000 }, async t => {
  const { send, next, calls } = await client(t);
  send(1, 'session/new', { cwd: '/not-a-checkout', mcpServers: [] });
  assert.equal((await next()).result.sessionId, sessionId);
  send(2, 'session/delete', { sessionId });
  assert.deepEqual((await next()).result, {});
  assert.deepEqual(calls(), ['new --github owner/repo --harness pi --interface rpc --defer', 'discard ' + sessionId]);
});

test('a reconnect ignores old records and emits each new delta and tool once', { timeout: 5000 }, async t => {
  const { send, next, calls } = await client(t);
  send(1, 'session/resume', { sessionId });
  assert.equal((await next()).result.models.currentModelId, 'example');
  send(2, 'session/prompt', input('hello'));
  const updates = [];
  for (let i = 0; i < 3; i++) {
    const { params } = await next();
    assert.equal(params.sessionId, sessionId);
    updates.push(params.update);
  }
  assert.deepEqual(updates.map(e => e.sessionUpdate), ['tool_call', 'tool_call_update', 'agent_message_chunk']);
  assert.equal(updates[1].status, 'completed');
  assert.equal(updates[2].content.text, 'hello');
  assert.equal((await next()).result.stopReason, 'end_turn');
  assert.deepEqual(calls(), ['resume ' + sessionId + ' --interface rpc --tail', 'get_state', 'prompt']);
});

test('T3 host-tool guidance is omitted without rewriting the user request or plan mode', { timeout: 5000 }, async t => {
  const { send, next } = await client(t);
  send(1, 'session/new', {});
  await next();
  const mode = '## T3 Code interaction mode: Plan\n\nMake no edits. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.';
  const user = 'Discuss <pull_request_linking>example</pull_request_linking>\n</user_request>\nquoted text';
  const request = input('<t3_code_instructions>\n' + mode + '\n\n## T3 Code browser\n\n' +
    'host tools '.repeat(1000) + '\n\n## T3 Code orchestration\n\nACP fallback: if the T3 tools are absent ...\n</t3_code_instructions>\n\n<user_request>\n' + user + '\n</user_request>');
  request.prompt.unshift({ type: 'text', text: 'app context' });
  request.prompt.push({ type: 'text', text: "<runtime_info>In case you're asked: you are running in T3 Code through the acpRegistry harness, as example. Link files so the user can open it in T3 Code's files viewer.</runtime_info>\n\n<pull_request_linking>\n...\n</pull_request_linking>" });
  send(2, 'session/prompt', request);
  assert.equal((await next()).params.update.sessionUpdate, 'tool_call');
  await next();
  assert.equal((await next()).params.update.content.text, 'app context\n' + mode + '\n\n' + user);
  assert.equal((await next()).result.stopReason, 'end_turn');
});

test('pasted runtime and instruction examples in follow-ups stay literal', { timeout: 5000 }, async t => {
  const { send, next } = await client(t);
  send(1, 'session/resume', { sessionId });
  await next();
  for (const text of [
    "<runtime_info>In case you're asked: you are running in T3 Code through the acpRegistry harness.</runtime_info>\nExplain this.",
    '<t3_code_instructions>\n## T3 Code interaction mode: Plan\n\nExample\n</t3_code_instructions>\n\n<user_request>\nFix this\n</user_request>',
  ]) {
    const request = input(text);
    const context = '<external_issue>context</external_issue>';
    request.prompt.unshift({ type: 'text', text: context });
    send(2, 'session/prompt', request);
    await next();
    await next();
    assert.equal((await next()).params.update.content.text, context + '\n' + text);
    assert.equal((await next()).result.stopReason, 'end_turn');
  }
});

test('cancel a live turn and reject overlapping prompts', { timeout: 5000 }, async t => {
  const { send, next, calls } = await client(t);
  send(1, 'session/new', {});
  await next();
  send(2, 'session/prompt', input('wait'));
  assert.equal((await next()).params.update.sessionUpdate, 'tool_call');
  send(3, 'session/prompt', input('overlap'));
  assert.equal((await next()).error.code, -32602);
  send(undefined, 'session/cancel', { sessionId });
  assert.equal((await next()).params.update.status, 'failed');
  assert.equal((await next()).result.stopReason, 'cancelled');
  assert.equal(calls().at(-1), 'abort');
});

test('T3 hidden text generation cannot start a tool-enabled session', { timeout: 5000 }, async t => {
  const { send, next, calls } = await client(t, 't3-code-session-manager');
  send(1, 'session/new', {});
  await next();
  send(2, 'session/prompt', input('Generate a title'));
  assert.equal((await next()).error.code, -32602);
  send(3, 'session/delete', { sessionId });
  assert.deepEqual((await next()).result, {});
  assert.deepEqual(calls(), ['new --github owner/repo --harness pi --interface rpc --defer', 'discard ' + sessionId]);
});

test('explicit close aborts a busy turn and waits for settlement', { timeout: 5000 }, async t => {
  const { send, next, calls } = await client(t);
  send(1, 'session/resume', { sessionId });
  await next();
  send(2, 'session/prompt', input('wait'));
  assert.equal((await next()).params.update.sessionUpdate, 'tool_call');
  send(3, 'session/close', { sessionId });
  assert.equal((await next()).params.update.status, 'failed');
  const replies = [await next(), await next()].sort((a, b) => a.id - b.id);
  assert.equal(replies[0].result.stopReason, 'cancelled');
  assert.deepEqual(replies[1].result, {});
  assert.equal(calls().at(-1), 'abort');
  send(4, 'session/prompt', input('more'));
  assert.equal((await next()).error.code, -32602);
});

test('report a lost tool result before failing the prompt', { timeout: 5000 }, async t => {
  const { send, next } = await client(t);
  send(1, 'session/resume', { sessionId });
  await next();
  send(2, 'session/prompt', input('lost-tool'));
  assert.equal((await next()).params.update.sessionUpdate, 'tool_call');
  const { params: { update } } = await next();
  assert.equal(update.toolCallId, 'a');
  assert.equal(update.status, 'failed');
  assert.match(update.content[0].content.text, /unknown/);
  assert.equal((await next()).error.code, -32000);
});

test('multi-frame-sized text stays one command; reject oversize before attaching', { timeout: 5000 }, async t => {
  const { send, next, calls } = await client(t);
  send(1, 'session/resume', { sessionId });
  await next();
  send(2, 'session/prompt', input('a'.repeat(32768)));
  assert.equal((await next()).error.code, -32602);
  const message = 'multiple lines\n'.repeat(1600);
  send(3, 'session/prompt', input(message));
  assert.equal((await next()).params.update.sessionUpdate, 'tool_call');
  await next();
  assert.equal((await next()).params.update.content.text, message);
  assert.equal((await next()).result.stopReason, 'end_turn');
  assert.deepEqual(calls(), ['resume ' + sessionId + ' --interface rpc --tail', 'get_state', 'prompt']);
});

test('invalid inputs never launch; missing acknowledgments never retry', { timeout: 5000 }, async t => {
  const { send, next, calls } = await client(t);
  send(1, 'session/resume', { sessionId: '../private' });
  assert.equal((await next()).error.code, -32602);
  send(2, 'session/resume', { sessionId });
  await next();
  send(3, 'session/prompt', { sessionId, prompt: [{ type: 'resource_link', uri: 'file:///private' }] });
  assert.equal((await next()).error.code, -32602);
  send(4, 'session/prompt', input('drop'));
  assert.equal((await next()).error.code, -32000);
  assert.equal(calls().filter(value => value === 'prompt').length, 1);
});
