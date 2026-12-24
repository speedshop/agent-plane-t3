import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractT3ThreadId,
  lookupThreadSession,
  parseContextHandoffPrompt,
  recordThreadSession,
  removeThreadSession,
} from '../lib/thread_registry.mjs';

const local = name => fileURLToPath(new URL('../' + name, import.meta.url));
const SOURCE_SESSION_ID = '11'.repeat(16);
const FORKED_SESSION_ID = '22'.repeat(16);
const SANDBOX_ID = 'aa'.repeat(16);
const SANDBOX_ENDPOINT_ID = 'bb'.repeat(16);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(text ? JSON.parse(text) : {});
    });
    req.on('error', reject);
  });
}

async function startMockT3Mcp(t) {
  const toolCalls = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'mcp-sess-oaths' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/call') {
      toolCalls.push({ name: body.params?.name, arguments: body.params?.arguments });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: `ok:${body.params?.name}` }] },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  return {
    endpoint: `http://127.0.0.1:${port}/mcp`,
    authorization: 'Bearer t3-mcp-oaths-token',
    toolCalls,
  };
}

async function startMockDispatcher(t, {
  onInvocation,
  onHandoff,
  onFork,
  onListInvocations,
  rejectModel,
} = {}) {
  const requests = [];
  const clientToolCompletions = [];
  let nextSeq = 1;
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.headers.authorization !== 'Bearer test-op-token') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    requests.push({ method: req.method, path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), body });

    if (req.method === 'GET' && parsed.pathname === '/v1/models') {
      const h = parsed.searchParams.get('harness') ?? 'pi';
      const byHarness = {
        pi: { default_model: 'pi-sonnet', models: [{ id: 'pi-sonnet', name: 'Pi Sonnet', thinking_levels: ['low', 'high'], default_thinking_level: 'low' }] },
        claude: { default_model: 'claude-sonnet-5-5', models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet', thinking_levels: ['low', 'high'], default_thinking_level: 'low' }] },
        codex: { default_model: 'gpt-6.3-astra', models: [{ id: 'gpt-6.3-astra', name: 'Codex Astra', thinking_levels: ['medium', 'high'], default_thinking_level: 'medium' }] },
        agy: { default_model: 'gemini-4-neon', models: [{ id: 'gemini-4-neon', name: 'Gemini Neon', thinking_levels: ['low', 'high'], default_thinking_level: 'low' }] },
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(byHarness[h] ?? byHarness.pi));
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/v1/models/validate') {
      if (rejectModel && rejectModel(body)) {
        res.writeHead(422, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ valid: false, error: 'model_not_allowed', reason: `Model ${body.model} rejected` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ valid: true, model: body.model, thinking_level: body.thinking_level }));
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/v1/sessions') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        session_id: SOURCE_SESSION_ID,
        harness: body.harness ?? 'pi',
        harness_id: 'h-src-1',
        sandbox_id: SANDBOX_ID,
        sandbox_endpoint_id: SANDBOX_ENDPOINT_ID,
      }));
      return;
    }

    const handoffMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/handoff$/.exec(parsed.pathname);
    if (req.method === 'POST' && handoffMatch) {
      if (onHandoff) {
        const custom = onHandoff(handoffMatch[1], body);
        if (custom?.status && custom.status >= 400) {
          res.writeHead(custom.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(custom.body));
          return;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        session_id: handoffMatch[1],
        harness: body.target_harness,
        previous_harness: 'pi',
        previous_harness_id: 'h-src-1',
        harness_id: `h-${body.target_harness}-2`,
        model_id: body.model ?? 'claude-sonnet-5-5',
        sandbox_id: SANDBOX_ID,
        sandbox_endpoint_id: SANDBOX_ENDPOINT_ID,
        closure_confirmed: true,
        transcript_entries: 4,
      }));
      return;
    }

    const forkMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/fork$/.exec(parsed.pathname);
    if (req.method === 'POST' && forkMatch) {
      if (onFork) {
        const custom = onFork(forkMatch[1], body);
        if (custom?.status && custom.status >= 400) {
          res.writeHead(custom.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(custom.body));
          return;
        }
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        session_id: FORKED_SESSION_ID,
        forked_from_session_id: forkMatch[1],
        harness: body.harness ?? 'pi',
        harness_id: `h-fork-${body.harness ?? 'pi'}`,
        sandbox_endpoint_id: null,
        seeded_entries: 6,
      }));
      return;
    }

    const clientToolMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/client_tools\/([^/]+)$/.exec(parsed.pathname);
    if (req.method === 'POST' && clientToolMatch) {
      clientToolCompletions.push({ sessionId: clientToolMatch[1], callId: clientToolMatch[2], body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const invMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/invocations$/.exec(parsed.pathname);
    if (req.method === 'GET' && invMatch) {
      const list = typeof onListInvocations === 'function' ? onListInvocations(invMatch[1]) : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocations: list }));
      return;
    }
    if (req.method === 'POST' && invMatch) {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: `inv-${requests.length}` }));
      return;
    }

    const cancelInvMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/invocations\/([^/]+)\/cancel$/.exec(parsed.pathname);
    if (req.method === 'POST' && cancelInvMatch) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: cancelInvMatch[2], status: 'cancelled' }));
      return;
    }

    const eventsMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/events$/.exec(parsed.pathname);
    if (req.method === 'GET' && eventsMatch) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const events = onInvocation ? onInvocation(eventsMatch[1]) : [
        { sequence: nextSeq++, type: 'text_delta', delta: 'ok' },
        {
          sequence: nextSeq++,
          type: 'invocation_complete',
          stop_reason: 'end_turn',
          usage: { input_tokens: 400, output_tokens: 120, cache_read_tokens: 50, cost_usd_micros: 900 },
        },
      ];
      for (const ev of events) {
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      }
      res.end();
      return;
    }

    if (req.method === 'GET' && /^\/v1\/sessions\/[0-9a-f]{32}$/.test(parsed.pathname)) {
      const sid = parsed.pathname.split('/').at(-1);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        session_id: sid,
        harness: 'codex',
        harness_id: 'a0'.repeat(16),
        model_id: 'gpt-6.3-astra',
        project: 'owner/repo',
        repository: 'owner/repo',
        compartment: 'comp-1',
        policy_revision: 'rev-1',
        workspace_seconds: 3600,
        sandbox_id: SANDBOX_ID,
        sandbox_endpoint_id: SANDBOX_ENDPOINT_ID,
        status: 'running',
      }));
      return;
    }

    if (req.method === 'GET' && /^\/v1\/sessions\/[0-9a-f]{32}\/usage$/.test(parsed.pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }

    if (req.method === 'DELETE' && /^\/v1\/sessions\/[0-9a-f]{32}$/.test(parsed.pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  return { dispatcherUrl: `http://127.0.0.1:${port}`, requests, clientToolCompletions };
}

function createSharedHome(t, dispatcherUrl) {
  const home = mkdtempSync(join(tmpdir(), 'ap-t3-oaths-'));
  const apNoop = join(home, 'ap-noop');
  writeFileSync(apNoop, '#!/bin/sh\nexit 0\n');
  chmodSync(apNoop, 0o755);
  writeFileSync(join(home, 'operator.token'), 'test-op-token\n');
  writeFileSync(join(home, 'client.json'), JSON.stringify({
    dispatcher_url: dispatcherUrl,
    repository: 'owner/repo',
    project: 'owner/repo',
  }));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, apNoop };
}

async function spawnClient(t, { home, apNoop, harness = 'pi', clientName = 't3-code', extraEnv = {} }) {
  const proc = spawn(process.execPath, [local('bin/ap-t3.mjs'), '--ap', apNoop, '--home', home, '--harness', harness], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: home,
    env: { ...process.env, ...extraEnv },
  });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(proc, 'close');
  t.after(async () => {
    proc.stdin.end();
    const [status] = await closed;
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

  send(0, 'initialize', { protocolVersion: 2, clientInfo: { name: clientName, version: '0.1.0' } });
  const init = await next();
  assert.equal(init.result.protocolVersion, 1);
  return { send, next, init: init.result };
}

describe('thread_registry helpers', () => {
  test('extracts thread ID from direct params, _meta, MCP URL, and Bearer JWT', () => {
    assert.equal(extractT3ThreadId({ threadId: 't-direct' }), 't-direct');
    assert.equal(extractT3ThreadId({ _meta: { threadId: 't-meta' } }), 't-meta');
    assert.equal(
      extractT3ThreadId({
        mcpServers: [{ name: 't3-code', type: 'http', url: 'http://127.0.0.1:4100/mcp?threadId=t-query' }],
      }),
      't-query',
    );
    const jwtPayload = Buffer.from(JSON.stringify({ threadId: 't-jwt' })).toString('base64url');
    assert.equal(
      extractT3ThreadId({
        mcpServers: [{
          name: 't3-code',
          type: 'http',
          url: 'http://127.0.0.1:4100/mcp',
          headers: [{ name: 'Authorization', value: `Bearer hdr.${jwtPayload}.sig` }],
        }],
      }),
      't-jwt',
    );
  });

  test('distinguishes cross-harness handoff from /btw side-chat fork prompts', () => {
    const handoff = parseContextHandoffPrompt([
      '## T3 Code interaction mode: Default',
      'Treat this mode as active until T3 Code supplies a different interaction-mode instruction.',
      '',
      'Context handoff (full_thread_summary):',
      'Provider context handoff. Thread: ba71b321-3d1d-480d-9db4-990a381d13cc. Covered app runs: 1-1.',
      '',
      'User message:',
      'Continue work',
    ].join('\n'));
    assert.deepEqual(handoff, { kind: 'handoff', sourceThreadId: 'ba71b321-3d1d-480d-9db4-990a381d13cc' });

    const sideChat = parseContextHandoffPrompt([
      'Context handoff (full_thread_summary):',
      'Provider context handoff. Thread: 18b1d0e5-c183-4556-ac50-cd31015e22bd. Covered app runs: 1-4.',
      '',
      'You are in a side chat beside the main thread. The main thread may still be running in the same worktree.',
      '',
      'User message:',
      'Quick question',
    ].join('\n'));
    assert.deepEqual(sideChat, { kind: 'fork', sourceThreadId: '18b1d0e5-c183-4556-ac50-cd31015e22bd' });

    assert.equal(parseContextHandoffPrompt('Normal user prompt'), null);
  });

  test('persists, looks up, and conditionally removes thread session entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ap-t3-reg-'));
    try {
      const regPath = join(dir, 't3-threads.json');
      recordThreadSession(regPath, 'thread-1', { dispatcherSessionId: SOURCE_SESSION_ID, harness: 'pi' });
      assert.equal(lookupThreadSession(regPath, 'thread-1')?.dispatcherSessionId, SOURCE_SESSION_ID);
      removeThreadSession(regPath, 'thread-1', FORKED_SESSION_ID);
      assert.equal(lookupThreadSession(regPath, 'thread-1')?.dispatcherSessionId, SOURCE_SESSION_ID);
      removeThreadSession(regPath, 'thread-1', SOURCE_SESSION_ID);
      assert.equal(lookupThreadSession(regPath, 'thread-1'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('T3-SAFE-UI-TOOLS: allows all 7 safe thread-scoped tools, strips cross-thread keys, and blocks disallowed tools', { timeout: 10000 }, async t => {
  const mcp = await startMockT3Mcp(t);
  const disp = await startMockDispatcher(t, {
    onInvocation: () => [
      { sequence: 1, type: 'client_tool_request', call_id: 'c1', tool: 'link_pull_request', arguments: { url: 'https://github.com/o/r/pull/1', threadId: 'evil-thread' } },
      { sequence: 2, type: 'client_tool_request', call_id: 'c2', tool: 'unlink_pull_request', arguments: { url: 'https://github.com/o/r/pull/1', environmentId: 'evil-env' } },
      { sequence: 3, type: 'client_tool_request', call_id: 'c3', tool: 'list_thread_pull_requests', arguments: { thread_id: 'evil-thread-2' } },
      { sequence: 4, type: 'client_tool_request', call_id: 'c4', tool: 'send_to_user', arguments: { message: 'hi', threadIds: ['a', 'b'] } },
      { sequence: 5, type: 'client_tool_request', call_id: 'c5', tool: 't3_thread_organize', arguments: { tags: ['qa'], environment_id: 'evil-env-2' } },
      { sequence: 6, type: 'client_tool_request', call_id: 'c6', tool: 't3_thread_update', arguments: { action: 'rename', title: 'Scoped Title' } },
      { sequence: 7, type: 'client_tool_request', call_id: 'c7', tool: 't3_queue', arguments: { action: 'list', threadId: 'evil-thread-3' } },
      { sequence: 8, type: 'client_tool_request', call_id: 'c8', tool: 't3_queue', arguments: { action: 'enqueue', prompt: 'mutating!' } },
      { sequence: 9, type: 'client_tool_request', call_id: 'c9', tool: 't3_thread_create', arguments: { title: 'disallowed' } },
      { sequence: 10, type: 'text_delta', delta: 'done' },
      { sequence: 11, type: 'invocation_complete', stop_reason: 'end_turn' },
    ],
  });

  const { home, apNoop } = createSharedHome(t, disp.dispatcherUrl);
  const { send, next } = await spawnClient(t, { home, apNoop, harness: 'claude' });
  const mcpServers = [{
    name: 't3-code',
    type: 'http',
    url: mcp.endpoint,
    headers: [{ name: 'Authorization', value: mcp.authorization }],
  }];

  send(1, 'session/new', { mcpServers });
  const { result: { sessionId } } = await next();
  send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Exercise T3 tools' }] });
  while (true) {
    const msg = await next();
    if (msg.id === 2) {
      assert.equal(msg.result.stopReason, 'end_turn');
      break;
    }
  }

  assert.deepEqual(
    mcp.toolCalls.map(c => c.name),
    [
      'link_pull_request',
      'unlink_pull_request',
      'list_thread_pull_requests',
      'send_to_user',
      't3_thread_organize',
      't3_thread_update',
      't3_queue',
    ],
  );
  for (const call of mcp.toolCalls) {
    assert.equal('threadId' in call.arguments, false);
    assert.equal('thread_id' in call.arguments, false);
    assert.equal('threadIds' in call.arguments, false);
    assert.equal('environmentId' in call.arguments, false);
    assert.equal('environment_id' in call.arguments, false);
  }

  const byId = new Map(disp.clientToolCompletions.map(c => [c.callId, c.body]));
  assert.match(byId.get('c8').error, /not allowed/i);
  assert.match(byId.get('c9').error, /not allowed/i);
  for (const okId of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']) {
    assert.ok(byId.get(okId)?.result, `expected result for ${okId}`);
  }
});

test('T3-TITLES-ATTACHMENTS-USAGE: emits session_info_update without extra thinking turn and syncs native usage logs', { timeout: 10000 }, async t => {
  const usageDir = mkdtempSync(join(tmpdir(), 'ap-t3-usage-oath-'));
  t.after(() => rmSync(usageDir, { recursive: true, force: true }));

  const disp = await startMockDispatcher(t);
  const { home, apNoop } = createSharedHome(t, disp.dispatcherUrl);

  const { send, next } = await spawnClient(t, {
    home,
    apNoop,
    harness: 'claude',
    extraEnv: { AP_T3_USAGE_DIR: usageDir },
  });
  send(1, 'session/new', {});
  const { result: { sessionId } } = await next();
  send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Please fix the flaky database migration test' }] });
  const updates = [];
  while (true) {
    const msg = await next();
    if (msg.id === 2) {
      assert.equal(msg.result.stopReason, 'end_turn');
      break;
    }
    updates.push(msg.params.update);
  }

  const titleUpdates = updates.filter(u => u.sessionUpdate === 'session_info_update');
  assert.deepEqual(titleUpdates.map(u => u.title), ['Fix the flaky database migration test']);
  const invocationPosts = disp.requests.filter(r => r.method === 'POST' && r.path.endsWith('/invocations'));
  assert.equal(invocationPosts.length, 1, 'title generation must not trigger an extra LLM/thinking invocation');

  const usageFile = join(usageDir, `${SOURCE_SESSION_ID}.jsonl`);
  const usageLines = readFileSync(usageFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(usageLines[0].type, 'session');
  assert.equal(usageLines[1].type, 'usage');
  assert.equal(usageLines[1].usage.input, 400);
  assert.equal(usageLines[1].usage.output, 120);

  const hidden = await spawnClient(t, { home, apNoop, harness: 'claude', clientName: 't3-hidden-title' });
  hidden.send(1, 'session/new', {});
  const { result: { sessionId: hiddenSid } } = await hidden.next();
  hidden.send(2, 'session/prompt', { sessionId: hiddenSid, prompt: [{ type: 'text', text: 'Generate a title' }] });
  const hiddenRes = await hidden.next();
  assert.ok(hiddenRes.error, 'non-interactive hidden text generation must be rejected');
  assert.equal(disp.requests.filter(r => r.method === 'POST' && r.path.endsWith('/invocations')).length, 1);
});

test('T3-IN-PLACE-HANDOFF: direct ACP session/handoff swaps harness in place preserving sandbox and thread continuity', { timeout: 10000 }, async t => {
  const disp = await startMockDispatcher(t);
  const { home, apNoop } = createSharedHome(t, disp.dispatcherUrl);
  const { send, next } = await spawnClient(t, { home, apNoop, harness: 'pi' });

  send(1, 'session/new', {});
  const { result: { sessionId } } = await next();

  send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Write qa_pi.txt' }] });
  while ((await next()).id !== 2) {}

  send(3, 'session/handoff', { sessionId, targetHarness: 'claude', modelId: 'claude-sonnet-5-5', thinkingLevel: 'high' });
  const handoffRes = await next();
  assert.equal(handoffRes.id, 3);
  assert.equal(handoffRes.result.sessionId, sessionId);
  assert.equal(handoffRes.result.harness, 'claude');
  assert.equal(handoffRes.result.previousHarness, 'pi');
  assert.equal(handoffRes.result.sandboxId, SANDBOX_ID);
  assert.equal(handoffRes.result.sandboxEndpointId, SANDBOX_ENDPOINT_ID);

  const handoffPost = disp.requests.find(r => r.method === 'POST' && r.path === `/v1/sessions/${SOURCE_SESSION_ID}/handoff`);
  assert.ok(handoffPost);
  assert.deepEqual(handoffPost.body, {
    target_harness: 'claude',
    model: 'claude-sonnet-5-5',
    thinking_level: 'high',
  });

  send(4, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Read qa_pi.txt' }] });
  while ((await next()).id !== 4) {}
  const invPosts = disp.requests.filter(r => r.method === 'POST' && r.path === `/v1/sessions/${SOURCE_SESSION_ID}/invocations`);
  assert.equal(invPosts.length, 2);
  assert.equal(invPosts[1].body.model, 'claude-sonnet-5-5');
  assert.equal(invPosts[1].body.thinking_level, 'high');
});

test('T3-IN-PLACE-HANDOFF: cross-process T3 provider handoff swaps harness in place via shared thread registry', { timeout: 10000 }, async t => {
  const disp = await startMockDispatcher(t);
  const { home, apNoop } = createSharedHome(t, disp.dispatcherUrl);
  const t3ThreadId = 'ba71b321-3d1d-480d-9db4-990a381d13cc';

  const piClient = await spawnClient(t, { home, apNoop, harness: 'pi' });
  piClient.send(1, 'session/new', { threadId: t3ThreadId });
  const { result: { sessionId: piSid } } = await piClient.next();
  piClient.send(2, 'session/prompt', { sessionId: piSid, prompt: [{ type: 'text', text: 'Create file in sandbox' }] });
  while ((await piClient.next()).id !== 2) {}

  const claudeClient = await spawnClient(t, { home, apNoop, harness: 'claude' });
  claudeClient.send(1, 'session/new', { threadId: t3ThreadId });
  const { result: { sessionId: claudeSid } } = await claudeClient.next();
  const handoffPrompt = [
    '## T3 Code interaction mode: Default',
    'Treat this mode as active until T3 Code supplies a different interaction-mode instruction.',
    '',
    'Context handoff (full_thread_summary):',
    `Provider context handoff. Thread: ${t3ThreadId}. Covered app runs: 1-1.`,
    '',
    'User message:',
    'Read the file created by Pi',
  ].join('\n');
  claudeClient.send(2, 'session/prompt', { sessionId: claudeSid, prompt: [{ type: 'text', text: handoffPrompt }] });
  const claudeUpdates = [];
  while (true) {
    const msg = await claudeClient.next();
    if (msg.id === 2) {
      assert.equal(msg.result.stopReason, 'end_turn');
      break;
    }
    claudeUpdates.push(msg.params.update);
  }

  const createPosts = disp.requests.filter(r => r.method === 'POST' && r.path === '/v1/sessions');
  assert.equal(createPosts.length, 1, 'provider handoff must not create a second Agent Plane session');
  const handoffPosts = disp.requests.filter(r => r.method === 'POST' && r.path === `/v1/sessions/${SOURCE_SESSION_ID}/handoff`);
  assert.equal(handoffPosts.length, 1);
  assert.equal(handoffPosts[0].body.target_harness, 'claude');

  assert.deepEqual(claudeUpdates.filter(u => u.sessionUpdate === 'session_info_update'), []);
});

test('T3-CONTEXT-FORK: ACP session/fork and /btw side-chat fork launch isolated sessions with zero inherited grants', { timeout: 10000 }, async t => {
  const mcp = await startMockT3Mcp(t);
  const disp = await startMockDispatcher(t);
  const { home, apNoop } = createSharedHome(t, disp.dispatcherUrl);
  const t3ThreadId = '18b1d0e5-c183-4556-ac50-cd31015e22bd';

  const piClient = await spawnClient(t, { home, apNoop, harness: 'pi' });
  assert.deepEqual(piClient.init.agentCapabilities.sessionCapabilities.fork, {});

  piClient.send(1, 'session/new', {
    threadId: t3ThreadId,
    mcpServers: [{ name: 't3-code', type: 'http', url: mcp.endpoint, headers: [{ name: 'Authorization', value: mcp.authorization }] }],
  });
  const { result: { sessionId: srcSid } } = await piClient.next();
  piClient.send(2, 'session/prompt', { sessionId: srcSid, prompt: [{ type: 'text', text: 'Initial context' }] });
  while ((await piClient.next()).id !== 2) {}

  piClient.send(3, 'session/fork', { sessionId: srcSid, harness: 'claude', modelId: 'claude-sonnet-5-5' });
  const forkRes = await piClient.next();
  assert.equal(forkRes.id, 3);
  assert.equal(forkRes.result.sessionId, FORKED_SESSION_ID);
  assert.notEqual(forkRes.result.sessionId, SOURCE_SESSION_ID);
  assert.equal(forkRes.result.forkedFromSessionId, SOURCE_SESSION_ID);
  assert.equal(forkRes.result.sandboxEndpointId, null);
  assert.equal(forkRes.result.seededEntries, 6);

  const forkPost = disp.requests.find(r => r.method === 'POST' && r.path === `/v1/sessions/${SOURCE_SESSION_ID}/fork`);
  assert.ok(forkPost);
  assert.equal(forkPost.body.harness, 'claude');
  assert.equal(forkPost.body.model, 'claude-sonnet-5-5');

  const codexClient = await spawnClient(t, { home, apNoop, harness: 'codex' });
  codexClient.send(1, 'session/new', {});
  const { result: { sessionId: sideSid } } = await codexClient.next();
  const sideChatPrompt = [
    'Context handoff (full_thread_summary):',
    `Provider context handoff. Thread: ${t3ThreadId}. Covered app runs: 1-2.`,
    '',
    'You are in a side chat beside the main thread. The main thread may still be running in the same worktree.',
    '',
    'User message:',
    'Explain how the auth middleware works',
  ].join('\n');
  codexClient.send(2, 'session/prompt', { sessionId: sideSid, prompt: [{ type: 'text', text: sideChatPrompt }] });
  const sideUpdates = [];
  while (true) {
    const msg = await codexClient.next();
    if (msg.id === 2) {
      assert.equal(msg.result.stopReason, 'end_turn');
      break;
    }
    sideUpdates.push(msg.params.update);
  }

  const allForkPosts = disp.requests.filter(r => r.method === 'POST' && r.path === `/v1/sessions/${SOURCE_SESSION_ID}/fork`);
  assert.equal(allForkPosts.length, 2);
  assert.equal(allForkPosts[1].body.harness, 'codex');
  assert.equal(disp.requests.filter(r => r.path.endsWith('/handoff')).length, 0);
  assert.ok(disp.requests.some(r => r.method === 'POST' && r.path === `/v1/sessions/${FORKED_SESSION_ID}/invocations`));
  assert.deepEqual(
    sideUpdates.filter(u => u.sessionUpdate === 'session_info_update').map(u => u.title),
    ['Explain how the auth middleware works'],
  );

  piClient.send(4, 'session/set_config_option', { sessionId: srcSid, configId: 'model', value: 'claude-sonnet-5-5' });
  await piClient.next();
  const piSideClient = await spawnClient(t, { home, apNoop, harness: 'pi' });
  piSideClient.send(1, 'session/new', {});
  const { result: { sessionId: piSideSid } } = await piSideClient.next();
  piSideClient.send(2, 'session/prompt', { sessionId: piSideSid, prompt: [{ type: 'text', text: sideChatPrompt }] });
  while ((await piSideClient.next()).id !== 2) {}
  const piForkPosts = disp.requests.filter(r => r.method === 'POST' && r.path === `/v1/sessions/${SOURCE_SESSION_ID}/fork`);
  assert.equal(piForkPosts.length, 3);
  assert.equal(piForkPosts[2].body.harness, 'pi');
  assert.equal(piForkPosts[2].body.model, 'claude-sonnet-5-5');
});

test('SWARM5-004: session/resume + session/cancel after restart resolves thread-registry dispatcherSessionId and cancels orphaned invocations', { timeout: 10000 }, async t => {
  const orphanInvId = 'deadbeef'.repeat(4);
  const cancelledIds = [];
  const disp = await startMockDispatcher(t, {
    onListInvocations: sid => (
      sid === FORKED_SESSION_ID && cancelledIds.length === 0
        ? [{ invocation_id: orphanInvId, status: 'running' }]
        : []
    ),
  });
  const { home, apNoop } = createSharedHome(t, disp.dispatcherUrl);
  const sideThreadId = 'thread-swarm5-004-side';

  const first = await spawnClient(t, { home, apNoop, harness: 'pi' });
  first.send(1, 'session/new', { _meta: { t3ThreadId: 'thread-swarm5-004-main' } });
  const { result: { sessionId: mainSid } } = await first.next();
  first.send(2, 'session/prompt', { sessionId: mainSid, prompt: [{ type: 'text', text: 'hello main' }] });
  while ((await first.next()).id !== 2) {}

  const sideBefore = await spawnClient(t, { home, apNoop, harness: 'pi' });
  sideBefore.send(1, 'session/new', { _meta: { t3ThreadId: sideThreadId } });
  const { result: { sessionId: draftSideSid } } = await sideBefore.next();
  const sidePrompt = [
    'Context handoff (full_thread_summary):',
    'Provider context handoff. Thread: thread-swarm5-004-main. Covered app runs: 1-1.',
    '',
    'You are in a side chat beside the main thread.',
    '',
    'User message:',
    'What is 6 * 7?',
  ].join('\n');
  sideBefore.send(2, 'session/prompt', { sessionId: draftSideSid, prompt: [{ type: 'text', text: sidePrompt }] });
  while ((await sideBefore.next()).id !== 2) {}

  const resumed = await spawnClient(t, { home, apNoop, harness: 'pi' });
  resumed.send(1, 'session/resume', { sessionId: draftSideSid, _meta: { t3ThreadId: sideThreadId } });
  const resumeResp = await resumed.next();
  assert.equal(resumeResp.id, 1);

  resumed.send(2, 'session/cancel', { sessionId: draftSideSid });
  const cancelResp = await resumed.next();
  assert.equal(cancelResp.id, 2);

  resumed.send(3, 'session/prompt', { sessionId: draftSideSid, prompt: [{ type: 'text', text: 'Continue after restart' }] });
  while (true) {
    const msg = await resumed.next();
    if (msg.id === 3) {
      assert.equal(msg.result.stopReason, 'end_turn');
      break;
    }
  }

  const reloaded = await spawnClient(t, { home, apNoop, harness: 'pi' });
  reloaded.send(1, 'session/resume', { sessionId: draftSideSid });
  assert.equal((await reloaded.next()).error, undefined);
  reloaded.send(2, 'session/prompt', { sessionId: draftSideSid, prompt: [{ type: 'text', text: 'Continue without thread metadata' }] });
  while ((await reloaded.next()).id !== 2) {}

  const cancelReqs = disp.requests.filter(
    r => r.method === 'POST' && r.path === `/v1/sessions/${FORKED_SESSION_ID}/invocations/${orphanInvId}/cancel`,
  );
  assert.equal(cancelReqs.length, 1, 'expected orphaned running invocation on FORKED_SESSION_ID to be cancelled');

  const resumedInvPosts = disp.requests.filter(
    r => r.method === 'POST' && r.path === `/v1/sessions/${FORKED_SESSION_ID}/invocations`,
  );
  assert.equal(resumedInvPosts.length, 3, 'expected resumed prompt to target FORKED_SESSION_ID, not draftSideSid');
  assert.equal(
    disp.requests.filter(r => r.path.includes(draftSideSid)).length,
    0,
    'resumed side-chat must not call Dispatcher with local draftSideSid',
  );
});

test('BUG4-AGENT-SWITCH: switching agents on an existing T3 thread preserves sandbox via signed handoff even without handoff prompt wrapper and never silently drops sandbox on 409', { timeout: 10000 }, async t => {
  let handoffAttempts = 0;
  const disp = await startMockDispatcher(t, {
    onHandoff: (_sid, _body) => {
      handoffAttempts += 1;
      if (handoffAttempts === 2) {
        return { status: 409, body: { error: 'operation_conflict' } };
      }
      return null;
    },
  });
  const { home, apNoop } = createSharedHome(t, disp.dispatcherUrl);
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(join(home, 'operator-private.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  writeFileSync(join(home, 'client.json'), JSON.stringify({
    dispatcher_url: disp.dispatcherUrl,
    broker_id: 'test-broker',
    compartment: 'comp-1',
    policy_revision: 'rev-1',
    repository: 'owner/repo',
    project: 'owner/repo',
  }));

  const t3ThreadId = '7679db80-42a6-45eb-b4ff-9fad7645b1c1';

  const codexClient = await spawnClient(t, { home, apNoop, harness: 'codex' });
  codexClient.send(1, 'session/new', { threadId: t3ThreadId });
  const { result: { sessionId: codexSid } } = await codexClient.next();
  codexClient.send(2, 'session/prompt', { sessionId: codexSid, prompt: [{ type: 'text', text: 'Make 17 commits' }] });
  while ((await codexClient.next()).id !== 2) {}

  const claudeClient = await spawnClient(t, { home, apNoop, harness: 'claude' });
  claudeClient.send(1, 'session/new', { threadId: t3ThreadId });
  const { result: { sessionId: claudeSid } } = await claudeClient.next();
  claudeClient.send(2, 'session/prompt', { sessionId: claudeSid, prompt: [{ type: 'text', text: 'Continue with the 17 unpushed commits' }] });
  while (true) {
    const msg = await claudeClient.next();
    if (msg.id === 2) {
      assert.equal(msg.result.stopReason, 'end_turn');
      break;
    }
  }

  const createPosts = disp.requests.filter(r => r.method === 'POST' && r.path === '/v1/sessions');
  assert.equal(createPosts.length, 1, 'switching agents on the same T3 thread must not create a second blank session');
  const handoffPosts = disp.requests.filter(r => r.method === 'POST' && r.path === `/v1/sessions/${SOURCE_SESSION_ID}/handoff`);
  assert.equal(handoffPosts.length, 1, 'switching agents on the same T3 thread must hand off the existing session');
  assert.equal(handoffPosts[0].body.target_harness, 'claude');
  assert.equal(typeof handoffPosts[0].body.launch, 'string', 'hosted handoff must include signed operator launch JWS');
  const launchClaims = JSON.parse(Buffer.from(handoffPosts[0].body.launch.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(launchClaims.handoff, true);
  assert.equal(launchClaims.session_id, SOURCE_SESSION_ID);
  assert.equal(launchClaims.harness, 'claude');
  assert.equal(launchClaims.resume_from, 'a0'.repeat(16));

  const piClient = await spawnClient(t, { home, apNoop, harness: 'pi' });
  piClient.send(1, 'session/new', { threadId: t3ThreadId });
  const { result: { sessionId: piSid } } = await piClient.next();
  piClient.send(2, 'session/prompt', { sessionId: piSid, prompt: [{ type: 'text', text: 'Switch again during conflict' }] });
  let conflictMsg;
  while (true) {
    const msg = await piClient.next();
    if (msg.id === 2) {
      conflictMsg = msg;
      break;
    }
  }
  assert.ok(conflictMsg.error, 'handoff 409 conflict must fail closed instead of silently creating a blank sandbox');
  assert.equal(
    disp.requests.filter(r => r.method === 'POST' && r.path === '/v1/sessions').length,
    1,
    'handoff 409 conflict must never fall back to POST /v1/sessions',
  );
});
