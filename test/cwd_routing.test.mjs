import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const local = name => fileURLToPath(new URL('../' + name, import.meta.url));

function decodeJwsClaims(token) {
  const parts = token.split('.');
  assert.equal(parts.length, 3, 'expected compact JWS');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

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

function resolveCatalogResponse({ project, repository, template }) {
  if (project === 'acme' || repository === 'acme/portal') {
    return {
      project: 'acme',
      compartment: 'client-acme',
      template: template ?? 'acme-default',
      policy_revision: 'rev-acme',
      default: { model: 'acme-pro', thinking_level: 'medium' },
      models: [
        { id: 'acme-pro', name: 'Acme Pro', thinking_levels: ['low', 'medium', 'high'], default_thinking_level: 'medium' },
        { id: 'acme-fast', name: 'Acme Fast', thinking_levels: ['low', 'medium'], default_thinking_level: 'low' },
      ],
    };
  }
  if (project === 'notes-app') {
    return {
      project: 'notes-app',
      compartment: 'personal',
      template: template ?? 'notes-tpl',
      policy_revision: 'rev-notes',
      default: { model: 'notes-model', thinking_level: 'high' },
      models: [
        { id: 'notes-model', name: 'Notes Model', thinking_levels: ['medium', 'high'], default_thinking_level: 'high' },
      ],
    };
  }
  if (repository === 'example-org/widget') {
    return {
      project: 'example-org/widget',
      compartment: 'oss',
      template: template ?? 'oss-default',
      policy_revision: 'rev-oss',
      default: { model: 'oss-model', thinking_level: 'low' },
      models: [
        { id: 'oss-model', name: 'OSS Model', thinking_levels: ['low', 'medium'], default_thinking_level: 'low' },
      ],
    };
  }
  return {
    project: project ?? 'scratch',
    compartment: 'personal',
    template: template ?? 'scratch-default',
    policy_revision: 'rev-scratch',
    default: { model: 'scratch-model', thinking_level: 'medium' },
    models: [
      { id: 'scratch-model', name: 'Scratch Model', thinking_levels: ['low', 'medium'], default_thinking_level: 'medium' },
    ],
  };
}

async function startRoutingDispatcher(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ap-route-disp-'));
  const requests = [];
  let sessionCounter = 0;

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    requests.push({
      method: req.method,
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams),
      body,
    });

    if (req.method === 'GET' && parsed.pathname === '/v1/models') {
      const resolved = resolveCatalogResponse({
        project: parsed.searchParams.get('project') ?? undefined,
        repository: parsed.searchParams.get('repository') ?? undefined,
        template: parsed.searchParams.get('template') ?? undefined,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(resolved));
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/v1/models/validate') {
      const resolved = resolveCatalogResponse({
        project: body.project,
        repository: body.repository,
        template: body.template,
      });
      const found = resolved.models.find(m => m.id === body.model);
      if (!found) {
        res.writeHead(422, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ valid: false, error: `Model ${body.model} not allowed for ${resolved.project}` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        valid: true,
        project: resolved.project,
        compartment: resolved.compartment,
        template: resolved.template,
        policy_revision: resolved.policy_revision,
        model: body.model,
        thinking_level: body.thinking_level ?? found.default_thinking_level,
      }));
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/v1/sessions') {
      sessionCounter += 1;
      const requestedId = body.session_id ?? (body.launch ? decodeJwsClaims(body.launch).session_id : null);
      const sessionId = requestedId ?? sessionCounter.toString(16).padStart(32, '0');
      const harnessId = `harness_${sessionCounter}`;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ session_id: sessionId, harness_id: harnessId }));
      return;
    }

    if (req.method === 'POST' && /^\/v1\/sessions\/[0-9a-f]{32}\/invocations$/.test(parsed.pathname)) {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: `inv_${sessionCounter}` }));
      return;
    }

    if (req.method === 'GET' && /^\/v1\/sessions\/[0-9a-f]{32}\/events$/.test(parsed.pathname)) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('id: 1\nevent: invocation_complete\ndata: {}\n\n');
      return;
    }

    if (req.method === 'POST' && /^\/v1\/sessions\/[0-9a-f]{32}\/suspend$/.test(parsed.pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'suspended' }));
      return;
    }

    if (req.method === 'DELETE' && /^\/v1\/sessions\/[0-9a-f]{32}$/.test(parsed.pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const socketPath = join(dir, 'dispatcher.sock');
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  return { dispatcherUrl: `unix://${socketPath}`, requests };
}

async function spawnBridge(t, { dispatcherUrl, signed = false }) {
  const home = mkdtempSync(join(tmpdir(), 'ap-t3-route-'));
  const clientJson = {
    project: 'scratch',
    repository: 'scratch',
    template: 'scratch-default',
    dispatcher_url: dispatcherUrl,
  };
  if (signed) {
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(join(home, 'operator-private.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
    clientJson.broker_id = 'broker-test';
    clientJson.compartment = 'personal';
    clientJson.policy_revision = 'rev-scratch';
  }
  writeFileSync(join(home, 'client.json'), JSON.stringify(clientJson));
  writeFileSync(join(home, 'operator.token'), 'test-token\n');

  const proc = spawn(
    process.execPath,
    [local('bin/ap-t3.mjs'), '--ap', local('fixtures/ap.mjs'), '--home', home, '--harness', 'codex'],
    { stdio: ['pipe', 'pipe', 'pipe'], cwd: home },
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
  const next = async () => {
    while (true) {
      const msg = JSON.parse((await output.next()).value);
      if (msg?.method === 'session/update' && msg?.params?.update?.sessionUpdate === 'available_commands_update') {
        continue;
      }
      return msg;
    }
  };

  send(0, 'initialize', { protocolVersion: 1, clientInfo: { name: 't3-code', version: '0.1.13' } });
  await next();
  return { send, next };
}

test('cwd routing resolves .agent-plane.json (full and zero-repo), /gh/owner/repo, and client.json fallback', { timeout: 15000 }, async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'ap-t3-cwds-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const acmeDir = join(workspace, 'acme-project');
  mkdirSync(acmeDir, { recursive: true });
  writeFileSync(join(acmeDir, '.agent-plane.json'), JSON.stringify({
    project: 'acme',
    repository: 'acme/portal',
    template: 'acme-custom',
  }));

  const zeroRepoDir = join(workspace, 'notes-project');
  mkdirSync(zeroRepoDir, { recursive: true });
  writeFileSync(join(zeroRepoDir, '.agent-plane.json'), JSON.stringify({
    project: 'notes-app',
    template: 'notes-tpl',
  }));

  const ghDir = join(workspace, 'gh', 'example-org', 'widget');
  mkdirSync(ghDir, { recursive: true });

  const plainDir = join(workspace, 'plain-dir');
  mkdirSync(plainDir, { recursive: true });

  const invalidJsonDir = join(workspace, 'bad-json');
  mkdirSync(invalidJsonDir, { recursive: true });
  writeFileSync(join(invalidJsonDir, '.agent-plane.json'), '{not-valid-json');

  const oversizedDir = join(workspace, 'oversized');
  mkdirSync(oversizedDir, { recursive: true });
  writeFileSync(join(oversizedDir, '.agent-plane.json'), JSON.stringify({ project: 'acme', pad: 'x'.repeat(20_000) }));

  for (const signed of [false, true]) {
    await t.test(signed ? 'signed operator JWS' : 'unsigned HTTP payload', async sub => {
      const disp = await startRoutingDispatcher(sub);
      const { send, next } = await spawnBridge(sub, { dispatcherUrl: disp.dispatcherUrl, signed });
      disp.requests.length = 0;

      // 1. .agent-plane.json with { project, repository, template }
      send(1, 'session/new', { cwd: acmeDir });
      const acmeRes = await next();
      assert.equal(acmeRes.result.models.currentModelId, 'acme-pro');
      const acmeSessionId = acmeRes.result.sessionId;

      const acmeModelsReq = disp.requests.find(r => r.method === 'GET' && r.path === '/v1/models');
      assert.deepEqual(acmeModelsReq.query, {
        harness: 'codex',
        project: 'acme',
        repository: 'acme/portal',
        template: 'acme-custom',
      });
      const acmeValidateReq = disp.requests.find(r => r.method === 'POST' && r.path === '/v1/models/validate');
      assert.equal(acmeValidateReq.body.project, 'acme');
      assert.equal(acmeValidateReq.body.repository, 'acme/portal');
      assert.equal(acmeValidateReq.body.template, 'acme-custom');
      // Deferred launch: POST /v1/sessions is not sent until the first prompt
      assert.equal(disp.requests.find(r => r.method === 'POST' && r.path === '/v1/sessions'), undefined);

      // session/set_config_option, session/resume, session/prompt, and session/delete use the session's target
      disp.requests.length = 0;
      send(2, 'session/set_config_option', { sessionId: acmeSessionId, configId: 'model', value: 'acme-fast' });
      const switched = await next();
      assert.equal(switched.result.configOptions.find(o => o.id === 'model').currentValue, 'acme-fast');
      assert.equal(disp.requests.find(r => r.path === '/v1/models').query.project, 'acme');
      assert.equal(disp.requests.find(r => r.path === '/v1/models/validate').body.project, 'acme');

      disp.requests.length = 0;
      send(3, 'session/resume', { sessionId: acmeSessionId });
      const resumed = await next();
      assert.equal(resumed.result.models.currentModelId, 'acme-fast');
      assert.equal(disp.requests.find(r => r.path === '/v1/models').query.project, 'acme');

      // First prompt triggers POST /v1/sessions with the switched model ('acme-fast')
      disp.requests.length = 0;
      send(31, 'session/prompt', { sessionId: acmeSessionId, prompt: [{ type: 'text', text: 'hi' }] });
      let acmePromptRes;
      while ((acmePromptRes = await next()).id !== 31) {}
      assert.equal(acmePromptRes.result.stopReason, 'end_turn');
      const acmeCreateReq = disp.requests.find(r => r.method === 'POST' && r.path === '/v1/sessions');
      if (signed) {
        const claims = decodeJwsClaims(acmeCreateReq.body.launch);
        assert.equal(claims.project, 'acme');
        assert.equal(claims.repository, 'acme/portal');
        assert.equal(claims.template, 'acme-custom');
        assert.equal(claims.compartment, 'client-acme');
        assert.equal(claims.policy_revision, 'rev-acme');
        assert.equal(claims.model_id, 'acme-fast');
      } else {
        assert.equal(acmeCreateReq.body.project, 'acme');
        assert.equal(acmeCreateReq.body.repository, 'acme/portal');
        assert.equal(acmeCreateReq.body.template, 'acme-custom');
        assert.equal(acmeCreateReq.body.model_id, 'acme-fast');
      }

      disp.requests.length = 0;
      send(4, 'session/delete', { sessionId: acmeSessionId });
      assert.deepEqual((await next()).result, {});
      if (signed) {
        const suspendReq = disp.requests.find(r => r.path === `/v1/sessions/${acmeSessionId}/suspend`);
        const claims = decodeJwsClaims(suspendReq.body.launch);
        assert.equal(claims.project, 'acme');
        assert.equal(claims.repository, 'acme/portal');
        assert.equal(claims.compartment, 'client-acme');
        assert.equal(claims.policy_revision, 'rev-acme');
      } else {
        assert.ok(disp.requests.some(r => r.method === 'DELETE' && r.path === `/v1/sessions/${acmeSessionId}`));
      }

      // 2. .agent-plane.json with zero-repo { project, template }
      disp.requests.length = 0;
      send(5, 'session/new', { cwd: zeroRepoDir });
      const notesRes = await next();
      assert.equal(notesRes.result.models.currentModelId, 'notes-model');
      const notesSessionId = notesRes.result.sessionId;

      const notesModelsReq = disp.requests.find(r => r.method === 'GET' && r.path === '/v1/models');
      assert.deepEqual(notesModelsReq.query, {
        harness: 'codex',
        project: 'notes-app',
        template: 'notes-tpl',
      });
      const notesValidateReq = disp.requests.find(r => r.method === 'POST' && r.path === '/v1/models/validate');
      assert.equal(notesValidateReq.body.project, 'notes-app');
      assert.equal(notesValidateReq.body.repository, undefined);
      assert.equal(notesValidateReq.body.template, 'notes-tpl');
      send(51, 'session/prompt', { sessionId: notesSessionId, prompt: [{ type: 'text', text: 'hi' }] });
      while ((await next()).id !== 51) {}
      const notesCreateReq = disp.requests.find(r => r.method === 'POST' && r.path === '/v1/sessions');
      if (signed) {
        const claims = decodeJwsClaims(notesCreateReq.body.launch);
        assert.equal(claims.project, 'notes-app');
        assert.equal(claims.repository, 'notes-app');
        assert.equal(claims.template, 'notes-tpl');
      } else {
        assert.equal(notesCreateReq.body.project, 'notes-app');
        assert.equal(notesCreateReq.body.repository, undefined);
        assert.equal(notesCreateReq.body.template, 'notes-tpl');
      }

      disp.requests.length = 0;
      send(6, 'session/delete', { sessionId: notesSessionId });
      assert.deepEqual((await next()).result, {});
      if (signed) {
        const suspendReq = disp.requests.find(r => r.path === `/v1/sessions/${notesSessionId}/suspend`);
        const claims = decodeJwsClaims(suspendReq.body.launch);
        assert.equal(claims.project, 'notes-app');
        assert.equal(claims.repository, 'notes-app');
      }

      // 3. cwd matching /.../gh/owner/repo
      disp.requests.length = 0;
      send(7, 'session/new', { cwd: ghDir });
      const ghRes = await next();
      assert.equal(ghRes.result.models.currentModelId, 'oss-model');

      const ghModelsReq = disp.requests.find(r => r.method === 'GET' && r.path === '/v1/models');
      assert.deepEqual(ghModelsReq.query, {
        harness: 'codex',
        repository: 'example-org/widget',
      });
      const ghValidateReq = disp.requests.find(r => r.method === 'POST' && r.path === '/v1/models/validate');
      assert.equal(ghValidateReq.body.repository, 'example-org/widget');
      assert.equal(ghValidateReq.body.project, undefined);
      assert.equal(ghValidateReq.body.template, undefined);
      send(71, 'session/prompt', { sessionId: ghRes.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
      while ((await next()).id !== 71) {}
      const ghCreateReq = disp.requests.find(r => r.method === 'POST' && r.path === '/v1/sessions');
      if (signed) {
        const claims = decodeJwsClaims(ghCreateReq.body.launch);
        assert.equal(claims.project, 'example-org/widget');
        assert.equal(claims.repository, 'example-org/widget');
        assert.equal(claims.compartment, 'oss');
        assert.equal(claims.template, undefined);
      } else {
        assert.equal(ghCreateReq.body.repository, 'example-org/widget');
        assert.equal(ghCreateReq.body.project, 'example-org/widget');
        assert.equal(ghCreateReq.body.template, undefined);
      }

      // 4. Fallback to client.json when cwd has neither (or invalid/oversized .agent-plane.json or bad /gh/ segments)
      for (const [reqId, cwd] of [
        [8, plainDir],
        [9, invalidJsonDir],
        [10, oversizedDir],
        [11, '/tmp/gh/../widget'],
        [12, undefined],
      ]) {
        disp.requests.length = 0;
        send(reqId, 'session/new', cwd === undefined ? {} : { cwd });
        const fallbackRes = await next();
        assert.equal(fallbackRes.result.models.currentModelId, 'scratch-model');
        const modelsReq = disp.requests.find(r => r.method === 'GET' && r.path === '/v1/models');
        assert.deepEqual(modelsReq.query, {
          harness: 'codex',
          project: 'scratch',
          repository: 'scratch',
          template: 'scratch-default',
        });
      }
    });
  }
});
