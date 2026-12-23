import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getUsage } from '../lib/dispatcher.mjs';
import { validateImageDataUri, validateInlineHtml } from '../lib/html_sanitize.mjs';

const execFileAsync = promisify(execFile);

const local = name => fileURLToPath(new URL('../' + name, import.meta.url));
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_DATA_URI = `data:image/png;base64,${PNG_BASE64}`;

const CATALOG = {
  pi: {
    default_model: 'pi-sonnet',
    models: [
      { id: 'pi-sonnet', name: 'Pi Sonnet', thinking_levels: ['low', 'medium', 'high'], default_thinking_level: 'medium' },
      { id: 'pi-haiku', name: 'Pi Haiku', thinking_levels: ['low'], default_thinking_level: 'low' },
    ],
  },
  claude: {
    default_model: 'claude-sonnet-4-5',
    models: [
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', thinking_levels: ['low', 'medium', 'high'], default_thinking_level: 'medium' },
      { id: 'claude-opus-4-1', name: 'Claude Opus 4.1', thinking_levels: ['medium', 'high'], default_thinking_level: 'high' },
    ],
  },
  codex: {
    default_model: 'gpt-5-codex',
    models: [
      { id: 'gpt-5-codex', name: 'GPT-5 Codex', thinking_levels: ['low', 'medium', 'high'], default_thinking_level: 'medium' },
    ],
  },
  agy: {
    default_model: 'gemini-2.5-pro',
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', thinking_levels: ['low', 'high'], default_thinking_level: 'high' },
    ],
  },
};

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

async function startFakeDispatcher(t, { transport = 'unix', expectedToken = 'secret-op-token', streamMode = 'sse', skills } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ap-disp-'));
  const requests = [];
  const activeStreams = new Map();
  const sessionHarnesses = new Map();
  const clientToolCompletions = new Map();
  let sessionCounter = 0;
  let invocationCounter = 0;
  let attachmentCounter = 0;

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    const auth = req.headers.authorization;
    if (expectedToken && auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const body = req.method === 'POST' ? await readBody(req) : undefined;
    requests.push({ method: req.method, path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), body });

    if (req.method === 'GET' && parsed.pathname === '/v1/models') {
      const harness = parsed.searchParams.get('harness');
      const entry = CATALOG[harness];
      if (!entry) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Unknown harness ${harness}` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(skills ? { ...entry, skills } : entry));
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/v1/models/validate') {
      const { harness, model, thinking_level: thinkingLevel } = body;
      const entry = CATALOG[harness];
      const found = entry?.models.find(m => m.id === model);
      if (!found) {
        res.writeHead(422, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ valid: false, error: `Model '${model}' is not allowed for harness '${harness}'` }));
        return;
      }
      if (thinkingLevel && !found.thinking_levels.includes(thinkingLevel)) {
        res.writeHead(422, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ valid: false, error: `Thinking level '${thinkingLevel}' is invalid for '${model}'` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ valid: true, harness, model, thinking_level: thinkingLevel }));
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/v1/sessions') {
      sessionCounter += 1;
      const sessionId = sessionCounter.toString(16).padStart(32, '0');
      sessionHarnesses.set(sessionId, body.harness);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        session_id: sessionId,
        harness: body.harness,
        model_id: body.model_id,
        thinking_level: body.thinking_level,
      }));
      return;
    }

    if (req.method === 'DELETE' && /^\/v1\/sessions\/[0-9a-f]{32}$/.test(parsed.pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }

    if (req.method === 'POST' && /^\/v1\/sessions\/[0-9a-f]{32}\/attachments$/.test(parsed.pathname)) {
      attachmentCounter += 1;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ attachment_id: `att_${attachmentCounter}` }));
      return;
    }

    if (req.method === 'GET' && /^\/v1\/sessions\/[0-9a-f]{32}\/usage$/.test(parsed.pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 120, output_tokens: 45, cost_usd: 0.0021 }));
      return;
    }

    const invokeMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/invocations$/.exec(parsed.pathname);
    if (req.method === 'POST' && invokeMatch) {
      invocationCounter += 1;
      const invocationId = `inv_${invocationCounter}`;
      const sessionHarness = sessionHarnesses.get(invokeMatch[1]);
      const attachmentIds = (body.attachments ?? []).map(a => (typeof a === 'string' ? a : a.attachment_id ?? a.sha256));
      activeStreams.set(invocationId, { prompt: body.prompt, harness: sessionHarness, model: body.model, attachments: attachmentIds, res: null });
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: invocationId }));
      return;
    }

    if (req.method === 'POST' && /^\/v1\/sessions\/[0-9a-f]{32}\/client_tools\/([^/]+)$/.test(parsed.pathname)) {
      const callId = decodeURIComponent(parsed.pathname.split('/').pop());
      const resolveWaiter = clientToolCompletions.get(callId);
      if (resolveWaiter) {
        clientToolCompletions.delete(callId);
        resolveWaiter();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const cancelMatch = /^\/v1\/sessions\/[0-9a-f]{32}\/invocations\/([^/]+)\/cancel$/.exec(parsed.pathname);
    if (req.method === 'POST' && cancelMatch) {
      const invId = decodeURIComponent(cancelMatch[1]);
      const state = activeStreams.get(invId);
      if (state?.res && !state.res.writableEnded) {
        const event = { type: 'invocation_end', status: 'cancelled', stop_reason: 'cancelled' };
        if (streamMode === 'sse') {
          state.res.write(`event: invocation_end\ndata: ${JSON.stringify(event)}\n\n`);
        } else {
          state.res.write(JSON.stringify(event) + '\n');
        }
        state.res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }

    if (req.method === 'GET' && /^\/v1\/sessions\/[0-9a-f]{32}\/events$/.test(parsed.pathname)) {
      const invId = parsed.searchParams.get('invocation_id');
      const state = activeStreams.get(invId);
      if (!state) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown invocation' }));
        return;
      }
      state.res = res;

      const writeEvent = event => {
        if (streamMode === 'sse') {
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        } else {
          res.write(JSON.stringify(event) + '\n');
        }
      };

      res.writeHead(200, {
        'Content-Type': streamMode === 'sse' ? 'text/event-stream' : 'application/x-ndjson',
        'Cache-Control': 'no-cache',
      });

      if (state.prompt === 'wait-for-cancel') {
        writeEvent({ type: 'tool_call', tool_call_id: 'tc_wait', tool_name: 'bash', input: { command: 'sleep 30' } });
        return;
      }

      if (state.prompt === 'html-bad-external') {
        writeEvent({
          type: 'tool_call',
          tool_call_id: 'tc_html_bad',
          tool_name: 'html_preview',
          input: { html: '<img src="https://evil.example/pixel.png">' },
        });
        writeEvent({ type: 'tool_result', tool_call_id: 'tc_html_bad', output: 'should be ignored' });
        writeEvent({ type: 'invocation_end', stop_reason: 'end_turn' });
        res.end();
        return;
      }

      if (state.prompt === 'html-bad-local') {
        writeEvent({
          type: 'tool_call',
          tool_call_id: 'tc_html_local',
          tool_name: 'html_render',
          input: { html: '<img src="/etc/passwd">' },
        });
        writeEvent({ type: 'invocation_end', stop_reason: 'end_turn' });
        res.end();
        return;
      }

      if (state.prompt === 'plan-steps') {
        writeEvent({
          type: 'tool_call',
          tool_call_id: 'tc_plan_1',
          tool_name: 'update_steps',
          input: {
            steps: [
              { title: 'Check config', status: 'done' },
              { title: 'Run tests', status: 'in_progress' },
              { title: 'Deploy', status: 'pending' },
            ],
          },
        });
        writeEvent({ type: 'tool_result', tool_call_id: 'tc_plan_1', output: 'OK' });
        writeEvent({ type: 'text_delta', delta: 'Updated plan.' });
        writeEvent({ type: 'invocation_end', stop_reason: 'end_turn' });
        res.end();
        return;
      }

      if (state.prompt === 'html-good-inline') {
        writeEvent({
          type: 'tool_call',
          tool_call_id: 'tc_html_ok',
          tool_name: 'html_preview',
          input: { html: `<div><h1>Hello</h1><img src="${PNG_DATA_URI}"></div>` },
        });
        writeEvent({ type: 'tool_result', tool_call_id: 'tc_html_ok', output: 'rendered' });
        writeEvent({ type: 'invocation_end', stop_reason: 'end_turn' });
        res.end();
        return;
      }

      if (state.prompt === 'agy-html-render') {
        const htmlRenderPayload = {
          htmlRender: {
            attachmentId: '66f102dc-9394-4282-8f56-1458476b1ca3-att-html',
            title: 'GTD Mind Sweep Triggers',
            height: 440,
            heights: [[320, 415], [728, 367]],
          },
          message: 'Shown to the reader above your reply.',
        };
        writeEvent({
          type: 'tool_call',
          call_id: 'agy-step-14',
          tool: 'html_render',
          args: {
            title: 'GTD Mind Sweep Triggers',
            height: 440,
            html: '<!DOCTYPE html><div>truncated by harness…',
          },
        });
        writeEvent({
          type: 'tool_result',
          call_id: 'agy-step-14',
          tool: 'html_render',
          is_error: false,
          output: JSON.stringify(htmlRenderPayload),
        });
        writeEvent({ type: 'text_delta', text: 'Done.' });
        writeEvent({ type: 'invocation_end', stop_reason: 'end_turn' });
        res.end();
        return;
      }

      if (state.prompt === 'agy-html-render-truncated-output') {
        const callId = 'client-call-1';
        const completed = new Promise(resolve => clientToolCompletions.set(callId, resolve));
        writeEvent({
          type: 'client_tool_request',
          call_id: callId,
          method: 'tools/call',
          tool: 'html_render',
          arguments: {
            title: 'Long Render',
            height: 440,
            html: '<div><h1>Full HTML</h1></div>',
          },
        });
        writeEvent({
          type: 'tool_call',
          call_id: 'agy-step-15',
          tool: 'html_render',
          args: {
            title: 'Long Render',
            height: 440,
            html: '<div><h1>Full…',
          },
        });
        completed.then(() => {
          writeEvent({
            type: 'tool_result',
            call_id: 'agy-step-15',
            tool: 'html_render',
            is_error: false,
            output: '{"htmlRender":{"attachmentId":"66f102dc-trunc…',
          });
          writeEvent({ type: 'text_delta', text: 'Done.' });
          writeEvent({ type: 'invocation_end', stop_reason: 'end_turn' });
          res.end();
        });
        return;
      }

      writeEvent({ type: 'session_info_update', title: `${state.harness}: ${state.prompt.slice(0, 20)}` });
      writeEvent({ type: 'thinking_delta', delta: 'planning...' });
      writeEvent({ type: 'thinking_delta', payload: { text: 'verifying...' } });
      writeEvent({ type: 'tool_call', tool_call_id: 'tc_1', tool_name: 'read', input: { path: 'README.md' } });
      writeEvent({ type: 'tool_result', tool_call_id: 'tc_1', output: 'file contents' });
      writeEvent({ type: 'diff', tool_call_id: 'tc_diff', path: 'src/app.js', old_text: 'old()', new_text: 'new()' });
      writeEvent({ type: 'text_delta', delta: `[${state.harness}:${state.model}] ` });
      writeEvent({
        type: 'text_delta',
        delta: state.attachments.length ? `${state.prompt} (attachments=${state.attachments.join(',')})` : state.prompt,
      });
      writeEvent({ type: 'invocation_end', stop_reason: 'end_turn' });
      res.end();
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  let dispatcherUrl;
  if (transport === 'unix') {
    const socketPath = join(dir, 'dispatcher.sock');
    await new Promise(resolve => server.listen(socketPath, resolve));
    dispatcherUrl = `unix://${socketPath}`;
  } else {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    dispatcherUrl = `http://127.0.0.1:${port}`;
  }

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  return { dispatcherUrl, requests, token: expectedToken };
}

async function spawnClient(t, { harness = 'pi', dispatcherUrl, token = 'secret-op-token', staticModels, env } = {}) {
  const home = mkdtempSync(join(tmpdir(), `ap-t3-${harness}-`));
  const clientJson = { repository: 'owner/repo' };
  if (dispatcherUrl) clientJson.dispatcher_url = dispatcherUrl;
  if (staticModels) clientJson.models = staticModels;
  writeFileSync(join(home, 'client.json'), JSON.stringify(clientJson));
  if (token) writeFileSync(join(home, 'operator.token'), token + '\n');

  const proc = spawn(
    process.execPath,
    [local('bin/ap-t3.mjs'), '--ap', process.execPath, '--home', home, '--harness', harness],
    { stdio: ['pipe', 'pipe', 'pipe'], cwd: home, env: env ? { ...process.env, ...env } : process.env },
  );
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
  const advertisedCommands = [];
  const next = async () => {
    while (true) {
      const msg = JSON.parse((await output.next()).value);
      if (msg?.method === 'session/update' && msg?.params?.update?.sessionUpdate === 'available_commands_update') {
        advertisedCommands.push(msg.params.update.availableCommands);
        continue;
      }
      return msg;
    }
  };

  send(0, 'initialize', { protocolVersion: 1, clientInfo: { name: 't3-code', version: '0.1.13' } });
  const init = await next();
  return { send, next, init, home, advertisedCommands };
}

test('--provider and --provider-all emit all 4 harnesses with live discovery and offline fallback', { timeout: 10000 }, async t => {
  const disp = await startFakeDispatcher(t, { transport: 'unix' });
  const home = mkdtempSync(join(tmpdir(), 'ap-t3-prov-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'client.json'), JSON.stringify({
    repository: 'owner/repo',
    dispatcher_url: disp.dispatcherUrl,
    models: { pi: 'static-pi', claude: 'static-claude', codex: 'static-codex', agy: 'static-agy' },
  }));
  writeFileSync(join(home, 'operator.token'), disp.token);

  const { stdout: allRaw } = await execFileAsync(process.execPath, [
    local('bin/ap-t3.mjs'), '--ap', process.execPath, '--home', home, '--provider-all',
  ], { encoding: 'utf8' });
  const allOut = JSON.parse(allRaw);
  assert.deepEqual(Object.keys(allOut.providerInstances).sort(), ['ap_agy', 'ap_claude', 'ap_codex', 'ap_pi']);
  assert.equal(allOut.providerInstances.ap_claude.displayName, 'Agent Plane Claude');
  assert.ok(allOut.providerInstances.ap_claude.config.commandArgs.includes('claude'));
  assert.equal(allOut.providerInstances.ap_claude.models.currentModelId, 'claude-sonnet-4-5');
  assert.deepEqual(allOut.providerInstances.ap_claude.models.availableModels.map(m => m.modelId), ['claude-sonnet-4-5', 'claude-opus-4-1']);
  assert.equal(allOut.providerInstances.ap_codex.models.currentModelId, 'gpt-5-codex');
  assert.equal(allOut.providerInstances.ap_agy.models.currentModelId, 'gemini-2.5-pro');

  const { stdout: singleRaw } = await execFileAsync(process.execPath, [
    local('bin/ap-t3.mjs'), '--ap', process.execPath, '--home', home, '--harness', 'codex', '--provider',
  ], { encoding: 'utf8' });
  const singleOut = JSON.parse(singleRaw);
  assert.deepEqual(Object.keys(singleOut.providerInstances), ['ap_codex']);

  writeFileSync(join(home, 'client.json'), JSON.stringify({
    repository: 'owner/repo',
    dispatcher_url: 'unix:///tmp/nonexistent-ap-dispatcher-socket.sock',
    models: { claude: 'fallback-claude-model' },
  }));
  const { stdout: offlineRaw } = await execFileAsync(process.execPath, [
    local('bin/ap-t3.mjs'), '--ap', process.execPath, '--home', home, '--harness', 'claude', '--provider',
  ], { encoding: 'utf8' });
  const offlineOut = JSON.parse(offlineRaw);
  assert.equal(offlineOut.providerInstances.ap_claude.models.currentModelId, 'fallback-claude-model');

  await assert.rejects(
    execFileAsync(process.execPath, [
      local('bin/ap-t3.mjs'), '--ap', process.execPath, '--home', home, '--harness', 'unknown', '--provider',
    ]),
    err => err.code === 2,
  );
});

test('all 4 harnesses (pi, claude, codex, agy) stream normalized SSE events over unix and http transports', { timeout: 15000 }, async t => {
  const unixDisp = await startFakeDispatcher(t, { transport: 'unix', streamMode: 'sse' });
  const httpDisp = await startFakeDispatcher(t, { transport: 'http', streamMode: 'ndjson' });

  const cases = [
    { harness: 'pi', disp: unixDisp, expectedModel: 'pi-sonnet', title: 'Agent Plane (Pi)' },
    { harness: 'claude', disp: unixDisp, expectedModel: 'claude-sonnet-4-5', title: 'Agent Plane (Claude)' },
    { harness: 'codex', disp: httpDisp, expectedModel: 'gpt-5-codex', title: 'Agent Plane (Codex)' },
    { harness: 'agy', disp: httpDisp, expectedModel: 'gemini-2.5-pro', title: 'Agent Plane (agy)' },
  ];

  for (const { harness, disp, expectedModel, title } of cases) {
    await t.test(`harness=${harness}`, async sub => {
      const { send, next, init } = await spawnClient(sub, { harness, dispatcherUrl: disp.dispatcherUrl });
      assert.equal(init.result.agentInfo.title, title);
      assert.equal(init.result.agentCapabilities.promptCapabilities.image, true);

      send(1, 'session/new', {});
      const created = await next();
      const sessionId = created.result.sessionId;
      assert.match(sessionId, /^[0-9a-f]{32}$/);
      assert.equal(created.result.models.currentModelId, expectedModel);
      const thinkingOpt = created.result.configOptions.find(o => o.id === 'thinking_level');
      assert.ok(thinkingOpt, 'thinking_level configOption advertised');

      send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello world' }] });
      const updates = [];
      let reply;
      while (true) {
        const msg = await next();
        if (msg.id === 2) {
          reply = msg;
          break;
        }
        updates.push(msg.params.update);
      }

      assert.equal(reply.result.stopReason, 'end_turn');
      assert.ok(updates.some(u => u.sessionUpdate === 'session_info_update' && u.title.startsWith(`${harness}:`)));
      assert.ok(updates.some(u => u.sessionUpdate === 'agent_thought_chunk' && u.content.text === 'planning...'));
      assert.ok(updates.some(u => u.sessionUpdate === 'agent_thought_chunk' && u.content.text === 'verifying...'));
      assert.ok(updates.some(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'tc_1' && u.title === 'read'));
      assert.ok(updates.some(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_1' && u.status === 'completed'));
      const diffUpdate = updates.find(u => u.sessionUpdate === 'tool_call_update' && u.content?.[0]?.type === 'diff');
      assert.ok(diffUpdate, 'diff update emitted');
      assert.equal(diffUpdate.content[0].path, 'src/app.js');
      assert.equal(diffUpdate.content[0].oldText, 'old()');
      assert.equal(diffUpdate.content[0].newText, 'new()');
      const fullText = updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join('');
      assert.equal(fullText, `[${harness}:${expectedModel}] hello world`);

      const usage = await getUsage({ dispatcherUrl: disp.dispatcherUrl, token: disp.token }, sessionId);
      assert.equal(usage.input_tokens, 120);

      send(3, 'session/delete', { sessionId });
      assert.deepEqual((await next()).result, {});
    });
  }
});

test('up-front validation rejects invalid (harness, model, thinking_level) before creating or mutating a session', { timeout: 10000 }, async t => {
  const disp = await startFakeDispatcher(t, { transport: 'unix' });
  const { send, next } = await spawnClient(t, { harness: 'claude', dispatcherUrl: disp.dispatcherUrl });

  send(1, 'session/new', { modelId: 'gpt-5-codex' });
  const badModel = await next();
  assert.equal(badModel.error.code, -32602);
  assert.match(badModel.error.message, /not allowed/);
  assert.equal(disp.requests.filter(r => r.method === 'POST' && r.path === '/v1/sessions').length, 0);

  send(2, 'session/new', { modelId: 'claude-opus-4-1', thinkingLevel: 'low' });
  const badThinking = await next();
  assert.equal(badThinking.error.code, -32602);
  assert.match(badThinking.error.message, /Thinking level 'low' is invalid/);
  assert.equal(disp.requests.filter(r => r.method === 'POST' && r.path === '/v1/sessions').length, 0);

  send(3, 'session/new', { modelId: 'claude-sonnet-4-5', thinkingLevel: 'medium' });
  const ok = await next();
  const sessionId = ok.result.sessionId;
  assert.match(sessionId, /^[0-9a-f]{32}$/);

  send(4, 'session/set_model', { sessionId, modelId: 'claude-opus-4-1' });
  assert.deepEqual((await next()).result, {});

  send(5, 'session/set_config_option', { sessionId, configId: 'thinking_level', value: 'low' });
  const badSwitch = await next();
  assert.equal(badSwitch.error.code, -32602);

  send(6, 'session/set_config_option', { sessionId, configId: 'thinking_level', value: 'high' });
  const okSwitch = await next();
  assert.equal(okSwitch.result.configOptions.find(o => o.id === 'thinking_level').currentValue, 'high');
});

test('mid-flight cancel calls Dispatcher cancel endpoint and settles as cancelled', { timeout: 10000 }, async t => {
  const disp = await startFakeDispatcher(t, { transport: 'unix' });
  const { send, next } = await spawnClient(t, { harness: 'claude', dispatcherUrl: disp.dispatcherUrl });

  send(1, 'session/new', {});
  const { result: { sessionId } } = await next();

  send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'wait-for-cancel' }] });
  let waitToolUpdate;
  while (true) {
    const msg = await next();
    if (msg.params?.update?.sessionUpdate === 'tool_call' && msg.params.update.toolCallId === 'tc_wait') {
      waitToolUpdate = msg;
      break;
    }
  }
  assert.equal(waitToolUpdate.params.update.sessionUpdate, 'tool_call');
  assert.equal(waitToolUpdate.params.update.toolCallId, 'tc_wait');

  send(undefined, 'session/cancel', { sessionId });
  const remaining = [];
  let promptReply;
  while (true) {
    const msg = await next();
    if (msg.id === 2) {
      promptReply = msg;
      break;
    }
    remaining.push(msg.params.update);
  }
  assert.equal(promptReply.result.stopReason, 'cancelled');
  assert.ok(remaining.some(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_wait' && u.status === 'failed'));
  assert.ok(disp.requests.some(r => r.method === 'POST' && r.path.endsWith('/cancel')));
});

test('image attachments forward base64 data:image/* URIs and reject external URLs / local paths', { timeout: 10000 }, async t => {
  const disp = await startFakeDispatcher(t, { transport: 'http' });
  const { send, next } = await spawnClient(t, { harness: 'agy', dispatcherUrl: disp.dispatcherUrl });

  send(1, 'session/new', {});
  const { result: { sessionId } } = await next();

  for (const badUri of [
    'https://evil.example/img.png',
    'http://evil.example/img.jpg',
    'file:///etc/passwd',
    '/etc/passwd',
    'data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=',
  ]) {
    send(2, 'session/prompt', {
      sessionId,
      prompt: [
        { type: 'text', text: 'inspect this' },
        { type: 'image', uri: badUri },
      ],
    });
    const res = await next();
    assert.equal(res.error.code, -32602, `expected -32602 for ${badUri}`);
  }
  assert.equal(disp.requests.filter(r => r.path.endsWith('/attachments')).length, 0);

  send(3, 'session/prompt', {
    sessionId,
    prompt: [
      { type: 'text', text: 'describe screenshot' },
      { type: 'image', uri: PNG_DATA_URI, filename: 'shot.png' },
    ],
  });
  const updates = [];
  let reply;
  while (true) {
    const msg = await next();
    if (msg.id === 3) {
      reply = msg;
      break;
    }
    updates.push(msg.params.update);
  }
  assert.equal(reply.result.stopReason, 'end_turn');
  const fullText = updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join('');
  assert.match(fullText, /attachments=att_1/);
  const attReq = disp.requests.find(r => r.path.endsWith('/attachments'));
  assert.equal(attReq.body.data_uri, PNG_DATA_URI);
  assert.equal(attReq.body.media_type, undefined);
});

test('html_preview and html_render enforce inline-only HTML and reject external/local image URLs', { timeout: 10000 }, async t => {
  assert.equal(validateInlineHtml(`<p>ok</p><img src="${PNG_DATA_URI}">`).ok, true);
  assert.equal(validateInlineHtml(
    `<!doctype html><div class="kpi" data-ratio="4/4">4/4</div><p>Requests / s and data = "4/4" and url(foo/bar)</p><script>const data = "4/4"; const src = "Requests / s";</script>`
  ).ok, true);
  assert.equal(validateImageDataUri(PNG_DATA_URI).mediaType, 'image/png');

  for (const badPayload of [
    { path: '/etc/passwd' },
    { file: '/tmp/preview.html', html: '<p>hi</p>' },
    '<img src="https://evil.example/leak.png">',
    '<img src="http://evil.example/leak.png">',
    '<img src="//evil.example/leak.png">',
    '<img src="file:///etc/passwd">',
    '<img src="/etc/passwd">',
    '<img src="./local.png">',
    '<img src="&#104;ttps://evil.example/entity.png">',
    '<img srcset="https://evil.example/a.png 1x">',
    '<object data="/etc/passwd"></object>',
    '<div style="background: url(https://evil.example/bg.png)"></div>',
    '<style>@import "https://evil.example/x.css";</style>',
    '<link rel="stylesheet" href="https://evil.example/a.css">',
    '<script src="https://evil.example/a.js"></script>',
    '<a href="file:///etc/passwd">leak</a>',
    '<a href="javascript:alert(1)">xss</a>',
  ]) {
    assert.throws(() => validateInlineHtml(badPayload), /forbidden|Disallowed|inline/i);
  }

  const disp = await startFakeDispatcher(t, { transport: 'unix' });
  const { send, next } = await spawnClient(t, { harness: 'codex', dispatcherUrl: disp.dispatcherUrl });
  send(1, 'session/new', {});
  const { result: { sessionId } } = await next();

  send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'html-bad-external' }] });
  const badExtUpdates = [];
  while (true) {
    const msg = await next();
    if (msg.id === 2) break;
    badExtUpdates.push(msg.params.update);
  }
  const failedExt = badExtUpdates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_html_bad');
  assert.equal(failedExt.status, 'failed');
  assert.match(failedExt.content[0].content.text, /External URLs are forbidden/);

  send(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'html-bad-local' }] });
  const badLocalUpdates = [];
  while (true) {
    const msg = await next();
    if (msg.id === 3) break;
    badLocalUpdates.push(msg.params.update);
  }
  const failedLocal = badLocalUpdates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_html_local');
  assert.equal(failedLocal.status, 'failed');
  assert.match(failedLocal.content[0].content.text, /Local file paths are forbidden/);

  send(4, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'html-good-inline' }] });
  const goodUpdates = [];
  while (true) {
    const msg = await next();
    if (msg.id === 4) break;
    goodUpdates.push(msg.params.update);
  }
  const okHtml = goodUpdates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_html_ok');
  assert.equal(okHtml.status, 'completed');
});

test('tool_call_update emits rawOutput so T3 extracts htmlRender even when agy truncates args or output', { timeout: 10000 }, async t => {
  const disp = await startFakeDispatcher(t, { transport: 'unix' });
  const mcpServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      let result = {};
      if (body.method === 'initialize') {
        result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 't3-code', version: '0.1.0' } };
      } else if (body.method === 'tools/call') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              htmlRender: {
                attachmentId: '66f102dc-untruncated-from-mcp',
                title: 'Long Render',
                height: 440,
                heights: [[320, 415], [728, 367]],
              },
              message: 'Shown to the reader above your reply.',
            }),
          }],
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }));
    });
  });
  await new Promise(resolve => mcpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mcpServer.close());
  const mcpPort = mcpServer.address().port;

  const { send, next } = await spawnClient(t, { harness: 'agy', dispatcherUrl: disp.dispatcherUrl });
  send(1, 'session/new', {
    mcpServers: [{
      type: 'http',
      name: 't3-code',
      url: `http://127.0.0.1:${mcpPort}/mcp`,
      headers: [{ name: 'Authorization', value: 'Bearer test-token' }],
    }],
  });
  const { result: { sessionId } } = await next();

  send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'agy-html-render' }] });
  const updates = [];
  while (true) {
    const msg = await next();
    if (msg.id === 2) break;
    updates.push(msg.params.update);
  }
  const renderUpdate = updates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'agy-step-14');
  assert.ok(renderUpdate, 'expected tool_call_update for agy-step-14');
  assert.equal(renderUpdate.status, 'completed');
  assert.deepEqual(renderUpdate.rawOutput?.htmlRender, {
    attachmentId: '66f102dc-9394-4282-8f56-1458476b1ca3-att-html',
    title: 'GTD Mind Sweep Triggers',
    height: 440,
    heights: [[320, 415], [728, 367]],
  });

  send(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'agy-html-render-truncated-output' }] });
  const truncUpdates = [];
  while (true) {
    const msg = await next();
    if (msg.id === 3) break;
    truncUpdates.push(msg.params.update);
  }
  const truncRenderUpdate = truncUpdates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'agy-step-15');
  assert.ok(truncRenderUpdate, 'expected tool_call_update for agy-step-15');
  assert.equal(truncRenderUpdate.status, 'completed');
  const rawContentText = truncRenderUpdate.rawOutput?.content?.[0]?.text;
  const parsedRaw = typeof rawContentText === 'string' ? JSON.parse(rawContentText) : truncRenderUpdate.rawOutput;
  assert.deepEqual(parsedRaw?.htmlRender, {
    attachmentId: '66f102dc-untruncated-from-mcp',
    title: 'Long Render',
    height: 440,
    heights: [[320, 415], [728, 367]],
  });
});

test('prompt sanitization strips T3 host-tool instructions uniformly on non-Pi harnesses', { timeout: 10000 }, async t => {
  const disp = await startFakeDispatcher(t, { transport: 'unix' });
  const { send, next } = await spawnClient(t, { harness: 'claude', dispatcherUrl: disp.dispatcherUrl });
  send(1, 'session/new', {});
  const { result: { sessionId } } = await next();

  const mode = '## T3 Code interaction mode: Plan\n\nMake no edits. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.';
  const wrapped = '<t3_code_instructions>\n' + mode + '\n\n## T3 Code browser\n\nhost tools\n\n## T3 Code orchestration\n\nACP fallback: if the T3 tools are absent\n</t3_code_instructions>\n\n<user_request>\nRefactor module\n</user_request>';
  send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: wrapped }] });
  const updates = [];
  while (true) {
    const msg = await next();
    if (msg.id === 2) break;
    updates.push(msg.params.update);
  }
  const text = updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join('');
  assert.equal(text, `[claude:claude-sonnet-4-5] ${mode}\n\nRefactor module`);
});

test('P3-BUG-002 & P3-BUG-007: session/new advertises /preview command and update_steps emits ACP plan update', { timeout: 10000 }, async t => {
  const disp = await startFakeDispatcher(t, { transport: 'unix' });
  const { send, next, advertisedCommands } = await spawnClient(t, { harness: 'agy', dispatcherUrl: disp.dispatcherUrl });
  send(1, 'session/new', {});
  const { result: { sessionId } } = await next();

  send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'plan-steps' }] });
  const updates = [];
  while (true) {
    const msg = await next();
    if (msg.id === 2) break;
    updates.push(msg.params.update);
  }

  assert.ok(advertisedCommands.length >= 1, 'expected available_commands_update after session/new');
  assert.ok(
    advertisedCommands[0].some(c => c.name === 'preview'),
    `expected preview command in ${JSON.stringify(advertisedCommands[0])}`,
  );

  const planUpdate = updates.find(u => u.sessionUpdate === 'plan');
  assert.ok(planUpdate, `expected ACP plan update in ${JSON.stringify(updates)}`);
  assert.deepEqual(planUpdate.entries, [
    { content: 'Check config', status: 'completed', priority: 'medium' },
    { content: 'Run tests', status: 'in_progress', priority: 'medium' },
    { content: 'Deploy', status: 'pending', priority: 'medium' },
  ]);
});

test('P6-BUG-006: unreachable dispatcher surfaces connectivity error instead of opaque Model is required', { timeout: 10000 }, async t => {
  const dead = http.createServer();
  await new Promise(resolve => dead.listen(0, '127.0.0.1', resolve));
  const { port } = dead.address();
  await new Promise(resolve => dead.close(resolve));

  const deadUrl = `http://127.0.0.1:${port}`;
  const { send, next } = await spawnClient(t, { harness: 'agy', dispatcherUrl: deadUrl });
  send(1, 'session/new', {});
  const resp = await next();
  assert.ok(resp.error, `expected error response, got ${JSON.stringify(resp)}`);
  assert.match(resp.error.message, /Cannot reach Agent Plane dispatcher/);
  assert.match(resp.error.message, new RegExp(`127\\.0\\.0\\.1:${port}`));
  assert.doesNotMatch(resp.error.message, /Model is required/);
});

test('R9-004: empty live model catalog during broker rollout falls back to cached catalog and never throws Model is required', { timeout: 10000 }, async t => {
  let emptyModels = false;
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && parsed.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (emptyModels) {
        res.end(JSON.stringify({ models: [] }));
      } else {
        res.end(JSON.stringify({
          models: [{ id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', thinking_levels: ['low', 'high'], default_thinking_level: 'low' }],
          default: { model: 'claude-haiku-5-5', thinking_level: 'low' },
        }));
      }
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/v1/models/validate') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ valid: true, model: 'claude-haiku-5-5', thinking_level: 'low' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const { send, next } = await spawnClient(t, { harness: 'pi', dispatcherUrl: baseUrl });
  send(1, 'session/new', {});
  const first = await next();
  assert.ok(first.result?.sessionId, `expected initial session/new to succeed, got ${JSON.stringify(first)}`);

  emptyModels = true;
  send(2, 'session/new', {});
  let second;
  for (;;) {
    const msg = await next();
    if (msg.id === 2) {
      second = msg;
      break;
    }
  }
  assert.ok(second.result?.sessionId, `expected fallback to cached catalog when live /v1/models is empty, got ${JSON.stringify(second)}`);

  const cold = await spawnClient(t, { harness: 'pi', dispatcherUrl: baseUrl });
  cold.send(1, 'session/new', {});
  const coldResp = await cold.next();
  assert.ok(coldResp.error, `expected error when both live and cached catalogs are empty, got ${JSON.stringify(coldResp)}`);
  assert.doesNotMatch(coldResp.error.message, /Model is required/);
  assert.equal(coldResp.error.code, -32000);
});

test('SWARM4-011: non-image T3 file attachments (.py, .pdf, compressed .pdf, binary, oversized) inline safely and reject path escapes', { timeout: 10000 }, async t => {
  const disp = await startFakeDispatcher(t, { transport: 'http' });
  const t3Home = mkdtempSync(join(tmpdir(), 'ap-t3-home-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'ap-t3-outside-'));
  t.after(() => {
    rmSync(t3Home, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  const attachDir = join(t3Home, 'userdata', 'attachments');
  mkdirSync(attachDir, { recursive: true });

  const pyPath = join(attachDir, 'att-py.py');
  writeFileSync(pyPath, 'def magic_number():\n    return 424242\n');

  const pdfPath = join(attachDir, 'att-pdf.pdf');
  writeFileSync(
    pdfPath,
    '%PDF-1.4\n1 0 obj << /Length 44 >> stream\nBT /F1 12 Tf 72 720 Td (PDF_MAGIC_98765) Tj ET\nendstream endobj\n%%EOF\n',
  );

  const compressedPdfPath = join(attachDir, 'att-zpdf.pdf');
  const streamBytes = deflateSync(Buffer.from('BT /F1 12 Tf 72 720 Td [(FLATE_) -20 (PDF_555)] TJ ET', 'utf8'));
  writeFileSync(
    compressedPdfPath,
    Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj << /Filter /FlateDecode /Length ${streamBytes.length} >>\nstream\n`),
      streamBytes,
      Buffer.from('\nendstream\nendobj\n%%EOF\n'),
    ]),
  );

  const binPath = join(attachDir, 'att-bin.bin');
  const binBytes = Buffer.from([0x4d, 0x5a, 0x00, 0x01, 0x02, 0xde, 0xad, 0xbe, 0xef]);
  writeFileSync(binPath, binBytes);

  const hugePath = join(attachDir, 'att-huge.bin');
  writeFileSync(hugePath, Buffer.alloc(210 * 1024, 0x00));

  const secretPath = join(outsideDir, 'secret.txt');
  writeFileSync(secretPath, 'TOP_SECRET_LEAK_TOKEN');
  const symlinkPath = join(attachDir, 'escape.txt');
  symlinkSync(secretPath, symlinkPath);

  const { send, next } = await spawnClient(t, {
    harness: 'claude',
    dispatcherUrl: disp.dispatcherUrl,
    env: { T3CODE_HOME: t3Home },
  });

  send(1, 'session/new', {});
  const { result: { sessionId } } = await next();

  const promptText = [
    '[File: qa_sample.py; ref=file_1] [File: qa_sample.pdf; ref=file_2] [File: compressed.pdf; ref=file_3] [File: tiny.bin; ref=file_4] [File: huge.bin; ref=file_5] Read these files.',
    '',
    '<t3_context version="1">',
    '<context kind="file" id="file_1">',
    'name: qa_sample.py',
    'mimeType: text/x-python-script',
    'sizeBytes: 38',
    'attachmentId: att-py',
    '</context>',
    '<context kind="file" id="file_2">',
    'name: qa_sample.pdf',
    'mimeType: application/pdf',
    'sizeBytes: 120',
    'attachmentId: att-pdf',
    '</context>',
    '<context kind="file" id="file_3">',
    'name: compressed.pdf',
    'mimeType: application/pdf',
    'sizeBytes: 200',
    'attachmentId: att-zpdf',
    '</context>',
    '<context kind="file" id="file_4">',
    'name: tiny.bin',
    'mimeType: application/octet-stream',
    'sizeBytes: 9',
    'attachmentId: att-bin',
    '</context>',
    '<context kind="file" id="file_5">',
    'name: huge.bin',
    'mimeType: application/octet-stream',
    'sizeBytes: 215040',
    'attachmentId: att-huge',
    '</context>',
    '</t3_context>',
    '',
    `[Attached file "qa_sample.py" is saved at: ${pyPath}]`,
    '',
    `[Attached file "qa_sample.pdf" is saved at: ${pdfPath}]`,
    '',
    `[Attached file "compressed.pdf" is saved at: ${compressedPdfPath}]`,
    '',
    `[Attached file "tiny.bin" is saved at: ${binPath}]`,
    '',
    `[Attached file "huge.bin" is saved at: ${hugePath}]`,
    '',
    `[Attached file "escape.txt" is saved at: ${symlinkPath}]`,
    '',
    `[Attached file "secret.txt" is saved at: ${secretPath}]`,
  ].join('\n');

  send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: promptText }] });
  while (true) {
    const msg = await next();
    if (msg.id === 2) {
      assert.equal(msg.result.stopReason, 'end_turn');
      break;
    }
  }

  const invReq = disp.requests.find(r => r.method === 'POST' && r.path.endsWith('/invocations'));
  assert.ok(invReq, 'expected POST /invocations');
  const sentPrompt = invReq.body.prompt;

  assert.doesNotMatch(sentPrompt, new RegExp(pyPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(sentPrompt, new RegExp(pdfPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(sentPrompt, new RegExp(compressedPdfPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(sentPrompt, new RegExp(binPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(sentPrompt, new RegExp(hugePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  assert.match(sentPrompt, /def magic_number\(\):\n    return 424242/);
  assert.match(sentPrompt, /PDF_MAGIC_98765/);
  assert.match(sentPrompt, /FLATE_PDF_555/);
  assert.match(sentPrompt, new RegExp(binBytes.toString('base64').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(sentPrompt, /name="huge\.bin"[^>]*status="too_large"/);
  assert.doesNotMatch(sentPrompt, /TOP_SECRET_LEAK_TOKEN/);
});

test('SWARM4-014: advertises catalog skills from Dispatcher /v1/models as $-prefixed ACP available_commands_update', { timeout: 10000 }, async t => {
  const disp = await startFakeDispatcher(t, {
    transport: 'http',
    skills: [
      { name: 'grill-me', description: 'A relentless interview to sharpen a plan or design.' },
      { name: 'pr', description: 'Use when writing a PR body.' },
    ],
  });
  const { send, next, advertisedCommands } = await spawnClient(t, {
    harness: 'pi',
    dispatcherUrl: disp.dispatcherUrl,
  });

  send(1, 'session/new', {});
  const { result: { sessionId } } = await next();

  send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] });
  while (true) {
    const msg = await next();
    if (msg.id === 2) break;
  }

  assert.ok(advertisedCommands.length >= 1, 'expected available_commands_update after session/new');
  const names = advertisedCommands[0].map(c => c.name);
  assert.ok(names.includes('preview'), `expected preview in ${JSON.stringify(names)}`);
  assert.ok(names.includes('$grill-me'), `expected $grill-me in ${JSON.stringify(names)}`);
  assert.ok(names.includes('$pr'), `expected $pr in ${JSON.stringify(names)}`);
  const grillCmd = advertisedCommands[0].find(c => c.name === '$grill-me');
  assert.equal(grillCmd.description, 'A relentless interview to sharpen a plan or design.');
});

test('SWARM5-006: advertises embeddedContext and delivers ACP resource and resource_link non-image attachments safely', { timeout: 10000 }, async t => {
  const disp = await startFakeDispatcher(t, { transport: 'http' });
  const t3Home = mkdtempSync(join(tmpdir(), 'ap-t3-swarm5-006-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'ap-t3-swarm5-006-outside-'));
  t.after(() => {
    rmSync(t3Home, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  const attachmentsDir = join(t3Home, 'userdata', 'attachments');
  mkdirSync(attachmentsDir, { recursive: true });

  const pdfPath = join(attachmentsDir, 'qa_note.pdf');
  const pdfContent = '%PDF-1.4\n1 0 obj\n<< /Length 36 >>\nstream\nBT (EMBEDDED_PDF_TOKEN_777) Tj ET\nendstream\nendobj\n%%EOF\n';
  writeFileSync(pdfPath, pdfContent, 'latin1');

  const outsideSecret = join(outsideDir, 'secret.txt');
  writeFileSync(outsideSecret, 'OUTSIDE_SECRET_DO_NOT_LEAK\n');

  const { send, next, init } = await spawnClient(t, {
    harness: 'claude',
    dispatcherUrl: disp.dispatcherUrl,
    env: { T3CODE_HOME: t3Home },
  });

  assert.equal(init.result?.agentCapabilities?.promptCapabilities?.image, true);
  assert.equal(init.result?.agentCapabilities?.promptCapabilities?.embeddedContext, true);

  send(1, 'session/new', {});
  const { result: { sessionId } } = await next();

  send(2, 'session/prompt', {
    sessionId,
    prompt: [
      { type: 'text', text: '[QA] What is the SECRET_TOKEN value inside the attached text file?' },
      {
        type: 'resource',
        resource: {
          uri: `file://${join(attachmentsDir, 'qa_attachment_note.txt')}`,
          mimeType: 'text/plain',
          text: 'SECRET_TOKEN=NON_IMG_TOKEN_519\n',
        },
      },
      {
        type: 'resource_link',
        uri: `file://${pdfPath}`,
        name: 'qa_note.pdf',
        mimeType: 'application/pdf',
        size: Buffer.byteLength(pdfContent, 'latin1'),
      },
      {
        type: 'resource_link',
        uri: `file://${outsideSecret}`,
        name: 'secret.txt',
        mimeType: 'text/plain',
      },
    ],
  });
  while (true) {
    const msg = await next();
    if (msg.id === 2) {
      assert.equal(msg.result.stopReason, 'end_turn');
      break;
    }
  }

  const invReq = disp.requests.find(r => r.method === 'POST' && r.path.endsWith('/invocations'));
  assert.ok(invReq, 'expected POST /invocations');
  const sentPrompt = invReq.body.prompt;
  assert.match(sentPrompt, /SECRET_TOKEN=NON_IMG_TOKEN_519/);
  assert.match(sentPrompt, /name="qa_attachment_note\.txt"/);
  assert.match(sentPrompt, /EMBEDDED_PDF_TOKEN_777/);
  assert.doesNotMatch(sentPrompt, /OUTSIDE_SECRET_DO_NOT_LEAK/);
});
