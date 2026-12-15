import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverModels, readOperatorToken } from '../lib/dispatcher.mjs';

const BIN_AP_T3 = fileURLToPath(new URL('../bin/ap-t3.mjs', import.meta.url));
const AP_BIN = process.env.AP_BIN || process.execPath;
const E2E_REQUIRED = process.env.AP_E2E_REQUIRED === '1';

const HARNESS_TITLES = {
  pi: 'Agent Plane (Pi)',
  claude: 'Agent Plane (Claude)',
  codex: 'Agent Plane (Codex)',
  agy: 'Agent Plane (agy)',
};

const REQUIRED_MODEL_HARNESSES = new Set(['pi', 'claude', 'codex']);
const REQUEST_TIMEOUT_MS = 20_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;

function createTempClientHome({ dispatcherUrl, operatorToken, repository, project, template, compartment, policyRevision, brokerId }) {
  const dir = mkdtempSync(join(tmpdir(), 'ap-t3-blackbox-'));
  chmodSync(dir, 0o700);

  const clientJson = {
    dispatcher_url: dispatcherUrl,
    repository: repository || 'octocat/Hello-World',
  };
  if (project) clientJson.project = project;
  if (template) clientJson.template = template;
  if (compartment) clientJson.compartment = compartment;
  if (policyRevision) clientJson.policy_revision = policyRevision;
  if (brokerId) clientJson.broker_id = brokerId;

  const clientPath = join(dir, 'client.json');
  const tokenPath = join(dir, 'operator.token');
  writeFileSync(clientPath, JSON.stringify(clientJson, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(tokenPath, operatorToken.trim() + '\n', { mode: 0o600 });

  return {
    home: dir,
    clientData: clientJson,
    token: operatorToken.trim(),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function resolveTargetConfig() {
  const clientHome = process.env.AP_CLIENT_HOME?.trim();
  if (clientHome) {
    const clientJsonPath = join(clientHome, 'client.json');
    const tokenPath = join(clientHome, 'operator.token');
    assert.ok(existsSync(clientJsonPath), `AP_CLIENT_HOME missing client.json: ${clientJsonPath}`);
    assert.ok(existsSync(tokenPath), `AP_CLIENT_HOME missing operator.token: ${tokenPath}`);
    const clientData = JSON.parse(readFileSync(clientJsonPath, 'utf8'));
    const token = readOperatorToken(clientHome);
    assert.ok(typeof clientData.dispatcher_url === 'string' && clientData.dispatcher_url.trim(), 'client.json must contain dispatcher_url');
    assert.ok(token, 'operator.token must be non-empty');
    return {
      configured: true,
      home: clientHome,
      clientData,
      token,
      cleanup: () => {},
    };
  }

  const dispatcherUrl = process.env.AP_DISPATCHER_URL?.trim();
  const operatorToken = process.env.AP_OPERATOR_TOKEN?.trim();
  if (dispatcherUrl && operatorToken) {
    const temp = createTempClientHome({
      dispatcherUrl,
      operatorToken,
      repository: process.env.AP_REPOSITORY?.trim(),
      project: process.env.AP_PROJECT?.trim(),
      template: process.env.AP_TEMPLATE?.trim(),
      compartment: process.env.AP_COMPARTMENT?.trim(),
      policyRevision: process.env.AP_POLICY_REVISION?.trim(),
      brokerId: process.env.AP_BROKER_ID?.trim(),
    });
    return { configured: true, ...temp };
  }

  return { configured: false, cleanup: () => {} };
}

function spawnAcp(home, harness) {
  const child = spawn(
    process.execPath,
    [BIN_AP_T3, '--ap', AP_BIN, '--home', home, '--harness', harness],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk.toString('utf8');
  });

  const pending = new Map();
  let nextId = 1;
  let exited = false;
  let exitResult = null;

  const exitPromise = once(child, 'exit').then(([code, signal]) => {
    exited = true;
    exitResult = { code, signal };
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(`ap-t3 (${harness}) exited unexpectedly (code=${code}, signal=${signal}); stderr=${stderr}`));
    }
    pending.clear();
    return exitResult;
  });

  const rl = createInterface({ input: child.stdout });
  rl.on('line', line => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(new Error(`Invalid JSON-RPC output from ap-t3 (${harness}): ${line} (${err.message})`));
      }
      pending.clear();
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      resolve(msg);
    }
  });

  function request(method, params = {}) {
    if (exited) {
      return Promise.reject(new Error(`Cannot send ${method}: ap-t3 (${harness}) already exited (${JSON.stringify(exitResult)})`));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for ${method} response from ap-t3 (${harness}); stderr=${stderr}`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async function shutdownGracefully() {
    if (!exited) {
      child.kill('SIGTERM');
    }
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`ap-t3 (${harness}) did not exit within ${SHUTDOWN_TIMEOUT_MS}ms after SIGTERM; stderr=${stderr}`)),
        SHUTDOWN_TIMEOUT_MS,
      );
    });
    try {
      const result = await Promise.race([exitPromise, timeout]);
      rl.close();
      return result;
    } catch (err) {
      if (!exited) child.kill('SIGKILL');
      rl.close();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function forceKill() {
    if (!exited) child.kill('SIGKILL');
    rl.close();
  }

  return {
    child,
    request,
    shutdownGracefully,
    forceKill,
    isExited: () => exited,
    getStderr: () => stderr,
  };
}

const target = resolveTargetConfig();

if (!target.configured && !E2E_REQUIRED) {
  describe('black-box ACP E2E (skipped: set AP_CLIENT_HOME or AP_DISPATCHER_URL + AP_OPERATOR_TOKEN)', { skip: true }, () => {
    test('target-agnostic ACP handshake and model discovery', () => {});
  });
} else {
  describe('black-box ACP E2E against live Agent Plane Dispatcher', () => {
    after(() => {
      target.cleanup();
    });

    if (!target.configured) {
      test('requires target configuration when AP_E2E_REQUIRED=1', () => {
        assert.fail(
          'AP_E2E_REQUIRED=1 is set, but neither AP_CLIENT_HOME nor AP_DISPATCHER_URL + AP_OPERATOR_TOKEN is configured',
        );
      });
      return;
    }

    for (const harness of Object.keys(HARNESS_TITLES)) {
      test(`real ap-t3 ACP handshake, model discovery, validation, and graceful SIGTERM (harness=${harness})`, async () => {
        const acp = spawnAcp(target.home, harness);
        try {
          // 1. initialize handshake
          const initRes = await acp.request('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 't3-code', version: '0.1.0' },
          });
          assert.equal(initRes.error, undefined, `initialize failed for ${harness}: ${JSON.stringify(initRes.error)}`);
          assert.equal(initRes.result.protocolVersion, 1);
          assert.equal(initRes.result.agentInfo?.name, 'agent-plane-t3');
          assert.equal(initRes.result.agentInfo?.title, HARNESS_TITLES[harness]);
          assert.equal(initRes.result.agentCapabilities?.promptCapabilities?.image, true);
          assert.deepEqual(initRes.result.agentCapabilities?.sessionCapabilities, {
            resume: {},
            close: {},
            delete: {},
          });
          assert.ok(Array.isArray(initRes.result.authMethods));

          // Check whether the target Dispatcher exposes models for this harness.
          const liveCatalog = await discoverModels(
            { dispatcherUrl: target.clientData.dispatcher_url.trim(), token: target.token },
            harness,
            {
              repository: target.clientData.repository,
              project: target.clientData.project,
              template: target.clientData.template,
            },
          );

          if (REQUIRED_MODEL_HARNESSES.has(harness)) {
            assert.ok(
              liveCatalog.models.length > 0,
              `expected target Dispatcher to expose at least one model for required harness=${harness}`,
            );
          }

          // 2. session/new (deferred launch — read-only, spawns no compute)
          const newRes = await acp.request('session/new', {});

          if (liveCatalog.models.length === 0) {
            // Harness has no models configured in this target's catalog; verify clean JSON-RPC error without crashing.
            assert.equal(newRes.result, undefined);
            assert.equal(typeof newRes.error?.code, 'number');
            assert.ok(typeof newRes.error?.message === 'string' && newRes.error.message.length > 0);
            assert.equal(acp.isExited(), false, `ap-t3 (${harness}) should remain alive after empty-catalog error`);

            // Confirm process still responds cleanly to JSON-RPC requests.
            const pingRes = await acp.request('unknown/method', {});
            assert.equal(pingRes.error?.code, -32601);
          } else {
            assert.equal(newRes.error, undefined, `session/new failed for ${harness}: ${JSON.stringify(newRes.error)}`);
            const { sessionId, models, configOptions } = newRes.result;
            assert.match(sessionId, /^[0-9a-f]{32}$/, 'expected 32-hex sessionId');
            assert.ok(Array.isArray(models?.availableModels) && models.availableModels.length > 0, 'expected non-empty availableModels');
            assert.ok(
              models.availableModels.some(m => m.modelId === models.currentModelId),
              `currentModelId ${models.currentModelId} must be present in availableModels`,
            );

            assert.ok(Array.isArray(configOptions), 'expected configOptions array');
            const modelOpt = configOptions.find(o => o.id === 'model');
            assert.ok(modelOpt, 'expected model configOption');
            assert.equal(modelOpt.currentValue, models.currentModelId);
            assert.ok(modelOpt.options.length > 0, 'expected non-empty model options');

            const thinkingOpt = configOptions.find(o => o.id === 'thinking_level');
            assert.ok(thinkingOpt, `expected thinking_level configOption for harness=${harness}`);
            assert.ok(Array.isArray(thinkingOpt.options) && thinkingOpt.options.length > 0, 'expected non-empty thinking_level options');
            assert.ok(
              thinkingOpt.options.some(o => o.value === thinkingOpt.currentValue),
              `thinking_level currentValue ${thinkingOpt.currentValue} must be in options`,
            );

            // 3. Valid session/set_model
            const nextModelId = models.availableModels[1]?.modelId ?? models.availableModels[0].modelId;
            const setOk = await acp.request('session/set_model', { sessionId, modelId: nextModelId });
            assert.equal(setOk.error, undefined, `valid session/set_model failed: ${JSON.stringify(setOk.error)}`);
            assert.deepEqual(setOk.result, {});

            // 4. Invalid session/set_model returns clean JSON-RPC error without crashing ACP process
            const setBad = await acp.request('session/set_model', {
              sessionId,
              modelId: 'nonexistent-blackbox-model-999999',
            });
            assert.equal(setBad.result, undefined);
            assert.equal(typeof setBad.error?.code, 'number');
            assert.ok(typeof setBad.error?.message === 'string' && setBad.error.message.length > 0);
            assert.equal(acp.isExited(), false, `ap-t3 (${harness}) must not crash on invalid model selection`);

            // 5. Close session to prove ACP process is still healthy and responsive
            const closeRes = await acp.request('session/close', { sessionId });
            assert.equal(closeRes.error, undefined, `session/close failed: ${JSON.stringify(closeRes.error)}`);
            assert.deepEqual(closeRes.result, {});
          }

          // 6. Graceful SIGTERM shutdown with zero orphan processes
          const exit = await acp.shutdownGracefully();
          assert.equal(exit.code, 0, `expected exit code 0 after SIGTERM, got ${JSON.stringify(exit)}; stderr=${acp.getStderr()}`);
          assert.equal(exit.signal, null);
        } catch (err) {
          acp.forceKill();
          throw err;
        }
      });
    }

    test('supports AP_DISPATCHER_URL + AP_OPERATOR_TOKEN auto-bootstrapped client home', async () => {
      const tempHome = createTempClientHome({
        dispatcherUrl: target.clientData.dispatcher_url.trim(),
        operatorToken: target.token,
        repository: target.clientData.repository,
        project: target.clientData.project,
        template: target.clientData.template,
        compartment: target.clientData.compartment,
        policyRevision: target.clientData.policy_revision,
        brokerId: target.clientData.broker_id,
      });
      const acp = spawnAcp(tempHome.home, 'pi');
      try {
        const initRes = await acp.request('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 't3-code', version: '0.1.0' },
        });
        assert.equal(initRes.error, undefined);
        assert.equal(initRes.result.protocolVersion, 1);

        const newRes = await acp.request('session/new', {});
        assert.equal(newRes.error, undefined);
        assert.ok(newRes.result.models.availableModels.length > 0);

        const exit = await acp.shutdownGracefully();
        assert.equal(exit.code, 0);
      } catch (err) {
        acp.forceKill();
        throw err;
      } finally {
        tempHome.cleanup();
      }
    });
  });
}
