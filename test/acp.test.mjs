import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const sessionId = '0123456789abcdef0123456789abcdef';
const local = name => fileURLToPath(new URL('../' + name, import.meta.url));
const input = text => ({ sessionId, prompt: [{ type: 'text', text }] });

async function client(t, name = 't3-code', previewOrigin) {
  const home = mkdtempSync(join(tmpdir(), 'ap-t3-'));
  writeFileSync(join(home, 'client.json'), JSON.stringify({
    repository: 'owner/repo', models: { pi: 'example' }, preview_origin: previewOrigin,
  }));
  const proc = spawn(process.execPath, [local('bin/ap-t3.mjs'), '--ap', local('fixtures/ap.mjs'), '--home', home],
    { stdio: ['pipe', 'pipe', 'pipe'], cwd: home });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(proc, 'close');
  t.after(async () => {
    proc.stdin.end();
    const [status] = await closed;
    rmSync(home, { recursive: true, force: true });
    assert.equal(status, 0, stderr);
    assert.equal(stderr, '');
  });
  const output = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const send = (id, method, params) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const next = async () => JSON.parse((await output.next()).value);
  const calls = () => existsSync(join(home, 'calls')) ? readFileSync(join(home, 'calls'), 'utf8').trim().split('\n') : [];
  const fixtures = entries => writeFileSync(join(home, 'preview-fixture.json'), JSON.stringify(entries));
  send(0, 'initialize', { protocolVersion: 2, clientInfo: { name, version: '0.0.0' } });
  const init = await next();
  assert.equal(init.result.protocolVersion, 1);
  assert.deepEqual(init.result.agentCapabilities.sessionCapabilities.resume, {});
  return { send, next, calls, fixtures, home };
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
  send(2, 'session/prompt', input('/preview 3000'));
  assert.equal((await next()).error.code, -32602);
  send(2, 'session/prompt', input('/preview revoke ' + 'f'.repeat(32)));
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

const sandboxId = 'a'.repeat(32);
const previewId = 'b'.repeat(32);
const previewOrigin = 'https://previews.example.test:8443';
const previewUrl = `https://${previewId}.previews.example.test:8443/`;
const running = `${sessionId} ${sandboxId} running\n`;
const other = `${'d'.repeat(32)} ${'e'.repeat(32)} running\n`;
const stderrSecret = 'do not relay stderr fixture';

async function previewClient(t, origin = previewOrigin) {
  const connection = await client(t, 't3-code', origin);
  connection.send(1, 'session/resume', { sessionId });
  assert.equal((await connection.next()).id, 1);
  return connection;
}

test('preview start uses only the current running placement and reports the configured URL and revoke command', { timeout: 5000 }, async t => {
  for (const [origin, url, port] of [
    [previewOrigin, previewUrl, 1024],
    ['http://localhost:19451', `http://${previewId}.localhost:19451/`, 65535],
  ]) {
    const { send, next, calls, fixtures } = await previewClient(t, origin);
    fixtures({
      'workspace list': { stdout: `${other}${sessionId} ${'c'.repeat(32)} suspended\n${running}` },
      'preview start': { stdout: url + '\n', stderr: stderrSecret },
    });
    send(2, 'session/prompt', input(`/preview ${port}`));
    assert.deepEqual((await next()).params.update, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `Preview: ${url}\n\nTo revoke: \`/preview revoke ${previewId}\`` },
    });
    assert.equal((await next()).result.stopReason, 'end_turn');
    assert.deepEqual(calls(), ['workspace list', `preview start ${sessionId} ${sandboxId} ${port}`]);
  }
});

test('preview revoke is scoped to the ACP session without looking up or waking a workspace', { timeout: 5000 }, async t => {
  const { send, next, calls, fixtures } = await previewClient(t, null);
  fixtures({ 'preview revoke': { stdout: `${previewId} revoked\n`, stderr: stderrSecret } });
  send(2, 'session/prompt', input(`/preview revoke ${previewId}`));
  assert.equal((await next()).params.update.content.text, `Preview ${previewId} revoked.`);
  assert.equal((await next()).result.stopReason, 'end_turn');
  assert.deepEqual(calls(), [`preview revoke ${sessionId} ${previewId}`]);
});

test('malformed raw preview attempts and extra blocks never reach Pi or ap', { timeout: 5000 }, async t => {
  const { send, next, calls } = await previewClient(t);
  for (const params of [
    ...['/preview', ' /preview 3000', '/preview 3000 ', '/preview 3000\n', '/preview\t3000', '/preview 03000',
      '/preview 1023', '/preview 65536', '/preview 3000; id', '/preview 3000\nexplain this',
      `/preview revoke ${previewId} more`, `/preview revoke ${previewId.toUpperCase()}`, '/preview login secret-challenge']
      .map(input),
    { sessionId, prompt: [...input('/preview 3000').prompt, { type: 'resource_link', uri: 'file:///file' }] },
    { sessionId, prompt: [...input('context').prompt, ...input('/preview 3000').prompt] },
  ]) {
    send(2, 'session/prompt', params);
    const { error } = await next();
    assert.equal(error.code, -32602);
    assert.equal(error.message, 'Use /preview PORT (1024-65535) or /preview revoke PREVIEW_ID as the only text in the prompt.');
  }
  assert.deepEqual(calls(), []);
});

test('preview examples in wrappers, user prose, and Pi output do not invoke preview commands', { timeout: 5000 }, async t => {
  const { send, next, calls } = await previewClient(t);
  const mode = '## T3 Code interaction mode: Default\n\nTreat this mode as active until T3 Code supplies a different interaction-mode instruction.';
  const wrapper = '<t3_code_instructions>\n' + mode + '\n\n## T3 Code browser\n\n' +
    'tools\n\n## T3 Code orchestration\n\nACP fallback: if the T3 tools are absent\n</t3_code_instructions>\n\n<user_request>\n/preview 3000\n</user_request>';
  const prose = 'Explain `/preview 3000`';
  for (const [text, response] of [[wrapper, mode + '\n\n/preview 3000'], [prose, prose], ['show a preview example', '/preview 3000']]) {
    send(2, 'session/prompt', input(text));
    assert.equal((await next()).params.update.sessionUpdate, 'tool_call');
    await next();
    assert.equal((await next()).params.update.content.text, response);
    assert.equal((await next()).result.stopReason, 'end_turn');
  }
  assert.deepEqual(calls(), Array.from({ length: 3 }, () => [`resume ${sessionId} --interface rpc --tail`, 'get_state', 'prompt']).flat());
});

test('preview start fails closed on no unique running match, invalid output, or an oversized list', { timeout: 5000 }, async t => {
  const { send, next, calls, fixtures } = await previewClient(t);
  const cases = [
    ['', /No running/],
    [`${other}${sessionId} ${sandboxId} suspended\n`, /No running/],
    [`${running}${running.replace(sandboxId, 'c'.repeat(32))}`, /Multiple running/],
    [running + 'secret or partial row', /Invalid Agent Plane workspace list/],
    [running.repeat(5000), /Could not list/],
  ];
  for (const [stdout, expected] of cases) {
    fixtures({ 'workspace list': { stdout, stderr: stderrSecret } });
    send(2, 'session/prompt', input('/preview 3000'));
    const { error } = await next();
    assert.equal(error.code, -32000);
    assert.match(error.message, expected);
    assert.doesNotMatch(error.message, /secret|partial row/);
  }
  assert.deepEqual(calls(), Array(cases.length).fill('workspace list'));
});

test('preview start requires a valid configured origin, not a default or an arbitrary URL', { timeout: 5000 }, async t => {
  for (const origin of [null, 'https://user:password@previews.example.test', 'https://previews.example.test/path']) {
    const { send, next, calls } = await previewClient(t, origin);
    send(2, 'session/prompt', input('/preview 3000'));
    const { error } = await next();
    assert.match(error.message, /Set a valid preview_origin/);
    assert.doesNotMatch(error.message, /password/);
    assert.deepEqual(calls(), []);
  }
});

test('preview start and revoke relay only verified successful stdout, never login responses or stderr', { timeout: 5000 }, async t => {
  const { send, next, calls, fixtures } = await previewClient(t);
  const cases = [
    ['start', previewUrl + '\n', 1],
    ['start', previewUrl.replace('previews.example.test:8443', 'other.example.test') + '\n', 0],
    ['start', previewUrl + '?proof=secret\n', 0],
    ['start', previewUrl + '\nsecret trailing line\n', 0],
    ['start', 'secret'.repeat(200), 0],
    ['revoke', `${sandboxId} revoked\n`, 0],
    ['revoke', 'secret-login-response\n', 0],
  ];
  for (const [operation, stdout, status] of cases) {
    fixtures({ 'workspace list': { stdout: running }, [`preview ${operation}`]: { stdout, status, stderr: stderrSecret } });
    send(2, 'session/prompt', input(operation === 'start' ? '/preview 3000' : `/preview revoke ${previewId}`));
    const { error } = await next();
    assert.equal(error.code, -32000);
    assert.match(error.message, /Could not confirm preview/);
    assert.doesNotMatch(error.message, /secret|example\.test|fixture/);
  }
  assert.deepEqual(calls(), cases.flatMap(([operation]) => operation === 'start' ?
    ['workspace list', `preview start ${sessionId} ${sandboxId} 3000`] : [`preview revoke ${sessionId} ${previewId}`]));
});

test('cancel and close stop an active preview client without retrying or waiting for the deadline', { timeout: 5000 }, async t => {
  for (const closing of [false, true]) {
    const { send, next, calls, fixtures, home } = await previewClient(t);
    fixtures({ 'workspace list': { stdout: running }, 'preview start': { wait: true, stdout: previewUrl + '\n' } });
    send(2, 'session/prompt', input('/preview 3000'));
    const pidPath = join(home, 'waiting-pid');
    let pid;
    for (let i = 0; i < 200 && !pid; i++) {
      if (existsSync(pidPath)) pid = Number(readFileSync(pidPath, 'utf8'));
      if (!pid) await delay(10);
    }
    assert.ok(pid > 1);
    send(3, 'session/prompt', input('overlap'));
    assert.equal((await next()).error.code, -32602);
    send(closing ? 4 : undefined, closing ? 'session/close' : 'session/cancel', { sessionId });
    const replies = closing ? [await next(), await next()].sort((a, b) => a.id - b.id) : [await next()];
    assert.deepEqual(replies[0].result, { stopReason: 'cancelled' });
    if (closing) assert.deepEqual(replies[1].result, {});
    send(5, 'session/set_model', { sessionId, modelId: 'example' });
    const after = await next();
    if (closing) assert.equal(after.error.code, -32602);
    else assert.deepEqual(after.result, {});
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        assert.equal(error.code, 'ESRCH');
        return false;
      }
    };
    for (let i = 0; alive() && i < 100; i++) await delay(10);
    assert.equal(alive(), false);
    assert.deepEqual(calls(), ['workspace list', `preview start ${sessionId} ${sandboxId} 3000`]);
  }
});
