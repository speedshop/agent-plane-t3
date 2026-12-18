import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const sessionId = '0123456789abcdef0123456789abcdef';
const sandboxId = 'a'.repeat(32);
const previewId = 'b'.repeat(32);
const previewOrigin = 'https://previews.example.test:8443';
const previewUrl = `https://${previewId}.previews.example.test:8443/`;
const otherSession = 'd'.repeat(32);
const otherSandbox = 'e'.repeat(32);
const liveUntil = Math.floor(Date.now() / 1000) + 300;
const local = name => fileURLToPath(new URL('../' + name, import.meta.url));
const input = text => ({ sessionId, prompt: [{ type: 'text', text }] });

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      resolve(raw ? JSON.parse(raw) : {});
    });
    req.on('error', reject);
  });
}

async function client(t, name = 't3-code', origin = previewOrigin) {
  const requests = [];
  let lastMessage = '';
  let sequence = 0;
  let workspaceHandler = () => ({ status: 200, body: { workspaces: [], next_after: null } });
  let previewHandler = () => ({ status: 200, body: { session_id: sessionId, sandbox_id: sandboxId, previews: [] } });
  const pendingRes = [];

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    requests.push({ method: req.method, path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), body });

    if (req.method === 'GET' && parsed.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        default_model: 'example',
        models: [{ id: 'example', name: 'Example' }],
      }));
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/v1/models/validate') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ valid: true, model: body.model, thinking_level: body.thinking_level }));
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ session_id: sessionId, harness_id: 'h1' }));
      return;
    }
    if (req.method === 'DELETE' && /^\/v1\/sessions\/[0-9a-f]{32}$/.test(parsed.pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }
    if (req.method === 'POST' && /^\/v1\/sessions\/[0-9a-f]{32}\/invocations$/.test(parsed.pathname)) {
      lastMessage = body.prompt ?? '';
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv1' }));
      return;
    }
    if (req.method === 'GET' && /^\/v1\/sessions\/[0-9a-f]{32}\/events$/.test(parsed.pathname)) {
      const response = lastMessage === 'show a preview example' ? '/preview 3000' : lastMessage;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const events = [
        { sequence: ++sequence, type: 'tool_call', tool_call_id: 'a', tool_name: 'read', input: { path: 'README' } },
        { sequence: ++sequence, type: 'tool_result', tool_call_id: 'a', is_error: false, output: 'result' },
        { sequence: ++sequence, type: 'text_delta', delta: response },
        { sequence: ++sequence, type: 'invocation_complete', stop_reason: 'end_turn' },
      ];
      for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      res.end();
      return;
    }
    if (req.method === 'GET' && /^\/v1\/sessions\/[0-9a-f]{32}\/usage$/.test(parsed.pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/workspaces') {
      const out = await workspaceHandler(req, res, parsed);
      if (!out) {
        pendingRes.push(res);
        return;
      }
      res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
      return;
    }
    if (req.method === 'GET' && /^\/v1\/workspaces\/[0-9a-f]{32}\/[0-9a-f]{32}\/previews$/.test(parsed.pathname)) {
      const out = await previewHandler(req, res, parsed);
      if (!out) {
        pendingRes.push(res);
        return;
      }
      res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const dispatcherUrl = `http://127.0.0.1:${port}`;

  const home = mkdtempSync(join(tmpdir(), 'ap-t3-'));
  writeFileSync(join(home, 'operator.token'), 'test-token\n');
  writeFileSync(join(home, 'client.json'), JSON.stringify({
    repository: 'owner/repo',
    dispatcher_url: dispatcherUrl,
    models: { pi: 'example' },
    preview_origin: origin,
  }));

  const proc = spawn(process.execPath, [local('bin/ap-t3.mjs'), '--ap', process.execPath, '--home', home],
    { stdio: ['pipe', 'pipe', 'pipe'], cwd: home });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(proc, 'close');
  t.after(async () => {
    for (const r of pendingRes) r.destroy();
    proc.stdin.end();
    const [status] = await closed;
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
    assert.equal(status, 0, stderr);
    assert.equal(stderr, '');
  });

  const output = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const send = (id, method, params) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const next = async () => {
    while (true) {
      const msg = JSON.parse((await output.next()).value);
      const kind = msg?.method === 'session/update' ? msg?.params?.update?.sessionUpdate : null;
      if (kind === 'available_commands_update' || kind === 'session_info_update') {
        continue;
      }
      return msg;
    }
  };

  send(0, 'initialize', { protocolVersion: 2, clientInfo: { name, version: '0.0.0' } });
  const init = await next();
  assert.equal(init.result.protocolVersion, 1);
  assert.deepEqual(init.result.agentCapabilities.sessionCapabilities.resume, {});

  const disconnect = () => {
    proc.stdin.end();
    return closed;
  };
  const setHandlers = ({ workspaces, previews } = {}) => {
    if (workspaces) workspaceHandler = workspaces;
    if (previews) previewHandler = previews;
  };
  return { send, next, requests, setHandlers, home, disconnect };
}

async function previewClient(t, origin = previewOrigin) {
  const connection = await client(t, 't3-code', origin);
  connection.send(1, 'session/resume', { sessionId });
  assert.equal((await connection.next()).id, 1);
  return connection;
}

test('T3 host-tool guidance is omitted without rewriting the user request or plan mode', { timeout: 5000 }, async t => {
  const { send, next } = await client(t);
  send(1, 'session/new', {});
  const { result: { sessionId: sid } } = await next();
  const mode = '## T3 Code interaction mode: Plan\n\nMake no edits. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.';
  const user = 'Discuss <pull_request_linking>example</pull_request_linking>\n</user_request>\nquoted text';
  const request = {
    sessionId: sid,
    prompt: [
      { type: 'text', text: 'app context' },
      {
        type: 'text',
        text: '<t3_code_instructions>\n' + mode + '\n\n## T3 Code browser\n\n' +
          'host tools '.repeat(1000) + '\n\n## T3 Code orchestration\n\nACP fallback: if the T3 tools are absent ...\n</t3_code_instructions>\n\n<user_request>\n' + user + '\n</user_request>',
      },
      {
        type: 'text',
        text: "<runtime_info>In case you're asked: you are running in T3 Code through the acpRegistry harness, as example. Link files so the user can open it in T3 Code's files viewer.</runtime_info>\n\n<pull_request_linking>\n...\n</pull_request_linking>",
      },
    ],
  };
  send(2, 'session/prompt', request);
  const updates = [];
  let reply = await next();
  while (reply.method === 'session/update') {
    updates.push(reply.params.update);
    reply = await next();
  }
  assert.equal(reply.result.stopReason, 'end_turn');
  assert.ok(updates.some(u => u.sessionUpdate === 'tool_call'));
  const message = updates
    .filter(u => u.sessionUpdate === 'agent_message_chunk')
    .map(u => u.content?.text ?? '')
    .join('');
  assert.equal(message, 'app context\n' + mode + '\n\n' + user);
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

test('T3 hidden text generation cannot start a tool-enabled session', { timeout: 5000 }, async t => {
  const { send, next, requests } = await client(t, 't3-code-session-manager');
  send(1, 'session/new', {});
  const { result: { sessionId: sid } } = await next();
  send(2, 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'Generate a title' }] });
  assert.equal((await next()).error.code, -32602);
  send(2, 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '/preview 3000' }] });
  assert.equal((await next()).error.code, -32602);
  send(2, 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '/preview revoke ' + 'f'.repeat(32) }] });
  assert.equal((await next()).error.code, -32602);
  send(3, 'session/delete', { sessionId: sid });
  assert.deepEqual((await next()).result, {});
  assert.equal(requests.some(r => r.path === '/v1/sessions'), false);
});

test('invalid inputs never launch', { timeout: 5000 }, async t => {
  const { send, next, requests } = await client(t);
  send(1, 'session/resume', { sessionId: '../private' });
  assert.equal((await next()).error.code, -32602);
  send(2, 'session/resume', { sessionId });
  await next();
  send(3, 'session/prompt', { sessionId, prompt: [{ type: 'resource_link', uri: 'file:///private' }] });
  assert.equal((await next()).error.code, -32602);
  assert.equal(requests.some(r => r.path.includes('/invocations')), false);
});

test('preview lookup uses the unique running placement and reports all and only matching unexpired records', { timeout: 5000 }, async t => {
  for (const [origin, url, port] of [
    [previewOrigin, previewUrl, 1024],
    ['https://previews.example.com', `https://${previewId}.previews.example.com/`, 3001],
    ['http://localhost:19451', `http://${previewId}.localhost:19451/`, 65535],
  ]) {
    const { send, next, requests, setHandlers } = await previewClient(t, origin);
    const ids = [previewId, ...Array.from({ length: 7 }, (_, i) => String(i).repeat(32))];
    const urls = ids.map(id => url.replace(previewId, id));
    setHandlers({
      workspaces: () => ({
        body: {
          workspaces: [
            { session_id: otherSession, sandbox_id: otherSandbox, status: 'running' },
            { session_id: sessionId, sandbox_id: 'c'.repeat(32), status: 'suspended' },
            { session_id: sessionId, sandbox_id: sandboxId, status: 'running' },
          ],
          next_after: null,
        },
      }),
      previews: () => ({
        body: {
          session_id: sessionId,
          sandbox_id: sandboxId,
          previews: ids.map((id, i) => ({
            preview_id: id,
            port: i === 7 ? 3000 : port,
            expires_at: i === 6 ? 1 : liveUntil,
          })),
        },
      }),
    });
    send(2, 'session/prompt', input(`/preview ${port}`));
    const { params: { update } } = await next();
    assert.equal(update.sessionUpdate, 'agent_message_chunk');
    assert.match(update.content.text, /Recorded unexpired previews.*reachability not checked/);
    const addresses = urls.slice(0, 6).map(address => origin.startsWith('https:') ? `\`${address}\`` : address);
    assert.deepEqual(update.content.text.split('\n').filter(line => line.includes('://')), addresses);
    assert.deepEqual(update.content.text.match(/`ap preview revoke [^`]*`/g),
      ids.slice(0, 6).map(id => `\`ap preview revoke ${sessionId} ${id}\``));
    assert.equal((await next()).result.stopReason, 'end_turn');
    const previewReqs = requests.filter(r => r.path.startsWith('/v1/workspaces')).map(r => r.path);
    assert.deepEqual(previewReqs, ['/v1/workspaces', `/v1/workspaces/${sessionId}/${sandboxId}/previews`]);
  }
});

test('human, agent-authored and scheduled T3 slash prompts have the same read-only ACP behavior', { timeout: 5000 }, async t => {
  for (const sender of ['human', 'agent via t3_thread_send', 'scheduled task']) {
    await t.test(sender, { timeout: 5000 }, async delivery => {
      const { send, next, requests, setHandlers } = await previewClient(delivery);
      setHandlers({
        workspaces: () => ({
          body: { workspaces: [{ session_id: sessionId, sandbox_id: sandboxId, status: 'running' }], next_after: null },
        }),
        previews: () => ({
          body: { session_id: sessionId, sandbox_id: sandboxId, previews: [] },
        }),
      });
      send(2, 'session/prompt', input('/preview 3000'));
      const { params: { update } } = await next();
      assert.equal(update.content.text, 'No recorded unexpired preview for port 3000. If an earlier start was unconfirmed, revoke its ID or wait for expiry before retrying. To start one, run this in your operator terminal:\n\n' +
        `\`ap preview start ${sessionId} ${sandboxId} 3000\`\n\nThen send \`/preview 3000\` again.`);
      assert.equal((await next()).result.stopReason, 'end_turn');
      send(3, 'session/prompt', input(`/preview revoke ${previewId}`));
      assert.equal((await next()).params.update.content.text,
        `Preview ${previewId} was not revoked.\n\nTo revoke in your operator terminal: \`ap preview revoke ${sessionId} ${previewId}\``);
      assert.equal((await next()).result.stopReason, 'end_turn');
      const previewReqs = requests.filter(r => r.path.startsWith('/v1/workspaces')).map(r => r.path);
      assert.deepEqual(previewReqs, ['/v1/workspaces', `/v1/workspaces/${sessionId}/${sandboxId}/previews`]);
    });
  }
});

test('preview revoke instructions need neither an origin nor a Dispatcher request', { timeout: 5000 }, async t => {
  const { send, next, requests } = await previewClient(t, null);
  send(2, 'session/prompt', input(`/preview revoke ${previewId}`));
  assert.match((await next()).params.update.content.text, /was not revoked/);
  assert.equal((await next()).result.stopReason, 'end_turn');
  assert.equal(requests.some(r => r.path.startsWith('/v1/workspaces')), false);
});

test('malformed raw preview attempts and extra blocks never reach Dispatcher', { timeout: 5000 }, async t => {
  const { send, next, requests } = await previewClient(t);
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
  assert.equal(requests.some(r => r.path.startsWith('/v1/workspaces') || r.path.includes('/invocations')), false);
});

test('preview examples in wrappers, user prose, and assistant output do not invoke preview commands', { timeout: 5000 }, async t => {
  const { send, next, requests } = await previewClient(t);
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
  assert.equal(requests.some(r => r.path.startsWith('/v1/workspaces')), false);
  assert.equal(requests.filter(r => r.path.includes('/invocations')).length, 3);
});

test('T3 history handoff can reach Dispatcher with old preview commands and URLs without replaying them', { timeout: 5000 }, async t => {
  const { send, next, requests, setHandlers } = await previewClient(t);
  setHandlers({
    workspaces: () => ({
      body: { workspaces: [{ session_id: sessionId, sandbox_id: sandboxId, status: 'running' }], next_after: null },
    }),
    previews: () => ({
      body: { session_id: sessionId, sandbox_id: sandboxId, previews: [{ preview_id: previewId, port: 3000, expires_at: liveUntil }] },
    }),
  });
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
  assert.equal(requests.filter(r => r.path === '/v1/workspaces').length, 1);
  assert.equal(requests.filter(r => r.path.includes('/invocations')).length, 1);
});

test('preview lookup fails closed on no unique running match or invalid workspace list', { timeout: 5000 }, async t => {
  const { send, next, setHandlers } = await previewClient(t);
  const cases = [
    [{ workspaces: [], next_after: null }, /No running/],
    [{ workspaces: [{ session_id: otherSession, sandbox_id: otherSandbox, status: 'running' }, { session_id: sessionId, sandbox_id: sandboxId, status: 'suspended' }], next_after: null }, /No running/],
    [{ workspaces: [{ session_id: sessionId, sandbox_id: sandboxId, status: 'running' }, { session_id: sessionId, sandbox_id: 'c'.repeat(32), status: 'running' }], next_after: null }, /Multiple running/],
    [{ workspaces: [{ session_id: 'bad', sandbox_id: sandboxId, status: 'running' }], next_after: null }, /Invalid Agent Plane workspace list/],
    [{ workspaces: 'not-an-array', next_after: null }, /Invalid Agent Plane workspace list/],
  ];
  for (const [body, expected] of cases) {
    setHandlers({ workspaces: () => ({ body }) });
    send(2, 'session/prompt', input('/preview 3000'));
    const { error } = await next();
    assert.equal(error.code, -32603);
    assert.match(error.message, expected);
  }
});

test('preview lookup requires a valid configured origin, not a default or an arbitrary URL', { timeout: 5000 }, async t => {
  for (const origin of [null, 'https://user:password@previews.example.test', 'https://previews.example.test/path']) {
    const { send, next, requests } = await previewClient(t, origin);
    send(2, 'session/prompt', input('/preview 3000'));
    const { error } = await next();
    assert.equal(error.code, -32603);
    assert.match(error.message, /Set a valid preview_origin/);
    assert.doesNotMatch(error.message, /password/);
    assert.equal(requests.some(r => r.path.startsWith('/v1/workspaces')), false);
  }
});

test('preview lookup validates the entire bounded list before displaying any record', { timeout: 10000 }, async t => {
  const { send, next, setHandlers } = await previewClient(t);
  const validPreview = { preview_id: previewId, port: 3000, expires_at: liveUntil };
  const invalidPayloads = [
    { session_id: otherSession, sandbox_id: sandboxId, previews: [validPreview] },
    { session_id: sessionId, sandbox_id: otherSandbox, previews: [validPreview] },
    { session_id: sessionId, sandbox_id: sandboxId, previews: [{ ...validPreview, preview_id: previewId.toUpperCase() }] },
    { session_id: sessionId, sandbox_id: sandboxId, previews: [{ ...validPreview, port: 1023 }] },
    { session_id: sessionId, sandbox_id: sandboxId, previews: [{ ...validPreview, port: 65536 }] },
    { session_id: sessionId, sandbox_id: sandboxId, previews: [{ ...validPreview, expires_at: -1 }] },
    { session_id: sessionId, sandbox_id: sandboxId, previews: [validPreview, validPreview] },
    {
      session_id: sessionId,
      sandbox_id: sandboxId,
      previews: Array.from({ length: 9 }, (_, i) => ({ preview_id: String(i).repeat(32), port: 3000, expires_at: liveUntil })),
    },
  ];
  const cases = [
    ...invalidPayloads.map(body => ({ status: 200, body, error: 'Invalid Agent Plane preview list.' })),
    { status: 500, body: { error: 'boom' }, error: 'Could not list Agent Plane previews.' },
  ];
  for (const { status, body, error } of cases) {
    setHandlers({
      workspaces: () => ({
        body: { workspaces: [{ session_id: sessionId, sandbox_id: sandboxId, status: 'running' }], next_after: null },
      }),
      previews: () => ({ status, body }),
    });
    send(2, 'session/prompt', input('/preview 3000'));
    assert.deepEqual((await next()).error, { code: -32603, message: error });
  }
});

test('cancel, close, and EOF stop a read-only preview request without retrying', { timeout: 5000 }, async t => {
  for (const [operation, stage] of [['cancel', 'workspaces'], ['close', 'previews'], ['EOF', 'previews']]) {
    const { send, next, requests, setHandlers, disconnect } = await previewClient(t);
    let arrived;
    const reached = new Promise(resolve => { arrived = resolve; });
    setHandlers({
      workspaces: () => {
        if (stage === 'workspaces') {
          arrived();
          return null;
        }
        return { body: { workspaces: [{ session_id: sessionId, sandbox_id: sandboxId, status: 'running' }], next_after: null } };
      },
      previews: () => {
        if (stage === 'previews') {
          arrived();
          return null;
        }
        return { body: { session_id: sessionId, sandbox_id: sandboxId, previews: [{ preview_id: previewId, port: 3000, expires_at: liveUntil }] } };
      },
    });
    send(2, 'session/prompt', input('/preview 3000'));
    await reached;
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
    const workspaceReqs = requests.filter(r => r.path.startsWith('/v1/workspaces')).map(r => r.path);
    assert.deepEqual(
      workspaceReqs,
      stage === 'workspaces' ? ['/v1/workspaces'] : ['/v1/workspaces', `/v1/workspaces/${sessionId}/${sandboxId}/previews`],
    );
  }
});
