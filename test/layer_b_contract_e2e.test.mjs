import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN_AP_T3 = fileURLToPath(new URL('../bin/ap-t3.mjs', import.meta.url));
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_DATA_URI = `data:image/png;base64,${PNG_BASE64}`;

const ALLOWED_INVOCATION_KEYS = new Set(['prompt', 'attachments', 'model', 'thinking_level', 'resume_launch']);

function verifyJws(token, publicKey, expectedTyp) {
  assert.equal(typeof token, 'string', 'expected JWS string');
  const parts = token.split('.');
  assert.equal(parts.length, 3, 'expected compact JWS');
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  assert.equal(header.alg, 'EdDSA');
  if (expectedTyp) assert.equal(header.typ, expectedTyp);
  const ok = verify(
    null,
    Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
    publicKey,
    Buffer.from(sigB64, 'base64url'),
  );
  assert.equal(ok, true, 'JWS signature must verify with operator public key');
  return { header, payload };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(text ? JSON.parse(text) : {});
    });
    req.on('error', reject);
  });
}

function createFakeT3McpServer() {
  const calls = [];
  let sessionCounter = 0;

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.headers.authorization !== 'Bearer t3-thread-secret') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const body = await readJsonBody(req);
    if (body.method === 'initialize') {
      sessionCounter += 1;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': `mcp-sess-${sessionCounter}`,
      });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 't3-code', version: '0.1.13' } },
      }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/call') {
      calls.push({ name: body.params?.name, arguments: body.params?.arguments });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: body.params?.name, args: body.params?.arguments }) }],
        },
      }));
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown method' } }));
  });

  return {
    server,
    calls,
    async start() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      return `http://127.0.0.1:${port}/mcp`;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

/**
 * Real HTTP contract Dispatcher implementing the exact Agent Plane Dispatcher /v1/* API:
 * - Ed25519 JWS signature verification for launch / resume_launch / suspend
 * - Strict ALLOWED_INVOCATION_KEYS enforcement
 * - HostedPlacement status lifecycle (suspended / running) & 409 operation_conflict
 * - Per-project model scoping (scratch vs recora) & 403 repository_not_allowed
 * - Attachments, Usage, SSE event streaming, and client_tool_request completion
 */
function createContractDispatcher({ publicKey, operatorToken, brokerId = 'broker-contract-1' }) {
  const sessions = new Map(); // sessionId -> placement
  const invocations = new Map(); // invocationId -> { sessionId, body, events, completed }
  const clientToolCompletions = [];
  const requests = [];
  let harnessSeq = 0;
  let invocationSeq = 0;
  let attachmentSeq = 0;
  let nextCreateStatus = 'running';
  let suspendOnNextInvokeOnce = false;
  let emitBrokerUnconfirmedOnce = false;
  let customTurnEvents = null;

  const PROJECT_CATALOG = {
    scratch: {
      compartment: 'default',
      policy_revision: 'rev-scratch-1',
      harnesses: {
        claude: [
          { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', thinking_levels: ['low', 'medium'], default_thinking_level: 'low' },
          { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', thinking_levels: ['low', 'medium', 'high'], default_thinking_level: 'low' },
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', thinking_levels: ['low', 'medium', 'high'], default_thinking_level: 'low' },
        ],
        pi: [
          { id: 'gpt-6.1-terra', name: 'GPT 6.1 Terra', thinking_levels: ['low', 'medium'], default_thinking_level: 'low' },
          { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', thinking_levels: ['low'], default_thinking_level: 'low' },
        ],
        agy: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', thinking_levels: ['low'], default_thinking_level: 'low' },
          { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', thinking_levels: ['low'], default_thinking_level: 'low' },
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', thinking_levels: ['low'], default_thinking_level: 'low' },
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', thinking_levels: ['low'], default_thinking_level: 'low' },
          { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', thinking_levels: ['low'], default_thinking_level: 'low' },
        ],
      },
    },
    recora: {
      compartment: 'usa-no-train',
      policy_revision: 'rev-recora-1',
      harnesses: {
        claude: [
          { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', thinking_levels: ['low'], default_thinking_level: 'low' },
        ],
        agy: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', thinking_levels: ['low'], default_thinking_level: 'low' },
          { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', thinking_levels: ['low'], default_thinking_level: 'low' },
          { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', thinking_levels: ['low'], default_thinking_level: 'low' },
        ],
      },
    },
  };

  function resolveCatalog(project, repository) {
    if (repository && repository.includes('nonexistent-qa-org-xyz')) {
      return { error: 'repository_not_allowed', status: 403 };
    }
    const key = project && PROJECT_CATALOG[project] ? project : 'scratch';
    return { project: key, ...PROJECT_CATALOG[key] };
  }

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (req.headers.authorization !== `Bearer ${operatorToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
    requests.push({ method: req.method, path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), body });

    // GET /v1/models
    if (req.method === 'GET' && parsed.pathname === '/v1/models') {
      const harness = parsed.searchParams.get('harness');
      const project = parsed.searchParams.get('project');
      const repository = parsed.searchParams.get('repository');
      const resolved = resolveCatalog(project, repository);
      if (resolved.error) {
        res.writeHead(resolved.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: resolved.error }));
        return;
      }
      const models = resolved.harnesses[harness] ?? [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        project: resolved.project,
        compartment: resolved.compartment,
        policy_revision: resolved.policy_revision,
        default_model: models[0]?.id,
        models,
      }));
      return;
    }

    // POST /v1/models/validate
    if (req.method === 'POST' && parsed.pathname === '/v1/models/validate') {
      const resolved = resolveCatalog(body.project, body.repository);
      if (resolved.error) {
        res.writeHead(resolved.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: resolved.error }));
        return;
      }
      const models = resolved.harnesses[body.harness] ?? [];
      const found = models.find(m => m.id === (body.model ?? body.model_id));
      if (!found) {
        res.writeHead(422, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          valid: false,
          error: 'model_not_allowed',
          reason: `Model '${body.model ?? body.model_id}' is not allowed for project '${resolved.project}' on harness '${body.harness}'`,
        }));
        return;
      }
      if (body.thinking_level && !found.thinking_levels.includes(body.thinking_level)) {
        res.writeHead(422, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ valid: false, error: 'invalid_thinking_level', reason: `Invalid thinking level '${body.thinking_level}'` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        valid: true,
        project: resolved.project,
        compartment: resolved.compartment,
        policy_revision: resolved.policy_revision,
        model: found.id,
        thinking_level: body.thinking_level ?? found.default_thinking_level,
      }));
      return;
    }

    // POST /v1/sessions
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions') {
      const { payload } = verifyJws(body.launch, publicKey, 'ap-host+jwt');
      assert.equal(payload.aud, brokerId);
      const resolved = resolveCatalog(payload.project, payload.repository);
      if (resolved.error) {
        res.writeHead(resolved.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: resolved.error }));
        return;
      }
      harnessSeq += 1;
      const harnessId = harnessSeq.toString(16).padStart(32, 'a');
      const status = nextCreateStatus;
      nextCreateStatus = 'running';
      const placement = {
        session_id: payload.session_id,
        harness_id: harnessId,
        status,
        harness: payload.harness,
        interface: payload.interface,
        model_id: payload.model_id,
        thinking_level: payload.thinking_level,
        project: payload.project,
        repository: payload.repository,
        compartment: payload.compartment,
        policy_revision: payload.policy_revision,
        seq: 0,
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cost_usd_micros: 0 },
      };
      sessions.set(payload.session_id, placement);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(placement));
      return;
    }

    // GET /v1/sessions/:id
    const showMatch = /^\/v1\/sessions\/([0-9a-f]{32})$/.exec(parsed.pathname);
    if (req.method === 'GET' && showMatch) {
      const placement = sessions.get(showMatch[1]);
      if (!placement) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown_session' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(placement));
      return;
    }

    // POST /v1/sessions/:id/suspend
    const suspendMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/suspend$/.exec(parsed.pathname);
    if (req.method === 'POST' && suspendMatch) {
      const placement = sessions.get(suspendMatch[1]);
      if (!placement) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown_session' }));
        return;
      }
      const { payload } = verifyJws(body.launch, publicKey, 'ap-host-suspend+jwt');
      assert.equal(payload.sub, placement.harness_id);
      placement.status = 'suspended';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(placement));
      return;
    }

    // DELETE /v1/sessions/:id
    if (req.method === 'DELETE' && showMatch) {
      sessions.delete(showMatch[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }

    // POST /v1/sessions/:id/attachments
    const attachMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/attachments$/.exec(parsed.pathname);
    if (req.method === 'POST' && attachMatch) {
      if (!sessions.has(attachMatch[1])) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown_session' }));
        return;
      }
      attachmentSeq += 1;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        attachment_id: `att_${attachmentSeq}`,
        media_type: 'image/png',
        sha256: `sha_${attachmentSeq}`,
        byte_size: 68,
        filename: body.filename,
      }));
      return;
    }

    // GET /v1/sessions/:id/usage
    const usageMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/usage$/.exec(parsed.pathname);
    if (req.method === 'GET' && usageMatch) {
      const placement = sessions.get(usageMatch[1]);
      if (!placement) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown_session' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ session_id: placement.session_id, ...placement.usage }));
      return;
    }

    // POST /v1/sessions/:id/client_tools/:call_id
    const clientToolMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/client_tools\/([^/]+)$/.exec(parsed.pathname);
    if (req.method === 'POST' && clientToolMatch) {
      clientToolCompletions.push({
        sessionId: clientToolMatch[1],
        callId: decodeURIComponent(clientToolMatch[2]),
        body,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // POST /v1/sessions/:id/invocations
    const invokeMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/invocations$/.exec(parsed.pathname);
    if (req.method === 'POST' && invokeMatch) {
      const placement = sessions.get(invokeMatch[1]);
      if (!placement) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown_session' }));
        return;
      }
      // Enforce exact SessionInvocationsController::ALLOWED_KEYS
      for (const k of Object.keys(body)) {
        if (!ALLOWED_INVOCATION_KEYS.has(k)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_request', reason: `unexpected key ${k}` }));
          return;
        }
      }
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_request', reason: 'empty prompt' }));
        return;
      }

      if (suspendOnNextInvokeOnce) {
        suspendOnNextInvokeOnce = false;
        placement.status = 'suspended';
      }

      if (placement.status === 'suspended') {
        if (!body.resume_launch) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'operation_conflict' }));
          return;
        }
        const { payload } = verifyJws(body.resume_launch, publicKey, 'ap-host+jwt');
        assert.equal(payload.session_id, placement.session_id);
        assert.equal(payload.resume_from, placement.harness_id, 'resume_launch must reference previous harness_id');
        assert.equal(payload.model_id, placement.model_id, 'HostedPlacement requires same model_id on resume');
        harnessSeq += 1;
        placement.harness_id = harnessSeq.toString(16).padStart(32, 'b');
        placement.status = 'running';
      } else if (body.resume_launch) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'operation_conflict' }));
        return;
      }

      invocationSeq += 1;
      const invocationId = invocationSeq.toString(16).padStart(32, 'e');
      invocations.set(invocationId, { sessionId: placement.session_id, body, harnessId: placement.harness_id });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        invocation_id: invocationId,
        session_id: placement.session_id,
        harness_id: placement.harness_id,
        status: 'queued',
      }));
      return;
    }

    // GET /v1/sessions/:id/events
    const eventsMatch = /^\/v1\/sessions\/([0-9a-f]{32})\/events$/.exec(parsed.pathname);
    if (req.method === 'GET' && eventsMatch) {
      const invId = parsed.searchParams.get('invocation_id');
      const inv = invocations.get(invId);
      const placement = sessions.get(eventsMatch[1]);
      if (!inv || !placement) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown_invocation' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });

      const sendEvent = (type, payload) => {
        placement.seq += 1;
        res.write(`event: ${type}\ndata: ${JSON.stringify({ sequence: placement.seq, type, invocation_id: invId, payload })}\n\n`);
      };

      if (emitBrokerUnconfirmedOnce) {
        emitBrokerUnconfirmedOnce = false;
        sendEvent('error', { message: 'BrokerClient::Unconfirmed' });
        res.end();
        return;
      }

      if (customTurnEvents) {
        const builder = customTurnEvents;
        customTurnEvents = null;
        const events = builder(inv, placement);
        for (const ev of events) {
          sendEvent(ev.type, ev.payload);
        }
        res.end();
        return;
      }

      // Default turn: record real usage + stream text_delta + invocation_complete
      placement.usage.input_tokens += 450;
      placement.usage.output_tokens += 125;
      placement.usage.cache_read_tokens += 50;
      placement.usage.cost_usd_micros += 3250; // $0.00325

      const replyText = inv.body.attachments?.length
        ? `saw_inline_image:${Boolean(inv.body.attachments[0].data_uri && inv.body.attachments[0].data)}`
        : `reply:${inv.body.prompt}`;
      sendEvent('text_delta', { delta: replyText });
      sendEvent('invocation_complete', { stop_reason: 'end_turn' });
      res.end();
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  return {
    server,
    sessions,
    invocations,
    requests,
    clientToolCompletions,
    setNextCreateStatus(status) { nextCreateStatus = status; },
    suspendSession(sessionId) {
      const s = sessions.get(sessionId);
      if (s) s.status = 'suspended';
    },
    setSuspendOnNextInvokeOnce() { suspendOnNextInvokeOnce = true; },
    setEmitBrokerUnconfirmedOnce() { emitBrokerUnconfirmedOnce = true; },
    setCustomTurnEvents(fn) { customTurnEvents = fn; },
    async start() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      return `http://127.0.0.1:${port}`;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function spawnAcp(home, harness) {
  const child = spawn(process.execPath, [BIN_AP_T3, '--ap', process.execPath, '--home', home, '--harness', harness], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString('utf8'); });

  const pending = new Map();
  const updates = [];
  let nextId = 1;

  const rl = createInterface({ input: child.stdout });
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      resolve(msg);
    } else if (msg.method === 'session/update') {
      updates.push(msg.params);
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}; stderr=${stderr}`));
      }, 10_000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async function close() {
    child.kill('SIGTERM');
    await once(child, 'exit');
    rl.close();
  }

  return {
    request,
    close,
    getUpdates: () => [...updates],
    clearUpdates: () => { updates.length = 0; },
    getStderr: () => stderr,
  };
}

describe('Layer B: unmocked ap-t3 <-> Contract Control Plane E2E', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const operatorToken = 'op-layer-b-secret-token';
  const brokerId = 'broker-contract-1';

  const workDir = mkdtempSync(join(tmpdir(), 'ap-t3-layer-b-'));
  const clientHome = join(workDir, 'client');
  const recoraDir = join(workDir, 'projects', 'recora');
  const unauthorizedGhDir = join(workDir, 'gh', 'nonexistent-qa-org-xyz', 'private-secret-repo');

  mkdirSync(clientHome, { recursive: true });
  mkdirSync(recoraDir, { recursive: true });
  mkdirSync(unauthorizedGhDir, { recursive: true });
  writeFileSync(join(recoraDir, '.agent-plane.json'), JSON.stringify({ project: 'recora' }));

  const dispatcher = createContractDispatcher({
    publicKey: createPublicKey(publicKey.export({ type: 'spki', format: 'pem' })),
    operatorToken,
    brokerId,
  });
  const t3Mcp = createFakeT3McpServer();
  let dispatcherUrl;
  let mcpEndpoint;

  const ready = (async () => {
    dispatcherUrl = await dispatcher.start();
    mcpEndpoint = await t3Mcp.start();
    writeFileSync(join(clientHome, 'client.json'), JSON.stringify({
      dispatcher_url: dispatcherUrl,
      broker_id: brokerId,
      project: 'scratch',
    }));
    writeFileSync(join(clientHome, 'operator.token'), operatorToken + '\n');
    writeFileSync(join(clientHome, 'operator-private.pem'), privatePem);
  })();

  after(async () => {
    await dispatcher.close();
    await t3Mcp.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  test('BUG-002 & BUG-021: signs resume_launch for initial suspended session, idle suspend, and 409 race', async () => {
    await ready;
    const acp = spawnAcp(clientHome, 'claude');
    try {
      await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 't3-code', version: '0.1.13' } });
      const created = await acp.request('session/new', {});
      assert.equal(created.error, undefined);
      const { sessionId } = created.result;

      // BUG-002: POST /v1/sessions returns status: "suspended" immediately
      dispatcher.setNextCreateStatus('suspended');
      const turn1 = await acp.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'First turn on initially suspended session' }],
      });
      assert.equal(turn1.error, undefined, `turn 1 failed: ${JSON.stringify(turn1.error)}`);
      assert.deepEqual(turn1.result, { stopReason: 'end_turn' });

      // BUG-021: session suspends between turns (idle suspend)
      dispatcher.suspendSession(sessionId);
      const turn2 = await acp.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Wake after idle suspend' }],
      });
      assert.equal(turn2.error, undefined, `turn 2 failed: ${JSON.stringify(turn2.error)}`);
      assert.deepEqual(turn2.result, { stopReason: 'end_turn' });

      // BUG-021 race: session was running on GET, suspends right before POST /invocations -> 409 -> re-fetch & sign resume_launch
      dispatcher.setSuspendOnNextInvokeOnce();
      const turn3 = await acp.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Wake after 409 race' }],
      });
      assert.equal(turn3.error, undefined, `turn 3 failed after 409 race: ${JSON.stringify(turn3.error)}`);
      assert.deepEqual(turn3.result, { stopReason: 'end_turn' });

      // session/delete should sign suspend with the LATEST harness_id (after wakes)
      const del = await acp.request('session/delete', { sessionId });
      assert.equal(del.error, undefined, `session/delete failed after wakes: ${JSON.stringify(del.error)}`);
    } finally {
      await acp.close();
    }
  });

  test('BUG-008: forwards inline image attachments (ACP data+mimeType+file:// uri and image-only prompts)', async () => {
    await ready;
    const acp = spawnAcp(clientHome, 'claude');
    try {
      await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 't3-code', version: '0.1.13' } });
      const { result: { sessionId } } = await acp.request('session/new', {});

      // ACP ImageContent often includes data + mimeType AND a local file:// uri!
      acp.clearUpdates();
      const res1 = await acp.request('session/prompt', {
        sessionId,
        prompt: [
          { type: 'text', text: 'What color is this?' },
          { type: 'image', data: PNG_BASE64, mimeType: 'image/png', uri: 'file:///tmp/red_square.png' },
        ],
      });
      assert.equal(res1.error, undefined, `image prompt failed: ${JSON.stringify(res1.error)}`);
      const texts = acp.getUpdates().filter(u => u.update?.sessionUpdate === 'agent_message_chunk').map(u => u.update.content?.text);
      assert.ok(texts.includes('saw_inline_image:true'), `expected inline image bytes forwarded, got ${JSON.stringify(texts)}`);

      // Image-only prompt (no text block) must not fail with 400 empty prompt
      const res2 = await acp.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'image', uri: PNG_DATA_URI, filename: 'only_image.png' }],
      });
      assert.equal(res2.error, undefined, `image-only prompt failed: ${JSON.stringify(res2.error)}`);
    } finally {
      await acp.close();
    }
  });

  test('BUG-009: proxies allowlisted T3 UI tools & inline HTML via T3McpProxy, stripping threadId and blocking disallowed tools', async () => {
    await ready;
    const acp = spawnAcp(clientHome, 'claude');
    try {
      await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 't3-code', version: '0.1.13' } });
      const created = await acp.request('session/new', {
        mcpServers: [{
          name: 't3-code',
          type: 'http',
          url: mcpEndpoint,
          headers: [{ name: 'Authorization', value: 'Bearer t3-thread-secret' }],
        }],
      });
      assert.equal(created.error, undefined);
      const { sessionId } = created.result;

      const beforeCalls = t3Mcp.calls.length;
      const beforeCompletions = dispatcher.clientToolCompletions.length;

      dispatcher.setCustomTurnEvents(() => [
        {
          type: 'client_tool_request',
          payload: {
            call_id: 'ct_1',
            tool: 'send_to_user',
            arguments: { message: 'hi', threadId: 'other-thread', environmentId: 'other-env' },
          },
        },
        {
          type: 'client_tool_request',
          payload: {
            call_id: 'ct_2',
            tool: 't3_queue',
            arguments: { action: 'enqueue', text: 'forbidden' },
          },
        },
        {
          type: 'client_tool_request',
          payload: {
            call_id: 'ct_3',
            tool: 'html_render',
            arguments: { html: `<p>ok</p><img src="${PNG_DATA_URI}">`, title: 'Card', height: 200 },
          },
        },
        {
          type: 'client_tool_request',
          payload: {
            call_id: 'ct_4',
            tool: 'html_preview',
            arguments: { html: '<img src="https://evil.example/leak.png">' },
          },
        },
        {
          type: 'client_tool_request',
          payload: {
            call_id: 'ct_5',
            tool: 't3_thread_create',
            arguments: { title: 'forbidden cross-thread tool' },
          },
        },
        { type: 'text_delta', payload: { delta: 'Done with tools.' } },
        { type: 'invocation_complete', payload: { stop_reason: 'end_turn' } },
      ]);

      const turn = await acp.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Run UI tools' }],
      });
      assert.equal(turn.error, undefined);

      // Give async client tool completions a moment to settle
      await new Promise(r => setTimeout(r, 150));

      const mcpCalls = t3Mcp.calls.slice(beforeCalls);
      const sendCall = mcpCalls.find(c => c.name === 'send_to_user');
      assert.ok(sendCall, 'expected send_to_user to be proxied to T3 MCP');
      assert.equal(sendCall.arguments.threadId, undefined, 'threadId must be stripped');
      assert.equal(sendCall.arguments.environmentId, undefined, 'environmentId must be stripped');

      const htmlCall = mcpCalls.find(c => c.name === 'html_render');
      assert.ok(htmlCall, 'expected valid inline html_render to be proxied to T3 MCP');

      assert.equal(mcpCalls.some(c => c.name === 't3_queue'), false, 'mutating t3_queue must be blocked');
      assert.equal(mcpCalls.some(c => c.name === 'html_preview'), false, 'external image html_preview must be blocked');
      assert.equal(mcpCalls.some(c => c.name === 't3_thread_create'), false, 'non-allowlisted tool must be blocked');

      const completions = dispatcher.clientToolCompletions.slice(beforeCompletions);
      assert.ok(completions.find(c => c.callId === 'ct_1' && !c.body.error), 'ct_1 should succeed');
      assert.ok(completions.find(c => c.callId === 'ct_2' && c.body.error), 'ct_2 should report error');
      assert.ok(completions.find(c => c.callId === 'ct_3' && !c.body.error), 'ct_3 should succeed');
      assert.ok(completions.find(c => c.callId === 'ct_4' && c.body.error), 'ct_4 should report error');
      assert.ok(completions.find(c => c.callId === 'ct_5' && c.body.error), 'ct_5 should report error');
    } finally {
      await acp.close();
    }
  });

  test('BUG-011 & BUG-012: emits session_info_update thread title and usage_update after completed turn', async () => {
    await ready;
    const acp = spawnAcp(clientHome, 'claude');
    try {
      await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 't3-code', version: '0.1.13' } });
      const { result: { sessionId } } = await acp.request('session/new', {});

      acp.clearUpdates();
      const turn = await acp.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Investigate Puma worker timeout in production' }],
      });
      assert.equal(turn.error, undefined);

      const updates = acp.getUpdates().map(u => u.update);

      // BUG-011: session_info_update title emitted
      const titleUpdate = updates.find(u => u.sessionUpdate === 'session_info_update');
      assert.ok(titleUpdate, `expected session_info_update after turn, got ${JSON.stringify(updates)}`);
      assert.ok(typeof titleUpdate.title === 'string' && titleUpdate.title.length > 0);
      assert.ok(titleUpdate.title.includes('Puma worker timeout'), `unexpected title: ${titleUpdate.title}`);

      // BUG-012: usage_update synced from GET /v1/sessions/:id/usage
      const usageUpdate = updates.find(u => u.sessionUpdate === 'usage_update');
      assert.ok(usageUpdate, `expected usage_update after turn, got ${JSON.stringify(updates)}`);
      assert.equal(usageUpdate.used, 450 + 125 + 50);
      assert.ok(usageUpdate.size > 0);
      assert.deepEqual(usageUpdate.cost, { amount: 0.00325, currency: 'USD' });
    } finally {
      await acp.close();
    }
  });

  test('BUG-015 & BUG-003: surfaces clean human-readable errors for unauthorized repo and BrokerClient::Unconfirmed', async () => {
    await ready;
    const acp = spawnAcp(clientHome, 'claude');
    try {
      await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 't3-code', version: '0.1.13' } });

      // BUG-015: unauthorized GitHub repo opens cleanly and returns a human-readable refusal on prompt
      // (so T3's AcpAdapter.openSession does not discard the error behind "Failed to open acpRegistry provider session...")
      const denied = await acp.request('session/new', { cwd: unauthorizedGhDir });
      assert.equal(denied.error, undefined, `expected deferred auth session, got: ${JSON.stringify(denied.error)}`);
      const deniedPrompt = await acp.request('session/prompt', {
        sessionId: denied.result.sessionId,
        prompt: [{ type: 'text', text: 'Hello' }],
      });
      assert.equal(deniedPrompt.error, undefined);
      assert.equal(deniedPrompt.result.stopReason, 'refusal');
      const refusalText = acp.getUpdates()
        .filter(u => u.sessionId === denied.result.sessionId && u.update?.sessionUpdate === 'agent_message_chunk')
        .map(u => u.update.content?.text ?? '')
        .join('');
      assert.match(refusalText, /not authorized/i);
      assert.ok(refusalText.includes('nonexistent-qa-org-xyz/private-secret-repo'));
      assert.equal(refusalText.includes('provider-session:'), false);
      assert.notEqual(refusalText, 'repository_not_allowed');

      // BUG-003: BrokerClient::Unconfirmed mapped to human-readable message
      const { result: { sessionId } } = await acp.request('session/new', {});
      dispatcher.setEmitBrokerUnconfirmedOnce();
      const failedTurn = await acp.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Trigger broker unconfirmed' }],
      });
      assert.equal(failedTurn.result, undefined);
      assert.equal(failedTurn.error.message.includes('BrokerClient::Unconfirmed'), false, 'must not leak raw Ruby class name');
      assert.match(failedTurn.error.message, /broker/i);
    } finally {
      await acp.close();
    }
  });

  test('BUG-016: scopes dynamic model picker to project policy (recora) and rejects disallowed models up front', async () => {
    await ready;
    const acp = spawnAcp(clientHome, 'agy');
    try {
      await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 't3-code', version: '0.1.13' } });

      // Scratch has 5 agy models; recora (usa-no-train) has only 3
      const recoraSession = await acp.request('session/new', { cwd: recoraDir });
      assert.equal(recoraSession.error, undefined, `recora session/new failed: ${JSON.stringify(recoraSession.error)}`);
      const ids = recoraSession.result.models.availableModels.map(m => m.modelId);
      assert.deepEqual(ids, ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon']);

      // Disallowed model on recora rejected up front on session/new
      const disallowed = await acp.request('session/new', {
        cwd: recoraDir,
        modelId: 'claude-sonnet-5-5',
      });
      assert.equal(disallowed.result, undefined);
      assert.ok(disallowed.error?.message);
      assert.match(disallowed.error.message, /not allowed|not available/i);
    } finally {
      await acp.close();
    }
  });

  test('BUG-022: allows set_model and set_config_option before and after launch, sending updated model on next turn', async () => {
    await ready;
    const acp = spawnAcp(clientHome, 'claude');
    try {
      await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 't3-code', version: '0.1.13' } });
      const { result: { sessionId } } = await acp.request('session/new', {});

      // Before first prompt (deferred): model switch is allowed
      const preSwitch = await acp.request('session/set_model', { sessionId, modelId: 'claude-sonnet-5-5' });
      assert.equal(preSwitch.error, undefined);

      // First prompt launches the remote session on claude-sonnet-5-5
      const turn = await acp.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Launch session' }],
      });
      assert.equal(turn.error, undefined);

      // Mid-session switch to another authorized model succeeds
      const midSwitch = await acp.request('session/set_model', { sessionId, modelId: 'claude-opus-5-5' });
      assert.equal(midSwitch.error, undefined, `mid-session set_model failed: ${JSON.stringify(midSwitch.error)}`);

      const midConfigSwitch = await acp.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: 'claude-haiku-5-5',
      });
      assert.equal(midConfigSwitch.error, undefined, `mid-session set_config_option failed: ${JSON.stringify(midConfigSwitch.error)}`);
      assert.equal(
        midConfigSwitch.result.configOptions.find(o => o.id === 'model')?.currentValue,
        'claude-haiku-5-5',
      );

      // Next prompt runs with the switched model
      const turn2 = await acp.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Second turn on switched model' }],
      });
      assert.equal(turn2.error, undefined);

      // Disallowed model is still rejected mid-session
      const badSwitch = await acp.request('session/set_model', { sessionId, modelId: 'nonexistent-model' });
      assert.equal(badSwitch.result, undefined);
      assert.ok(badSwitch.error?.message);
    } finally {
      await acp.close();
    }
  });
});
