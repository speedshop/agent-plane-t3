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
  const next = async () => {
    while (true) {
      const msg = JSON.parse((await output.next()).value);
      if (msg?.method === 'session/update' && msg?.params?.update?.sessionUpdate === 'available_commands_update') {
        continue;
      }
      return msg;
    }
  };
  const calls = () => existsSync(join(home, 'calls')) ? readFileSync(join(home, 'calls'), 'utf8').trim().split('\n') : [];
  const fixtures = entries => writeFileSync(join(home, 'preview-fixture.json'), JSON.stringify(entries));
  send(0, 'initialize', { protocolVersion: 2, clientInfo: { name, version: '0.0.0' } });
  const init = await next();
  assert.equal(init.result.protocolVersion, 1);
  assert.deepEqual(init.result.agentCapabilities.sessionCapabilities.resume, {});
  const disconnect = () => {
    proc.stdin.end();
    return closed;
  };
  return { send, next, calls, fixtures, home, disconnect };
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
const liveUntil = Math.floor(Date.now() / 1000) + 300;
const previewListCall = `preview list ${sessionId} ${sandboxId}`;
const row = (port, expiresAt, url = previewUrl) => `${port} ${expiresAt} ${url}\n`;

async function previewClient(t, origin = previewOrigin) {
  const connection = await client(t, 't3-code', origin);
  connection.send(1, 'session/resume', { sessionId });
  assert.equal((await connection.next()).id, 1);
  return connection;
}

test('preview lookup uses the unique running placement and reports all and only matching unexpired records', { timeout: 5000 }, async t => {
  for (const [origin, url, port] of [
    [previewOrigin, previewUrl, 1024],
    ['https://previews.example.com', `https://${previewId}.previews.example.com/`, 3001],
    ['http://localhost:19451', `http://${previewId}.localhost:19451/`, 65535],
  ]) {
    const { send, next, calls, fixtures } = await previewClient(t, origin);
    const ids = [previewId, ...Array.from({ length: 7 }, (_, i) => String(i).repeat(32))];
    const urls = ids.map(id => url.replace(previewId, id));
    const stdout = urls.map((recorded, i) => row(i === 7 ? 3000 : port, i === 6 ? 1 : liveUntil, recorded)).join('');
    fixtures({
      'workspace list': { stdout: `${other}${sessionId} ${'c'.repeat(32)} suspended\n${running}` },
      'preview list': { stdout, stderr: stderrSecret },
    });
    send(2, 'session/prompt', input(`/preview ${port}`));
    const { params: { update } } = await next();
    assert.equal(update.sessionUpdate, 'agent_message_chunk');
    assert.match(update.content.text, /Recorded unexpired previews.*reachability not checked/);
    const addresses = urls.slice(0, 6).map(address => origin.startsWith('https:') ? `\`${address}\`` : address);
    assert.deepEqual(update.content.text.split('\n').filter(line => line.includes('://')), addresses);
    assert.deepEqual(update.content.text.match(/`ap preview revoke [^`]*`/g),
      ids.slice(0, 6).map(id => `\`ap preview revoke ${sessionId} ${id}\``));
    assert.ok(!update.content.text.includes(stderrSecret));
    assert.equal((await next()).result.stopReason, 'end_turn');
    assert.deepEqual(calls(), ['workspace list', previewListCall]);
  }
});

test('human, agent-authored and scheduled T3 slash prompts have the same read-only ACP behavior', { timeout: 5000 }, async t => {
  for (const sender of ['human', 'agent via t3_thread_send', 'scheduled task']) {
    await t.test(sender, { timeout: 5000 }, async delivery => {
      const { send, next, calls, fixtures } = await previewClient(delivery);
      fixtures({ 'workspace list': { stdout: running }, 'preview list': {} });
      send(2, 'session/prompt', input('/preview 3000'));
      const { params: { update } } = await next();
      assert.equal(update.content.text, 'No recorded unexpired preview for port 3000. If an earlier start was unconfirmed, revoke its ID or wait for expiry before retrying. To start one, run this in your operator terminal:\n\n' +
        `\`ap preview start ${sessionId} ${sandboxId} 3000\`\n\nThen send \`/preview 3000\` again.`);
      assert.equal((await next()).result.stopReason, 'end_turn');
      send(3, 'session/prompt', input(`/preview revoke ${previewId}`));
      assert.equal((await next()).params.update.content.text,
        `Preview ${previewId} was not revoked.\n\nTo revoke in your operator terminal: \`ap preview revoke ${sessionId} ${previewId}\``);
      assert.equal((await next()).result.stopReason, 'end_turn');
      assert.deepEqual(calls(), ['workspace list', previewListCall]);
    });
  }
});

test('preview revoke instructions need neither an origin nor a subprocess', { timeout: 5000 }, async t => {
  const { send, next, calls } = await previewClient(t, null);
  send(2, 'session/prompt', input(`/preview revoke ${previewId}`));
  assert.match((await next()).params.update.content.text, /was not revoked/);
  assert.equal((await next()).result.stopReason, 'end_turn');
  assert.deepEqual(calls(), []);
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

test('T3 history handoff can reach Pi with old preview commands and URLs without replaying them', { timeout: 5000 }, async t => {
  const { send, next, calls, fixtures } = await previewClient(t);
  fixtures({ 'workspace list': { stdout: running }, 'preview list': { stdout: row(3000, liveUntil) } });
  send(2, 'session/prompt', input('/preview 3000'));
  const { params: { update } } = await next();
  assert.equal((await next()).result.stopReason, 'end_turn');
  const history = '[Historical user; user_message; thread=old; run=old; item=1; provider-thread=old; status=completed]\n/preview 3000\n\n' +
    '[Historical assistant; assistant_message; thread=old; run=old; item=2; provider-thread=old; status=completed]\n' +
    update.content.text + '\n\nUser message:\nContinue working on the app.';
  send(3, 'session/prompt', input(history));
  assert.equal((await next()).params.update.sessionUpdate, 'tool_call');
  await next();
  assert.equal((await next()).params.update.content.text, history);
  assert.ok(history.includes(previewUrl));
  assert.equal((await next()).result.stopReason, 'end_turn');
  assert.deepEqual(calls(), ['workspace list', previewListCall, `resume ${sessionId} --interface rpc --tail`, 'get_state', 'prompt']);
});

test('preview lookup fails closed on no unique running match, invalid output, or an oversized workspace list', { timeout: 5000 }, async t => {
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
    assert.equal(error.code, -32603);
    assert.match(error.message, expected);
    assert.doesNotMatch(error.message, /secret|partial row/);
  }
  assert.deepEqual(calls(), Array(cases.length).fill('workspace list'));
});

test('preview lookup requires a valid configured origin, not a default or an arbitrary URL', { timeout: 5000 }, async t => {
  for (const origin of [null, 'https://user:password@previews.example.test', 'https://previews.example.test/path']) {
    const { send, next, calls } = await previewClient(t, origin);
    send(2, 'session/prompt', input('/preview 3000'));
    const { error } = await next();
    assert.equal(error.code, -32603);
    assert.match(error.message, /Set a valid preview_origin/);
    assert.doesNotMatch(error.message, /password/);
    assert.deepEqual(calls(), []);
  }
});

test('preview lookup validates the entire bounded list before displaying any record', { timeout: 10000 }, async t => {
  const { send, next, calls, fixtures } = await previewClient(t);
  const valid = row(3000, liveUntil);
  const secondUrl = previewUrl.replace(previewId, sandboxId);
  const invalid = [
    valid.trimEnd(), valid + '\n', valid.replace('\n', '\r\n'),
    valid + 'secret-login-response\n',
    valid + row(3001, 1, secondUrl.replace('previews.example.test:8443', 'other.example.test')),
    row(3000, liveUntil, previewUrl + '?proof=secret'), row(3000, liveUntil, previewUrl + '#secret'),
    row(3000, liveUntil, previewUrl + 'secret'), row(3000, liveUntil, previewUrl.slice(0, -1)),
    row(3000, liveUntil, previewUrl.replace(previewId, previewId.toUpperCase())),
    row(3000, liveUntil, previewUrl.replace(':8443', '')),
    row(3000, liveUntil, previewUrl.replace('https:', 'http:')),
    row(3000, liveUntil, previewUrl.replace('://', '://secret@')),
    row(1023, liveUntil), row(65536, liveUntil), row('03000', liveUntil),
    row(3000, '-1'), row(3000, '01'), row(3000, '1.5'), row(3000, '1e10'), row(3000, '9007199254740992'),
    valid + row(3001, 1),
    Array.from({ length: 9 }, (_, i) => row(3000, liveUntil, previewUrl.replace(previewId, String(i).repeat(32)))).join(''),
  ];
  const cases = [
    ...invalid.map(stdout => ({ stdout, error: 'Invalid Agent Plane preview list.' })),
    { stdout: 'secret'.repeat(600), error: 'Could not list Agent Plane previews.' },
    { stdout: valid, status: 1, error: 'Could not list Agent Plane previews.' },
  ];
  for (const { stdout, status, error } of cases) {
    fixtures({ 'workspace list': { stdout: running }, 'preview list': { stdout, status, stderr: stderrSecret } });
    send(2, 'session/prompt', input('/preview 3000'));
    assert.deepEqual((await next()).error, { code: -32603, message: error });
  }
  assert.deepEqual(calls(), cases.flatMap(() => ['workspace list', previewListCall]));
});

test('cancel, close, and EOF stop a read-only preview client without retrying', { timeout: 5000 }, async t => {
  for (const [operation, stage] of [['cancel', 'workspace list'], ['close', 'preview list'], ['EOF', 'preview list']]) {
    const { send, next, calls, fixtures, home, disconnect } = await previewClient(t);
    fixtures({
      'workspace list': { stdout: running, wait: stage === 'workspace list' },
      'preview list': { stdout: row(3000, liveUntil), wait: stage === 'preview list' },
    });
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
    if (operation === 'EOF') {
      assert.deepEqual(await disconnect(), [0, null]);
    } else {
      const closing = operation === 'close';
      send(closing ? 4 : undefined, `session/${operation}`, { sessionId });
      const replies = closing ? [await next(), await next()].sort((a, b) => a.id - b.id) : [await next()];
      assert.deepEqual(replies[0], { jsonrpc: '2.0', id: 2, result: { stopReason: 'cancelled' } });
      if (closing) assert.deepEqual(replies[1].result, {});
      send(5, 'session/set_model', { sessionId, modelId: 'example' });
      const after = await next();
      if (closing) assert.equal(after.error.code, -32602);
      else assert.deepEqual(after.result, {});
    }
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
    assert.deepEqual(calls(), stage === 'workspace list' ? ['workspace list'] : ['workspace list', previewListCall]);
  }
});
