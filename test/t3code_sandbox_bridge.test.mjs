import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as sandbox from '../t3code-bridge/agentPlaneSandbox.ts';

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
  });
  return { server, url: `http://127.0.0.1:${port}` };
}

function setupApClientEnv(t, { dispatcherUrl, brokerUrl, mcpGatewayUrl }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-t3-sandbox-test-'));
  const homeDir = path.join(tmpDir, 'ap-home');
  const workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, 'client.json'),
    JSON.stringify({
      dispatcher_url: dispatcherUrl,
      broker_url: brokerUrl,
      mcp_gateway_url: mcpGatewayUrl,
    }),
  );
  fs.writeFileSync(path.join(homeDir, 'operator.token'), 'test-operator-token\n');
  fs.writeFileSync(
    path.join(workspaceDir, '.agent-plane.json'),
    JSON.stringify({ project: 'puma', repository: 'puma/puma' }),
  );

  const prev = {
    AP_CLIENT_HOME: process.env.AP_CLIENT_HOME,
    AP_DISPATCHER_URL: process.env.AP_DISPATCHER_URL,
    AP_BROKER_URL: process.env.AP_BROKER_URL,
    AP_MCP_GATEWAY_URL: process.env.AP_MCP_GATEWAY_URL,
    AP_OPERATOR_TOKEN: process.env.AP_OPERATOR_TOKEN,
    AP_BIN: process.env.AP_BIN,
  };
  process.env.AP_CLIENT_HOME = homeDir;
  process.env.AP_DISPATCHER_URL = dispatcherUrl;
  process.env.AP_BROKER_URL = brokerUrl;
  process.env.AP_MCP_GATEWAY_URL = mcpGatewayUrl;
  process.env.AP_OPERATOR_TOKEN = 'test-operator-token';
  process.env.AP_BIN = '/nonexistent/ap-noop';

  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { homeDir, workspaceDir };
}

test('background runSandboxCommand with allowWake=false never wakes suspended sandboxes and throws typed unavailable error', async t => {
  let wakeCalls = 0;
  const dispatcher = await startServer(t, (req, res) => {
    if (req.url === '/v1/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessions: [] }));
      return;
    }
    if (req.url?.startsWith('/v1/workspaces')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          workspaces: [
            {
              session_id: 'sess-suspended',
              sandbox_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              status: 'suspended',
              project: 'puma',
              repositories: ['puma/puma'],
            },
          ],
          next_after: null,
        }),
      );
      return;
    }
    if (req.url?.includes('/sandbox/wake')) {
      wakeCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sandbox_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const broker = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: 'mcp-tok', expires_at: new Date(Date.now() + 600_000).toISOString() }));
  });

  const mcp = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { exit_code: 0, stdout: '', stderr: '' } } }));
  });

  const { workspaceDir } = setupApClientEnv(t, {
    dispatcherUrl: dispatcher.url,
    brokerUrl: broker.url,
    mcpGatewayUrl: mcp.url,
  });

  let caught = null;
  try {
    await sandbox.runSandboxCommand(workspaceDir, 'git', ['status'], undefined, { allowWake: false });
  } catch (err) {
    caught = err;
  }

  assert.equal(wakeCalls, 0, 'background git command must not wake suspended sandboxes');
  assert.ok(caught, 'expected an error when no running sandbox exists');
  assert.equal(typeof sandbox.isAgentPlaneSandboxUnavailableError, 'function');
  assert.equal(sandbox.isAgentPlaneSandboxUnavailableError(caught), true);
  assert.equal(
    sandbox.isAgentPlaneSandboxUnavailableError({
      _tag: 'RunFinalizationRefreshError',
      cause: { _tag: 'GitCommandError', cause: caught },
    }),
    true,
  );
});

test('callSandboxMcpTool invalidates stale session cache on HTTP 409 / Runtime sandbox tool call returned HTTP 409 and retries once when allowWake=true', async t => {
  const staleSandboxId = '11111111111111111111111111111111';
  const freshSandboxId = '22222222222222222222222222222222';
  let sessionsCalls = 0;
  let mcpCalls = 0;
  const seenSandboxes = [];

  const dispatcher = await startServer(t, (req, res) => {
    if (req.url === '/v1/sessions') {
      sessionsCalls += 1;
      const sandboxId = sessionsCalls === 1 ? staleSandboxId : freshSandboxId;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sessions: [
            {
              session_id: 'sess-live',
              sandbox_id: sandboxId,
              status: 'running',
              project: 'puma',
              repository: 'puma/puma',
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ workspaces: [], next_after: null }));
  });

  const broker = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: 'mcp-tok', expires_at: new Date(Date.now() + 600_000).toISOString() }));
  });

  const mcp = await startServer(t, (req, res) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
    });
    req.on('end', () => {
      mcpCalls += 1;
      const parsed = JSON.parse(raw);
      const sb = parsed.params?.arguments?.sandbox_id;
      seenSandboxes.push(sb);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (sb === staleSandboxId) {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Runtime sandbox tool call returned HTTP 409' }],
            },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          result: {
            structuredContent: { exit_code: 0, stdout: 'origin\n', stderr: '' },
          },
        }),
      );
    });
  });

  const { workspaceDir } = setupApClientEnv(t, {
    dispatcherUrl: dispatcher.url,
    brokerUrl: broker.url,
    mcpGatewayUrl: mcp.url,
  });

  const result = await sandbox.runSandboxCommand(workspaceDir, 'git', [
    'for-each-ref',
    '--format=%(upstream:remotename)',
    'refs/heads/main',
  ]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'origin\n');
  assert.equal(mcpCalls, 2);
  assert.deepEqual(seenSandboxes, [staleSandboxId, freshSandboxId]);
  assert.equal(sessionsCalls, 2);
});

test('runSandboxCommand with allowWake=false classifies HTTP 409 as AgentPlaneSandboxUnavailableError and evicts stale cache', async t => {
  const staleSandboxId = '33333333333333333333333333333333';
  let sessionsCalls = 0;

  const dispatcher = await startServer(t, (req, res) => {
    if (req.url === '/v1/sessions') {
      sessionsCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sessions:
            sessionsCalls === 1
              ? [
                  {
                    session_id: 'sess-conflict',
                    sandbox_id: staleSandboxId,
                    status: 'running',
                    project: 'puma',
                    repository: 'puma/puma',
                  },
                ]
              : [],
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ workspaces: [], next_after: null }));
  });

  const broker = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: 'mcp-tok', expires_at: new Date(Date.now() + 600_000).toISOString() }));
  });

  const mcp = await startServer(t, (_req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Runtime sandbox tool call returned HTTP 409' }));
  });

  const { workspaceDir } = setupApClientEnv(t, {
    dispatcherUrl: dispatcher.url,
    brokerUrl: broker.url,
    mcpGatewayUrl: mcp.url,
  });

  let caught = null;
  try {
    await sandbox.runSandboxCommand(
      workspaceDir,
      'git',
      ['for-each-ref', '--format=%(upstream:remotename)', 'refs/heads/main'],
      undefined,
      { allowWake: false },
    );
  } catch (err) {
    caught = err;
  }

  assert.ok(caught);
  assert.equal(typeof sandbox.isAgentPlaneSandboxUnavailableError, 'function');
  assert.equal(sandbox.isAgentPlaneSandboxUnavailableError(caught), true);

  const next = await sandbox.resolveAgentPlaneSession(workspaceDir, { allowWake: false });
  assert.equal(next, null, 'stale session must be evicted after HTTP 409');
  assert.equal(sessionsCalls, 2);
});

test('isMissingForgeCredentialError recognizes missing GitHub credentials in T3 PR and source-control errors', () => {
  assert.equal(typeof sandbox.isMissingForgeCredentialError, 'function');
  assert.equal(
    sandbox.isMissingForgeCredentialError({
      _tag: 'PullRequestUnavailableError',
      reason: 'cli-missing',
      requirement: 'No GitHub credential on the server. Set GH_TOKEN, or install the GitHub CLI and run `gh auth login`.',
    }),
    true,
  );
  assert.equal(
    sandbox.isMissingForgeCredentialError({
      _tag: 'GitManagerError',
      cause: {
        _tag: 'SourceControlProviderError',
        reason: 'missing-tool',
        detail: 'No GitHub credential on the server.',
      },
    }),
    true,
  );
  assert.equal(
    sandbox.isMissingForgeCredentialError(new Error('network timeout contacting api.github.com')),
    false,
  );
});

test('concurrent wake for project A never poisons project B session cache', async (t) => {
  const sessionA = '11111111111111111111111111111111';
  const sandboxA = '22222222222222222222222222222222';
  let releaseWake;
  const wakeGate = new Promise((resolve) => { releaseWake = resolve; });

  const { url: baseUrl } = await startServer(t, (req, res) => {
    if (req.url === '/v1/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessions: [] }));
      return;
    }
    if (req.url === '/v1/workspaces') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        workspaces: [
          { session_id: sessionA, sandbox_id: sandboxA, status: 'suspended', project: 'org/proj-a', repositories: ['org/proj-a'] },
        ],
        next_after: null,
      }));
      return;
    }
    if (req.method === 'POST' && req.url === `/v1/sessions/${sessionA}/sandbox/wake`) {
      wakeGate.then(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sandbox_id: sandboxA, status: 'running' }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  const { workspaceDir } = setupApClientEnv(t, { dispatcherUrl: baseUrl, brokerUrl: baseUrl, mcpGatewayUrl: baseUrl });
  const baseDir = path.dirname(workspaceDir);
  const cwdA = path.join(baseDir, 'proj-a');
  const cwdB = path.join(baseDir, 'proj-b');
  fs.mkdirSync(cwdA, { recursive: true });
  fs.mkdirSync(cwdB, { recursive: true });
  fs.writeFileSync(path.join(cwdA, '.agent-plane.json'), JSON.stringify({ project: 'org/proj-a', repository: 'org/proj-a' }));
  fs.writeFileSync(path.join(cwdB, '.agent-plane.json'), JSON.stringify({ project: 'org/proj-b', repository: 'org/proj-b' }));

  const pA = sandbox.resolveAgentPlaneSession(cwdA, { allowWake: true });
  await new Promise((r) => setTimeout(r, 30));
  const pB = sandbox.resolveAgentPlaneSession(cwdB, { allowWake: true });
  releaseWake();
  const [resA, resB] = await Promise.all([pA, pB]);

  assert.equal(resA?.sessionId, sessionA);
  assert.equal(resB, null, 'project B must NOT inherit project A waking session');
});

test('negative cache throttles repeated Dispatcher lookups for projects without a running sandbox', async (t) => {
  let sessionsHits = 0;
  const { url: baseUrl } = await startServer(t, (req, res) => {
    if (req.url === '/v1/sessions') {
      sessionsHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessions: [] }));
      return;
    }
    if (req.url === '/v1/workspaces') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ workspaces: [], next_after: null }));
      return;
    }
    res.writeHead(404).end();
  });

  const { workspaceDir } = setupApClientEnv(t, { dispatcherUrl: baseUrl, brokerUrl: baseUrl, mcpGatewayUrl: baseUrl });
  const cwdIdle = path.join(path.dirname(workspaceDir), 'idle-proj');
  fs.mkdirSync(cwdIdle, { recursive: true });
  fs.writeFileSync(path.join(cwdIdle, '.agent-plane.json'), JSON.stringify({ project: 'org/idle-proj', repository: 'org/idle-proj' }));

  for (let i = 0; i < 5; i += 1) {
    const res = await sandbox.resolveAgentPlaneSession(cwdIdle, { allowWake: false });
    assert.equal(res, null);
  }
  assert.equal(sessionsHits, 1, 'repeated misses within TTL must be served from negative cache');
});

test('syncAgentPlaneCatalogProjects syncs catalog stubs, returns titles, skips gh/, and prunes stale stubs', async t => {
  let fail = false;
  let catalog = [
    {
      name: 'speedshop/agent-plane',
      title: 'Agent Plane',
      default_template: 'agent-plane',
      repositories: ['speedshop/agent-plane'],
    },
    {
      name: 'scratch',
      repositories: [],
    },
  ];
  const dispatcher = await startServer(t, (req, res) => {
    if (req.url === '/v1/projects') {
      if (fail) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad_gateway' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: catalog }));
      return;
    }
    res.writeHead(404).end();
  });
  const broker = await startServer(t, (_req, res) => { res.writeHead(404).end(); });
  const gateway = await startServer(t, (_req, res) => { res.writeHead(404).end(); });
  setupApClientEnv(t, { dispatcherUrl: dispatcher.url, brokerUrl: broker.url, mcpGatewayUrl: gateway.url });

  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-t3-catalog-sync-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(baseDir, 'projects', 'stale-org', 'stale-repo'), { recursive: true });
  fs.writeFileSync(
    path.join(baseDir, 'projects', 'stale-org', 'stale-repo', '.agent-plane.json'),
    JSON.stringify({ project: 'stale-org/stale-repo' }),
  );
  fs.mkdirSync(path.join(baseDir, 'projects', 'user-kept'), { recursive: true });
  fs.writeFileSync(path.join(baseDir, 'projects', 'user-kept', 'keep.txt'), 'do not delete\n');

  const synced = await sandbox.syncAgentPlaneCatalogProjects(baseDir);
  assert.equal(synced.length, 2);
  assert.deepEqual(synced[0], {
    name: 'speedshop/agent-plane',
    title: 'Agent Plane',
    workspaceRoot: path.resolve(baseDir, 'projects', 'speedshop', 'agent-plane'),
    repository: 'speedshop/agent-plane',
    template: 'agent-plane',
  });
  assert.deepEqual(synced[1], {
    name: 'scratch',
    title: 'scratch',
    workspaceRoot: path.resolve(baseDir, 'projects', 'scratch'),
  });
  assert.equal(fs.existsSync(path.join(baseDir, 'gh')), false);
  assert.equal(fs.existsSync(path.join(baseDir, 'projects', 'stale-org')), false);
  assert.equal(fs.existsSync(path.join(baseDir, 'projects', 'user-kept', 'keep.txt')), true);

  fail = true;
  await assert.rejects(() => sandbox.syncAgentPlaneCatalogProjects(baseDir), /HTTP 502/);
  assert.equal(fs.existsSync(path.join(baseDir, 'projects', 'scratch', '.agent-plane.json')), true);
});
