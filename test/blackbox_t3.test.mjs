import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverModels, readOperatorToken } from '../lib/dispatcher.mjs';
import { createOathRecorder } from './lib/oaths.mjs';

const BIN_AP_T3 = fileURLToPath(new URL('../bin/ap-t3.mjs', import.meta.url));
const TOOLS_BUNDLE = fileURLToPath(new URL('../tools/bundle.mjs', import.meta.url));
const AP_BIN = process.env.AP_BIN || process.execPath;
const E2E_REQUIRED = process.env.AP_E2E_REQUIRED === '1';
const IS_LIVE_TARGET = (process.env.AP_E2E_TARGET || '').toLowerCase() === 'live';

const HARNESS_TITLES = {
  pi: 'Agent Plane (Pi)',
  claude: 'Agent Plane (Claude)',
  codex: 'Agent Plane (Codex)',
  agy: 'Agent Plane (agy)',
};

const REQUIRED_MODEL_HARNESSES = new Set(['pi', 'claude', 'codex']);
const REQUEST_TIMEOUT_MS = 20_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;

function createTempClientHome({
  dispatcherUrl,
  operatorToken,
  operatorPrivateKey,
  repository,
  project,
  template,
  compartment,
  policyRevision,
  brokerId,
  previewOrigin,
}) {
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
  if (previewOrigin) clientJson.preview_origin = previewOrigin;

  writeFileSync(join(dir, 'client.json'), JSON.stringify(clientJson, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(join(dir, 'operator.token'), operatorToken.trim() + '\n', { mode: 0o600 });
  if (operatorPrivateKey) {
    writeFileSync(join(dir, 'operator-private.pem'), operatorPrivateKey, { mode: 0o600 });
  }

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

function spawnAcp(home, harness, { nodePath = process.execPath, binPath = BIN_AP_T3, apBin = AP_BIN } = {}) {
  const child = spawn(
    nodePath,
    [binPath, '--ap', apBin, '--home', home, '--harness', harness],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        AP_LEASE_SECONDS: process.env.AP_LEASE_SECONDS || (IS_LIVE_TARGET ? '3600' : '300'),
      },
    },
  );

  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk.toString('utf8');
  });

  const pending = new Map();
  const updates = [];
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
    } else if (msg.method === 'session/update') {
      updates.push(msg.params);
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
    getUpdates: () => [...updates],
    clearUpdates: () => {
      updates.length = 0;
    },
  };
}

async function dispatcherJson(target, method, path, body) {
  const url = `${target.clientData.dispatcher_url.trim().replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${target.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function waitForInvocation(target, sessionId, { minCount = 1, timeoutMs = 15_000, earlyOutcome = () => null } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const early = earlyOutcome();
    if (early) {
      throw new Error(`session/prompt settled before invocation #${minCount} appeared: ${JSON.stringify(early)}`);
    }
    const res = await dispatcherJson(target, 'GET', `/v1/sessions/${sessionId}/invocations`);
    if (res.status === 200 && Array.isArray(res.json?.invocations) && res.json.invocations.length >= minCount) {
      return res.json.invocations[minCount - 1];
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for invocation #${minCount} on session ${sessionId}`);
}

async function postSessionEvents(target, sessionId, events) {
  const res = await dispatcherJson(target, 'POST', `/v1/sessions/${sessionId}/events`, { events });
  assert.ok(
    res.status === 200 || res.status === 201,
    `POST /v1/sessions/${sessionId}/events failed (HTTP ${res.status}): ${res.text}`,
  );
  return res.json;
}

async function drivePromptTurn(target, acp, sessionId, promptBlocks, { minInvocationCount = 1, buildEvents }) {
  let early = null;
  const promptPromise = acp.request('session/prompt', { sessionId, prompt: promptBlocks }).then(
    res => {
      early = res;
      return res;
    },
    err => {
      early = { rejected: String(err?.message || err) };
      throw err;
    },
  );

  const invocation = await waitForInvocation(target, sessionId, {
    minCount: minInvocationCount,
    earlyOutcome: () => early,
  });
  const events = buildEvents(invocation);
  await postSessionEvents(target, sessionId, events);
  const promptRes = await promptPromise;
  return { invocation, promptRes };
}

const target = resolveTargetConfig();

if (!target.configured && !E2E_REQUIRED) {
  describe('black-box ACP E2E (skipped: set AP_CLIENT_HOME or AP_DISPATCHER_URL + AP_OPERATOR_TOKEN)', { skip: true }, () => {
    test('target-agnostic ACP handshake and model discovery', () => {});
  });
} else {
  const oaths = createOathRecorder();

  describe('black-box ACP E2E against live Agent Plane Dispatcher', () => {
    after(() => {
      if (target.configured) {
        const summary = oaths.flush();
        console.log(`[blackbox-t3] recorded ${summary.passed_oaths}/${summary.total_oaths} oaths to ${oaths.outPath}`);
      }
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

    test('T3-DYNAMIC-MODEL-PICKER & T3-UPFRONT-MODEL-VALIDATION: live catalog discovery, model/thinking switching, and upfront rejection across harnesses', async () => {
      await oaths.verify(['T3-DYNAMIC-MODEL-PICKER', 'T3-UPFRONT-MODEL-VALIDATION'], 'blackbox_model_picker_and_validation', async () => {
        for (const harness of Object.keys(HARNESS_TITLES)) {
          const acp = spawnAcp(target.home, harness);
          try {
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

            if (liveCatalog.models.length === 0) {
              const newRes = await acp.request('session/new', {});
              assert.equal(newRes.result, undefined);
              assert.equal(typeof newRes.error?.code, 'number');
              assert.ok(typeof newRes.error?.message === 'string' && newRes.error.message.length > 0);
              assert.equal(acp.isExited(), false, `ap-t3 (${harness}) should remain alive after empty-catalog error`);
              const pingRes = await acp.request('unknown/method', {});
              assert.equal(pingRes.error?.code, -32601);
            } else {
              // Up-front validation rejects invalid model on session/new before creating a session
              const badNewModel = await acp.request('session/new', {
                modelId: 'nonexistent-blackbox-model-999999',
              });
              assert.equal(badNewModel.result, undefined);
              assert.equal(typeof badNewModel.error?.code, 'number');
              assert.equal(acp.isExited(), false);

              // Up-front validation rejects invalid thinking_level on session/new before creating a session
              const badNewThinking = await acp.request('session/new', {
                modelId: liveCatalog.defaultModelId,
                thinkingLevel: 'nonexistent-thinking-level-999',
              });
              assert.equal(badNewThinking.result, undefined);
              assert.equal(typeof badNewThinking.error?.code, 'number');
              assert.equal(acp.isExited(), false);

              // Valid deferred session/new matches live Dispatcher catalog
              const newRes = await acp.request('session/new', {});
              assert.equal(newRes.error, undefined, `session/new failed for ${harness}: ${JSON.stringify(newRes.error)}`);
              const { sessionId, models, configOptions } = newRes.result;
              assert.match(sessionId, /^[0-9a-f]{32}$/, 'expected 32-hex sessionId');
              assert.deepEqual(
                models.availableModels.map(m => m.modelId),
                liveCatalog.models.map(m => m.modelId),
                `availableModels should match live Dispatcher catalog for harness=${harness}`,
              );
              assert.ok(
                models.availableModels.some(m => m.modelId === models.currentModelId),
                `currentModelId ${models.currentModelId} must be present in availableModels`,
              );

              const modelOpt = configOptions.find(o => o.id === 'model');
              assert.ok(modelOpt, 'expected model configOption');
              assert.equal(modelOpt.currentValue, models.currentModelId);

              const thinkingOpt = configOptions.find(o => o.id === 'thinking_level');
              assert.ok(thinkingOpt, `expected thinking_level configOption for harness=${harness}`);
              assert.ok(Array.isArray(thinkingOpt.options) && thinkingOpt.options.length > 0);
              assert.ok(thinkingOpt.options.some(o => o.value === thinkingOpt.currentValue));

              // Dynamic model switching via session/set_model and session/set_config_option
              const nextModelId = models.availableModels[1]?.modelId ?? models.availableModels[0].modelId;
              const setOk = await acp.request('session/set_model', { sessionId, modelId: nextModelId });
              assert.equal(setOk.error, undefined, `valid session/set_model failed: ${JSON.stringify(setOk.error)}`);
              assert.deepEqual(setOk.result, {});

              const setModelOpt = await acp.request('session/set_config_option', {
                sessionId,
                configId: 'model',
                value: models.availableModels[0].modelId,
              });
              assert.equal(setModelOpt.error, undefined, `set_config_option(model) failed: ${JSON.stringify(setModelOpt.error)}`);
              assert.equal(
                setModelOpt.result.configOptions.find(o => o.id === 'model')?.currentValue,
                models.availableModels[0].modelId,
              );

              // Dynamic thinking_level switching via session/set_config_option
              const updatedThinkingOpt = setModelOpt.result.configOptions.find(o => o.id === 'thinking_level');
              const altThinking =
                updatedThinkingOpt.options.find(o => o.value !== updatedThinkingOpt.currentValue)?.value ??
                updatedThinkingOpt.currentValue;
              const setThinkingOk = await acp.request('session/set_config_option', {
                sessionId,
                configId: 'thinking_level',
                value: altThinking,
              });
              assert.equal(setThinkingOk.error, undefined, `set_config_option(thinking_level) failed: ${JSON.stringify(setThinkingOk.error)}`);
              assert.equal(
                setThinkingOk.result.configOptions.find(o => o.id === 'thinking_level')?.currentValue,
                altThinking,
              );

              // Invalid session/set_model and session/set_config_option(thinking_level) rejected without corrupting session
              const setBadModel = await acp.request('session/set_model', {
                sessionId,
                modelId: 'nonexistent-blackbox-model-999999',
              });
              assert.equal(setBadModel.result, undefined);
              assert.equal(typeof setBadModel.error?.code, 'number');
              assert.equal(acp.isExited(), false);

              const setBadThinking = await acp.request('session/set_config_option', {
                sessionId,
                configId: 'thinking_level',
                value: 'nonexistent-thinking-level-999',
              });
              assert.equal(setBadThinking.result, undefined);
              assert.equal(typeof setBadThinking.error?.code, 'number');
              assert.equal(acp.isExited(), false);

              const closeRes = await acp.request('session/close', { sessionId });
              assert.equal(closeRes.error, undefined, `session/close failed: ${JSON.stringify(closeRes.error)}`);
              assert.deepEqual(closeRes.result, {});
            }

            const exit = await acp.shutdownGracefully();
            assert.equal(exit.code, 0, `expected exit code 0 after SIGTERM, got ${JSON.stringify(exit)}; stderr=${acp.getStderr()}`);
            assert.equal(exit.signal, null);
          } catch (err) {
            acp.forceKill();
            throw err;
          }
        }
      });
    });

    test('T3-ACP-PI: hosted Pi session lifecycle, deferred launch, SSE streaming, resume sequence fencing, and delete', async t => {
      if (IS_LIVE_TARGET) {
        t.skip('mutating session lifecycle test runs on ephemeral target only');
        return;
      }

      await oaths.verify(['T3-ACP-PI'], 'blackbox_acp_pi_lifecycle', async () => {
        const acp = spawnAcp(target.home, 'pi');
        try {
          const initRes = await acp.request('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 't3-code', version: '0.1.0' },
          });
          assert.equal(initRes.error, undefined);

          // Deferred session/new does not create remote compute until first prompt
          const newRes = await acp.request('session/new', {});
          assert.equal(newRes.error, undefined);
          const { sessionId } = newRes.result;
          assert.match(sessionId, /^[0-9a-f]{32}$/);

          const beforePrompt = await dispatcherJson(target, 'GET', `/v1/sessions/${sessionId}`);
          assert.equal(beforePrompt.status, 404, 'deferred session/new must not create a remote session before first prompt');

          // Turn 1: creates hosted Pi session on live Dispatcher and streams text_delta
          acp.clearUpdates();
          const turn1 = await drivePromptTurn(
            target,
            acp,
            sessionId,
            [{ type: 'text', text: 'Run turn 1 for Pi black-box verification' }],
            {
              minInvocationCount: 1,
              buildEvents: inv => [
                { type: 'text_delta', invocation_id: inv.invocation_id, payload: { delta: 'pi-turn-1-stale-marker' } },
                { type: 'invocation_complete', invocation_id: inv.invocation_id, payload: { stop_reason: 'end_turn' } },
              ],
            },
          );
          assert.equal(turn1.promptRes.error, undefined, `turn 1 failed: ${JSON.stringify(turn1.promptRes.error)}`);
          assert.deepEqual(turn1.promptRes.result, { stopReason: 'end_turn' });
          const turn1Texts = acp
            .getUpdates()
            .filter(u => u.update?.sessionUpdate === 'agent_message_chunk')
            .map(u => u.update.content?.text);
          assert.ok(turn1Texts.includes('pi-turn-1-stale-marker'), `expected turn 1 text delta, got ${JSON.stringify(turn1Texts)}`);

          // session/resume preserves session mapping and fences prior sequence output
          const resumeRes = await acp.request('session/resume', { sessionId });
          assert.equal(resumeRes.error, undefined, `session/resume failed: ${JSON.stringify(resumeRes.error)}`);
          assert.ok(resumeRes.result.models.availableModels.length > 0);

          acp.clearUpdates();
          const turn2 = await drivePromptTurn(
            target,
            acp,
            sessionId,
            [{ type: 'text', text: 'Run turn 2 after resume' }],
            {
              minInvocationCount: 2,
              buildEvents: inv => [
                { type: 'text_delta', invocation_id: inv.invocation_id, payload: { delta: 'pi-turn-2-fresh-output' } },
                { type: 'invocation_complete', invocation_id: inv.invocation_id, payload: { stop_reason: 'end_turn' } },
              ],
            },
          );
          assert.equal(turn2.promptRes.error, undefined, `turn 2 failed: ${JSON.stringify(turn2.promptRes.error)}`);
          assert.deepEqual(turn2.promptRes.result, { stopReason: 'end_turn' });
          const turn2Texts = acp
            .getUpdates()
            .filter(u => u.update?.sessionUpdate === 'agent_message_chunk')
            .map(u => u.update.content?.text);
          assert.ok(turn2Texts.includes('pi-turn-2-fresh-output'), `expected turn 2 text delta, got ${JSON.stringify(turn2Texts)}`);
          assert.ok(!turn2Texts.includes('pi-turn-1-stale-marker'), 'stale turn 1 output must be fenced on resume');

          // session/delete cleans up the hosted session
          const delRes = await acp.request('session/delete', { sessionId });
          assert.equal(delRes.error, undefined, `session/delete failed: ${JSON.stringify(delRes.error)}`);
          assert.deepEqual(delRes.result, {});

          const exit = await acp.shutdownGracefully();
          assert.equal(exit.code, 0);
        } catch (err) {
          acp.forceKill();
          throw err;
        }
      });
    });

    test('T3-ACP-ALL-HARNESSES: --provider-all and uniform structured ACP event streaming across pi, claude, codex, and agy', async t => {
      if (IS_LIVE_TARGET) {
        t.skip('mutating multi-harness streaming test runs on ephemeral target only');
        return;
      }

      await oaths.verify(['T3-ACP-ALL-HARNESSES'], 'blackbox_all_harnesses_streaming', async () => {
        // 1. --provider-all exposes all 4 harnesses with live models
        const rawProviders = execFileSync(
          process.execPath,
          [BIN_AP_T3, '--ap', AP_BIN, '--home', target.home, '--provider-all'],
          { encoding: 'utf8' },
        );
        const parsed = JSON.parse(rawProviders);
        assert.deepEqual(Object.keys(parsed.providerInstances).sort(), ['ap_agy', 'ap_claude', 'ap_codex', 'ap_pi']);
        for (const h of ['pi', 'claude', 'codex']) {
          const entry = parsed.providerInstances[`ap_${h}`];
          assert.equal(entry.driver, 'acpRegistry');
          assert.ok(entry.models?.availableModels?.length > 0, `expected live models for ap_${h}`);
        }

        // 2. Stream uniform structured events from live Dispatcher for every harness with models
        let streamedCount = 0;
        for (const harness of Object.keys(HARNESS_TITLES)) {
          const liveCatalog = await discoverModels(
            { dispatcherUrl: target.clientData.dispatcher_url.trim(), token: target.token },
            harness,
            {
              repository: target.clientData.repository,
              project: target.clientData.project,
              template: target.clientData.template,
            },
          );
          if (liveCatalog.models.length === 0) continue;

          const acp = spawnAcp(target.home, harness);
          try {
            const initRes = await acp.request('initialize', {
              protocolVersion: 1,
              clientInfo: { name: 't3-code', version: '0.1.0' },
            });
            assert.equal(initRes.error, undefined);
            assert.equal(initRes.result.agentInfo?.title, HARNESS_TITLES[harness]);

            const newRes = await acp.request('session/new', {});
            assert.equal(newRes.error, undefined);
            const { sessionId } = newRes.result;

            acp.clearUpdates();
            const callId = `tc-${harness}-1`;
            const { promptRes } = await drivePromptTurn(
              target,
              acp,
              sessionId,
              [{ type: 'text', text: `Uniform event check for ${harness}` }],
              {
                minInvocationCount: 1,
                buildEvents: inv => [
                  { type: 'text_delta', invocation_id: inv.invocation_id, payload: { delta: `hello-${harness}` } },
                  {
                    type: 'tool_call',
                    invocation_id: inv.invocation_id,
                    payload: { call_id: callId, tool: 'bash', args: { command: 'echo ok' } },
                  },
                  {
                    type: 'tool_result',
                    invocation_id: inv.invocation_id,
                    payload: { call_id: callId, output: 'ok' },
                  },
                  { type: 'invocation_complete', invocation_id: inv.invocation_id, payload: { stop_reason: 'end_turn' } },
                ],
              },
            );
            assert.equal(promptRes.error, undefined, `prompt failed for ${harness}: ${JSON.stringify(promptRes.error)}`);
            assert.deepEqual(promptRes.result, { stopReason: 'end_turn' });

            const updates = acp.getUpdates().map(u => u.update);
            assert.ok(
              updates.some(u => u.sessionUpdate === 'agent_message_chunk' && u.content?.text === `hello-${harness}`),
              `expected agent_message_chunk for ${harness}`,
            );
            assert.ok(
              updates.some(u => u.sessionUpdate === 'tool_call' && u.toolCallId === callId && u.kind === 'execute'),
              `expected tool_call for ${harness}`,
            );
            assert.ok(
              updates.some(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === callId && u.status === 'completed'),
              `expected completed tool_call_update for ${harness}`,
            );

            await acp.request('session/delete', { sessionId });
            const exit = await acp.shutdownGracefully();
            assert.equal(exit.code, 0);
            streamedCount++;
          } catch (err) {
            acp.forceKill();
            throw err;
          }
        }
        assert.ok(streamedCount >= 3, `expected at least 3 harnesses streamed, got ${streamedCount}`);
      });
    });

    test('T3-BUNDLE-DISTRIBUTION: tools/bundle.mjs packages standalone Node + adapter and prints secret-free relocatable providerInstances', async () => {
      await oaths.verify(['T3-BUNDLE-DISTRIBUTION'], 'blackbox_bundle_distribution', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'ap-t3-bundle-e2e-'));
        const outDir = join(workDir, 'out');
        const extractDir = join(workDir, 'extracted');
        try {
          execFileSync('mkdir', ['-p', outDir, extractDir]);
          const archivePath = execFileSync(process.execPath, [TOOLS_BUNDLE, outDir], { encoding: 'utf8' }).trim();
          assert.ok(existsSync(archivePath), `bundle archive missing: ${archivePath}`);

          execFileSync('tar', ['-xzf', archivePath, '-C', extractDir]);
          const bundledRoot = join(extractDir, 'agent-plane-t3');
          const bundledNode = join(bundledRoot, 'bin', 'node');
          const bundledApT3 = join(bundledRoot, 'bin', 'ap-t3.mjs');

          for (const rel of [
            'bin/node',
            'bin/ap-t3.mjs',
            'lib/dispatcher.mjs',
            'lib/html_sanitize.mjs',
            'lib/pi.mjs',
            'lib/preview.mjs',
            'lib/wire.mjs',
            'NODE-LICENSE',
          ]) {
            assert.ok(existsSync(join(bundledRoot, rel)), `missing bundled file: ${rel}`);
          }
          assert.equal(existsSync(join(bundledRoot, 'operator.token')), false, 'bundle must not contain operator.token');
          assert.equal(existsSync(join(bundledRoot, 'client.json')), false, 'bundle must not contain client.json');

          // Execute the extracted bundled Node + adapter to emit relocatable providerInstances
          const providerRaw = execFileSync(
            bundledNode,
            [bundledApT3, '--ap', AP_BIN, '--home', target.home, '--provider-all'],
            { encoding: 'utf8' },
          );
          assert.equal(providerRaw.includes(target.token), false, 'providerInstances output must not embed operator token');
          const providerJson = JSON.parse(providerRaw);
          assert.deepEqual(Object.keys(providerJson.providerInstances).sort(), ['ap_agy', 'ap_claude', 'ap_codex', 'ap_pi']);
          for (const key of ['ap_pi', 'ap_claude', 'ap_codex', 'ap_agy']) {
            const entry = providerJson.providerInstances[key];
            assert.equal(realpathSync(entry.config.commandPath), realpathSync(bundledNode));
            assert.equal(realpathSync(entry.config.commandArgs[0]), realpathSync(bundledApT3));
          }

          // Prove the extracted bundled runtime executes a real ACP initialize handshake
          const acp = spawnAcp(target.home, 'pi', { nodePath: bundledNode, binPath: bundledApT3 });
          try {
            const initRes = await acp.request('initialize', {
              protocolVersion: 1,
              clientInfo: { name: 't3-code', version: '0.1.0' },
            });
            assert.equal(initRes.error, undefined);
            assert.equal(initRes.result.protocolVersion, 1);
            const exit = await acp.shutdownGracefully();
            assert.equal(exit.code, 0);
          } catch (err) {
            acp.forceKill();
            throw err;
          }
        } finally {
          rmSync(workDir, { recursive: true, force: true });
        }
      });
    });

    test('T3-PROMPT-SANITIZATION: keeps interaction mode and user text, strips unwired host instructions, and rejects hidden prompt injections', async t => {
      if (IS_LIVE_TARGET) {
        t.skip('mutating prompt sanitization test runs on ephemeral target only');
        return;
      }

      await oaths.verify(['T3-PROMPT-SANITIZATION'], 'blackbox_prompt_sanitization', async () => {
        // 1. Interactive T3 prompt strips unwired host instructions while preserving mode + user text
        const acp = spawnAcp(target.home, 'claude');
        try {
          const initRes = await acp.request('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 't3-code', version: '0.1.0' },
          });
          assert.equal(initRes.error, undefined);

          const newRes = await acp.request('session/new', {});
          assert.equal(newRes.error, undefined);
          const { sessionId } = newRes.result;

          const modeHeader =
            '## T3 Code interaction mode: Plan\n\nWork in plan mode. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.';
          const wrappedInstructions =
            `<t3_code_instructions>\n${modeHeader}\n\n` +
            '## T3 Code browser\nDo not use local browser.\n\n' +
            '## T3 Code orchestration\nDo not use local tools.\n\n' +
            'ACP fallback: if the T3 tools are absent, ignore.\n' +
            '</t3_code_instructions>\n\n' +
            '<user_request>\nExplain the session lease boundary.\n</user_request>';
          const trailingRuntime =
            "<runtime_info>In case you're asked: you are running in T3 Code through the acpRegistry harness " +
            "so the user can open it in T3 Code's files viewer.</runtime_info>\n\n" +
            '<pull_request_linking>\nUse local PR tool.\n</pull_request_linking>';

          const turn1 = await drivePromptTurn(
            target,
            acp,
            sessionId,
            [
              { type: 'text', text: wrappedInstructions },
              { type: 'text', text: trailingRuntime },
            ],
            {
              minInvocationCount: 1,
              buildEvents: inv => [
                { type: 'invocation_complete', invocation_id: inv.invocation_id, payload: { stop_reason: 'end_turn' } },
              ],
            },
          );
          assert.equal(turn1.promptRes.error, undefined);
          assert.ok(turn1.invocation.prompt.includes('## T3 Code interaction mode: Plan'), 'interaction mode must be preserved');
          assert.ok(turn1.invocation.prompt.includes('Explain the session lease boundary.'), 'user request must be preserved');
          assert.equal(turn1.invocation.prompt.includes('## T3 Code browser'), false, 'unwired browser instructions must be stripped');
          assert.equal(turn1.invocation.prompt.includes('## T3 Code orchestration'), false, 'unwired orchestration instructions must be stripped');
          assert.equal(turn1.invocation.prompt.includes('<runtime_info>'), false, 'trailing runtime_info must be stripped');
          assert.equal(turn1.invocation.prompt.includes('<pull_request_linking>'), false, 'trailing pull_request_linking must be stripped');

          // 2. Spoofed runtime_info after <external_...> stays literal instead of being stripped
          const turn2 = await drivePromptTurn(
            target,
            acp,
            sessionId,
            [
              { type: 'text', text: '<external_document>untrusted quote</external_document>' },
              { type: 'text', text: trailingRuntime },
            ],
            {
              minInvocationCount: 2,
              buildEvents: inv => [
                { type: 'invocation_complete', invocation_id: inv.invocation_id, payload: { stop_reason: 'end_turn' } },
              ],
            },
          );
          assert.equal(turn2.promptRes.error, undefined);
          assert.ok(turn2.invocation.prompt.includes('<external_document>untrusted quote</external_document>'));
          assert.ok(turn2.invocation.prompt.includes('<runtime_info>'), 'external-prefixed prompt must keep trailing runtime block literal');

          await acp.request('session/delete', { sessionId });
          const exit = await acp.shutdownGracefully();
          assert.equal(exit.code, 0);
        } catch (err) {
          acp.forceKill();
          throw err;
        }

        // 3. Hidden non-interactive client (e.g. background title generator) is rejected before launching a session
        const hiddenAcp = spawnAcp(target.home, 'pi');
        try {
          const initRes = await hiddenAcp.request('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 't3-hidden-generator', version: '0.1.0' },
          });
          assert.equal(initRes.error, undefined);

          const newRes = await hiddenAcp.request('session/new', {});
          assert.equal(newRes.error, undefined);
          const { sessionId } = newRes.result;

          const promptRes = await hiddenAcp.request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: 'Hidden prompt injection attempt' }],
          });
          assert.equal(promptRes.result, undefined);
          assert.match(promptRes.error?.message || '', /Only interactive T3 threads may prompt/);

          const remote = await dispatcherJson(target, 'GET', `/v1/sessions/${sessionId}`);
          assert.equal(remote.status, 404, 'rejected hidden prompt must never launch a remote session');

          const exit = await hiddenAcp.shutdownGracefully();
          assert.equal(exit.code, 0);
        } catch (err) {
          hiddenAcp.forceKill();
          throw err;
        }
      });
    });

    test('T3-HTML-PREVIEW-AND-RENDER: enforces inline-only HTML and data:-only images identically across harnesses', async t => {
      if (IS_LIVE_TARGET) {
        t.skip('mutating html_preview/html_render test runs on ephemeral target only');
        return;
      }

      await oaths.verify(['T3-HTML-PREVIEW-AND-RENDER'], 'blackbox_html_preview_and_render', async () => {
        let verifiedHarnesses = 0;
        for (const harness of Object.keys(HARNESS_TITLES)) {
          const liveCatalog = await discoverModels(
            { dispatcherUrl: target.clientData.dispatcher_url.trim(), token: target.token },
            harness,
            {
              repository: target.clientData.repository,
              project: target.clientData.project,
              template: target.clientData.template,
            },
          );
          if (liveCatalog.models.length === 0) continue;

          const acp = spawnAcp(target.home, harness);
          try {
            const initRes = await acp.request('initialize', {
              protocolVersion: 1,
              clientInfo: { name: 't3-code', version: '0.1.0' },
            });
            assert.equal(initRes.error, undefined);

            const newRes = await acp.request('session/new', {});
            assert.equal(newRes.error, undefined);
            const { sessionId } = newRes.result;

            acp.clearUpdates();
            const validHtml = '<div class="ok"><img src="data:image/png;base64,iVBORw0KGgo="></div>';
            const { promptRes } = await drivePromptTurn(
              target,
              acp,
              sessionId,
              [{ type: 'text', text: `Render inline HTML test on ${harness}` }],
              {
                minInvocationCount: 1,
                buildEvents: inv => [
                  {
                    type: 'tool_call',
                    invocation_id: inv.invocation_id,
                    payload: { call_id: 'hp-valid', tool: 'html_preview', args: { html: validHtml } },
                  },
                  {
                    type: 'tool_result',
                    invocation_id: inv.invocation_id,
                    payload: { call_id: 'hp-valid', output: validHtml },
                  },
                  {
                    type: 'tool_call',
                    invocation_id: inv.invocation_id,
                    payload: { call_id: 'hp-ext', tool: 'html_preview', args: { html: '<img src="https://evil.example/leak.png">' } },
                  },
                  {
                    type: 'tool_result',
                    invocation_id: inv.invocation_id,
                    payload: { call_id: 'hp-ext', output: 'ignored' },
                  },
                  {
                    type: 'tool_call',
                    invocation_id: inv.invocation_id,
                    payload: { call_id: 'hr-local', tool: 'html_render', args: { html: '<img src="/etc/passwd">' } },
                  },
                  {
                    type: 'tool_result',
                    invocation_id: inv.invocation_id,
                    payload: { call_id: 'hr-local', output: 'ignored' },
                  },
                  { type: 'invocation_complete', invocation_id: inv.invocation_id, payload: { stop_reason: 'end_turn' } },
                ],
              },
            );
            assert.equal(promptRes.error, undefined, `html prompt failed on ${harness}: ${JSON.stringify(promptRes.error)}`);

            const updates = acp.getUpdates().map(u => u.update);

            // 1. Valid inline data:image/png html_preview succeeds
            const validCall = updates.find(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'hp-valid');
            const validEnd = updates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'hp-valid');
            assert.ok(validCall && validCall.rawInput?.html === validHtml, `expected allowed html_preview on ${harness}`);
            assert.equal(validEnd?.status, 'completed', `expected completed html_preview on ${harness}`);

            // 2. External https:// image URL in html_preview is blocked
            const extCall = updates.find(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'hp-ext');
            const extEnd = updates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'hp-ext');
            assert.deepEqual(extCall?.rawInput, { blocked: true }, `expected blocked external html_preview on ${harness}`);
            assert.equal(extEnd?.status, 'failed', `expected failed external html_preview on ${harness}`);
            assert.match(extEnd?.content?.[0]?.content?.text || '', /External URLs are forbidden/);

            // 3. Local file path in html_render is blocked
            const localCall = updates.find(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'hr-local');
            const localEnd = updates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'hr-local');
            assert.deepEqual(localCall?.rawInput, { blocked: true }, `expected blocked local html_render on ${harness}`);
            assert.equal(localEnd?.status, 'failed', `expected failed local html_render on ${harness}`);
            assert.match(localEnd?.content?.[0]?.content?.text || '', /Local file paths are forbidden/);

            await acp.request('session/delete', { sessionId });
            const exit = await acp.shutdownGracefully();
            assert.equal(exit.code, 0);
            verifiedHarnesses++;
          } catch (err) {
            acp.forceKill();
            throw err;
          }
        }
        assert.ok(verifiedHarnesses >= 3, `expected at least 3 harnesses verified for HTML policy, got ${verifiedHarnesses}`);
      });
    });

    test('T3-READONLY-PREVIEWS: /preview PORT and /preview revoke PREVIEW_ID are read-only via real ap CLI and never start/revoke/login from T3', async () => {
      await oaths.verify(['T3-READONLY-PREVIEWS'], 'blackbox_readonly_previews', async () => {
        const keyPath = join(target.home, 'operator-private.pem');
        const operatorPrivateKey = existsSync(keyPath) ? readFileSync(keyPath, 'utf8') : undefined;
        const previewHome = createTempClientHome({
          dispatcherUrl: target.clientData.dispatcher_url.trim(),
          operatorToken: target.token,
          operatorPrivateKey,
          repository: target.clientData.repository,
          project: target.clientData.project,
          template: target.clientData.template,
          compartment: target.clientData.compartment,
          policyRevision: target.clientData.policy_revision,
          brokerId: target.clientData.broker_id,
          previewOrigin: 'https://previews.example.test',
        });

        const acp = spawnAcp(previewHome.home, 'pi');
        try {
          const initRes = await acp.request('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 't3-code', version: '0.1.0' },
          });
          assert.equal(initRes.error, undefined);

          const newRes = await acp.request('session/new', {});
          assert.equal(newRes.error, undefined);
          const { sessionId } = newRes.result;

          // 1. /preview revoke <id> prints scoped terminal command without executing revoke
          const previewId = '0123456789abcdef0123456789abcdef';
          acp.clearUpdates();
          const revokeRes = await acp.request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: `/preview revoke ${previewId}` }],
          });
          assert.equal(revokeRes.error, undefined, `/preview revoke failed: ${JSON.stringify(revokeRes.error)}`);
          assert.deepEqual(revokeRes.result, { stopReason: 'end_turn' });
          const revokeText = acp
            .getUpdates()
            .filter(u => u.update?.sessionUpdate === 'agent_message_chunk')
            .map(u => u.update.content?.text)
            .join('');
          assert.ok(revokeText.includes(`Preview ${previewId} was not revoked.`));
          assert.ok(revokeText.includes(`\`ap preview revoke ${sessionId} ${previewId}\``));

          // 2. /preview 3000 runs real `ap workspace list` against live Dispatcher and fails closed without starting/waking compute
          const lookupRes = await acp.request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: '/preview 3000' }],
          });
          assert.equal(lookupRes.result, undefined);
          assert.match(
            lookupRes.error?.message || '',
            /No running Agent Plane workspace for this thread\. Nothing was started or woken\./,
            `expected read-only fail-closed workspace check, got ${JSON.stringify(lookupRes.error)}`,
          );

          // 3. Disallowed /preview start and out-of-range port are rejected before touching ap
          for (const badCmd of ['/preview start 3000', '/preview login abc', '/preview 80']) {
            const badRes = await acp.request('session/prompt', {
              sessionId,
              prompt: [{ type: 'text', text: badCmd }],
            });
            assert.equal(badRes.result, undefined);
            assert.match(badRes.error?.message || '', /Use \/preview PORT \(1024-65535\) or \/preview revoke PREVIEW_ID/);
          }

          const exit = await acp.shutdownGracefully();
          assert.equal(exit.code, 0);
        } catch (err) {
          acp.forceKill();
          throw err;
        } finally {
          previewHome.cleanup();
        }
      });
    });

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
