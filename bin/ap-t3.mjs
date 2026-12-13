#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { prompt } from '../lib/pi.mjs';
import { previewCommand, runPreview } from '../lib/preview.mjs';
import { ProtocolError, records } from '../lib/wire.mjs';

const { values: { ap, home, provider } } = parseArgs({
  options: { ap: { type: 'string' }, home: { type: 'string' }, provider: { type: 'boolean' } },
});
if (!isAbsolute(ap ?? '') || !isAbsolute(home ?? '')) {
  console.error('Usage: ap-t3 --ap /absolute/path/to/ap --home /absolute/path/to/client [--provider]');
  process.exit(2);
}
if (provider) {
  const commandArgs = [fileURLToPath(import.meta.url), '--ap', ap, '--home', home];
  const config = { source: 'local', enabled: true, commandPath: process.execPath, commandArgs };
  const ap_pi = { driver: 'acpRegistry', displayName: 'Agent Plane Pi', enabled: true, config };
  writeFileSync(1, JSON.stringify({ providerInstances: { ap_pi } }, null, 2) + '\n');
  process.exit(0);
}
const { repository, models, preview_origin: previewOrigin } = JSON.parse(readFileSync(join(home, 'client.json'), 'utf8'));
const model = models?.pi;
if (typeof model !== 'string' || !/^[!-~]{1,200}$/.test(model) || typeof repository !== 'string') {
  throw new Error('Configure a repository and a hosted Pi model in client.json');
}
const config = { ap, home, model, previewOrigin };
const configOptions = [{
  id: 'model', name: 'Model', category: 'model', type: 'select',
  currentValue: model, options: [{ value: model, name: model }],
}];
const setup = { configOptions, models: { currentModelId: model, availableModels: [{ modelId: model, name: model }] } };
const sessions = new Map();
const disconnect = new AbortController();
let initialized = false;
let interactive = false;

function run(...args) {
  return execFileSync(ap, ['--home', home, ...args], {
    cwd: '/', encoding: 'utf8', timeout: 10_000, maxBuffer: 16_384, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function send(payload) {
  if (disconnect.signal.aborted) return;
  if (process.stdout.writableLength > 2 * 1024 * 1024) {
    shutdown();
    throw new ProtocolError('Client stopped reading', -32000);
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
}

function validateId(id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw new ProtocolError('Invalid Agent Plane session ID');
}

function hostedPrompt(blocks) {
  const parts = blocks.map(part => part.text);
  const runtime = parts.at(-1) ?? '';
  if (parts.length > 1 && !parts.at(-2).startsWith('<external_') &&
      runtime.startsWith("<runtime_info>In case you're asked: you are running in T3 Code through the acpRegistry harness") &&
      runtime.includes("so the user can open it in T3 Code's files viewer.</runtime_info>\n\n<pull_request_linking>\n") &&
      runtime.endsWith('\n</pull_request_linking>')) {
    parts.pop();
  }
  const last = parts.at(-1) ?? '';
  const header = '<t3_code_instructions>\n';
  const separator = '\n</t3_code_instructions>\n\n<user_request>\n';
  const footer = '\n</user_request>';
  const boundary = last.indexOf(separator);
  if (last.startsWith(header) && boundary > 0 && last.endsWith(footer)) {
    const instructions = last.slice(header.length, boundary);
    const mode = instructions.split('\n\n## T3 Code browser\n', 1)[0];
    if (/^## T3 Code interaction mode: (Default|Plan)\n\n/.test(mode) &&
        mode.endsWith('Treat this mode as active until T3 Code supplies a different interaction-mode instruction.') &&
        instructions.includes('\n\n## T3 Code orchestration\n') &&
        instructions.includes('\n\nACP fallback: if the T3 tools are absent')) {
      parts[parts.length - 1] = mode + '\n\n' + last.slice(boundary + separator.length, -footer.length);
    }
  }
  return parts.join('\n');
}

async function invoke(method, params) {
  if (method === 'initialize') {
    if (initialized || !Number.isSafeInteger(params.protocolVersion) || params.protocolVersion < 1) {
      throw new ProtocolError('Expected an ACP version compatible with v1');
    }
    initialized = true;
    interactive = params.clientInfo?.name === 't3-code';
    return {
      protocolVersion: 1,
      agentInfo: { name: 'agent-plane-t3', title: 'Agent Plane (Pi)', version: '0.1.0' },
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {}, delete: {} } },
      authMethods: [],
    };
  }
  if (!initialized) throw new ProtocolError('Initialize first', -32600);
  if (method === 'session/new') {
    const intent = JSON.parse(run('new', '--github', repository, '--harness', 'pi', '--interface', 'rpc', '--defer'));
    validateId(intent.session_id);
    if (intent.harness !== 'pi' || intent.interface !== 'rpc' || intent.model_id !== model || sessions.has(intent.session_id)) {
      throw new ProtocolError('Unexpected deferred session', -32000);
    }
    sessions.set(intent.session_id, {});
    return { ...setup, sessionId: intent.session_id };
  }
  if (!method.startsWith('session/')) throw new ProtocolError('Method not found', -32601);
  const { sessionId } = params;
  validateId(sessionId);
  if (method === 'session/resume') {
    if (!sessions.has(sessionId)) sessions.set(sessionId, {});
    return setup;
  }
  const session = sessions.get(sessionId);
  if (!session) throw new ProtocolError('Open the session first');
  switch (method) {
    case 'session/set_model':
      if (params.modelId !== model) throw new ProtocolError('Model is fixed by the appliance');
      return {};
    case 'session/set_config_option':
      if (params.configId !== 'model' || params.value !== model) throw new ProtocolError('Unsupported option');
      return { configOptions };
    case 'session/cancel':
      session.active?.cancel.abort();
      return {};
    case 'session/close':
      if (session.active) {
        session.active.cancel.abort();
        await session.active.result;
      }
      sessions.delete(sessionId);
      return {};
    case 'session/delete':
      if (session.active) throw new ProtocolError('Session is busy');
      run('discard', sessionId);
      sessions.delete(sessionId);
      return {};
    case 'session/prompt': {
      if (!interactive) throw new ProtocolError('Only interactive T3 threads may prompt hosted Pi');
      if (session.active) throw new ProtocolError('Prompt already in progress');
      const blocks = params.prompt;
      if (!Array.isArray(blocks)) throw new ProtocolError('Only text prompts are supported');
      const command = previewCommand(blocks);
      if (!blocks.every(part => part?.type === 'text' && typeof part.text === 'string')) {
        throw new ProtocolError('Only text prompts are supported');
      }
      const cancel = new AbortController();
      const update = event => send({ method: 'session/update', params: { sessionId, update: event } });
      let result;
      if (command) {
        result = runPreview(config, sessionId, command, update, cancel.signal, disconnect.signal);
      } else {
        const message = hostedPrompt(blocks);
        if (!message.trim()) throw new ProtocolError('Empty prompt');
        result = prompt(config, sessionId, message, update, cancel.signal, disconnect.signal);
      }
      session.active = { cancel, result };
      try {
        return await result;
      } finally {
        delete session.active;
      }
    }
    default:
      throw new ProtocolError('Method not found', -32601);
  }
}

async function dispatch(request) {
  const { id, method, params = {} } = request ?? {};
  const validId = typeof id === 'string' || Number.isSafeInteger(id);
  if (request?.jsonrpc !== '2.0' || typeof method !== 'string' || (id !== undefined && !validId)) {
    send({ id: null, error: { code: -32600, message: 'Invalid request' } });
    return;
  }
  if (!validId && method !== 'session/cancel') return;
  try {
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new ProtocolError('Invalid parameters');
    const result = await invoke(method, params);
    if (validId) send({ id, result });
  } catch (error) {
    const { code, message } = error instanceof ProtocolError ? error : new ProtocolError('Agent Plane operation failed', -32000);
    if (validId) send({ id, error: { code, message } });
  }
}

function shutdown() {
  disconnect.abort();
  process.stdin.destroy();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.stdout.on('error', shutdown);
try {
  for await (const request of records(process.stdin)) void dispatch(request);
} catch (error) {
  if (!disconnect.signal.aborted) {
    send({ id: null, error: { code: -32700, message: 'Invalid ACP input' } });
    process.exitCode = 1;
  }
} finally {
  shutdown();
}
