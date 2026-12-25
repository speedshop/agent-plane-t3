import { createPrivateKey, randomBytes, randomUUID, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { presentBackendError } from './errors.mjs';
import { validateImageDataUri, validateInlineHtml } from './html_sanitize.mjs';
import { diffCumulativeUsage, recordUsageTurn, syncSessionUsageCalls } from './usage-log.mjs';
import { ProtocolError } from './wire.mjs';

const HARNESS_INTERFACES = {
  pi: 'rpc',
  claude: 'stream-json',
  codex: 'rpc',
  agy: 'rpc',
};

const POLL_INTERVAL_MS = 50;

const TOOL_KINDS = new Map([
  ['bash', 'execute'],
  ['shell', 'execute'],
  ['exec', 'execute'],
  ['edit', 'edit'],
  ['write', 'edit'],
  ['patch', 'edit'],
  ['read', 'read'],
  ['grep', 'search'],
  ['glob', 'search'],
  ['search', 'search'],
  ['html_preview', 'other'],
  ['html_render', 'other'],
]);

function canonicalToolName(rawName) {
  const name = String(rawName ?? '').trim();
  const prefixed = /^(?:mcp__)?[A-Za-z0-9_-]+__([A-Za-z0-9_.-]+)$/.exec(name);
  return prefixed ? prefixed[1] : name;
}

function isHtmlTool(rawName) {
  const canonical = canonicalToolName(rawName);
  return canonical === 'html_preview' || canonical === 'html_render';
}

const PLAN_TOOL_NAMES = new Set(['update_steps', 'todowrite', 'todo_write', 'update_plan']);

function normalizePlanStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/-/g, '_');
  if (s === 'done' || s === 'completed' || s === 'complete' || s === 'finished') return 'completed';
  if (s === 'in_progress' || s === 'running' || s === 'active' || s === 'working') return 'in_progress';
  return 'pending';
}

function normalizePlanPriority(raw) {
  const p = String(raw ?? '').trim().toLowerCase();
  if (p === 'high' || p === 'medium' || p === 'low') return p;
  return 'medium';
}

export function extractPlanEntries(toolName, rawInput) {
  const normalized = canonicalToolName(toolName).toLowerCase();
  if (!PLAN_TOOL_NAMES.has(normalized) || !rawInput || typeof rawInput !== 'object') {
    return [];
  }
  const list = Array.isArray(rawInput.steps)
    ? rawInput.steps
    : (Array.isArray(rawInput.todos)
      ? rawInput.todos
      : (Array.isArray(rawInput.plan) ? rawInput.plan : []));
  const entries = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const content = String(item.content ?? item.title ?? item.step ?? item.description ?? '').trim();
    if (!content) continue;
    entries.push({
      content,
      status: normalizePlanStatus(item.status),
      priority: normalizePlanPriority(item.priority),
    });
  }
  return entries;
}

const REQUEST_TIMEOUT_MS = 15_000;
const WAKE_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 600_000;
const LIVENESS_CHECK_TIMEOUT_MS = 5_000;
const ACTIVE_INVOCATION_STATUSES = new Set(['running', 'queued', 'needs_input', 'needs_approval']);
const WAITING_INVOCATION_STATUSES = new Set(['needs_input', 'needs_approval']);
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const DEFAULT_RETRY_WINDOW_MS = 30_000;
const RETRY_BASE_MS = 200;
const RETRY_MAX_MS = 2_000;
const DEFAULT_STREAM_RECONNECT_WINDOW_MS = 45_000;
const STREAM_RECONNECT_BASE_MS = 250;
const STREAM_RECONNECT_MAX_MS = 2_000;
const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALL_TRANSIENT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ERR_STREAM_PREMATURE_CLOSE',
]);
const TRANSIENT_ERROR_MESSAGES = [
  'socket hang up',
  'premature close',
];
const CANCELLED = { stopReason: 'cancelled' };

function resolveWindowMs(configValue, envName, fallbackMs) {
  if (typeof configValue === 'number' && Number.isFinite(configValue) && configValue >= 0) {
    return configValue;
  }
  const raw = process.env[envName];
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return fallbackMs;
}

function collectErrorCodes(err, seen = new Set()) {
  const codes = new Set();
  if (!err || typeof err !== 'object' || seen.has(err)) return codes;
  seen.add(err);
  if (typeof err.code === 'string') codes.add(err.code);
  if (err.cause) {
    for (const c of collectErrorCodes(err.cause, seen)) codes.add(c);
  }
  if (Array.isArray(err.errors)) {
    for (const sub of err.errors) {
      for (const c of collectErrorCodes(sub, seen)) codes.add(c);
    }
  }
  return codes;
}

function collectErrorMessages(err, seen = new Set()) {
  const messages = [];
  if (!err || typeof err !== 'object' || seen.has(err)) return messages;
  seen.add(err);
  if (typeof err.message === 'string' && err.message) messages.push(err.message);
  if (err.cause) messages.push(...collectErrorMessages(err.cause, seen));
  if (Array.isArray(err.errors)) {
    for (const sub of err.errors) messages.push(...collectErrorMessages(sub, seen));
  }
  return messages;
}

function isTransientTransportError(err, { allowMidFlight = true } = {}) {
  if (!err) return false;
  const codes = collectErrorCodes(err);
  if (codes.has('ECONNREFUSED')) return true;
  if (!allowMidFlight) return false;
  for (const code of codes) {
    if (ALL_TRANSIENT_ERROR_CODES.has(code)) return true;
  }
  const messages = collectErrorMessages(err);
  for (const msg of messages) {
    const lower = msg.toLowerCase();
    if (TRANSIENT_ERROR_MESSAGES.some(pattern => lower.includes(pattern))) {
      return true;
    }
  }
  return false;
}

function isTransientStreamError(err) {
  if (!err || err.terminal) return false;
  if (typeof err.statusCode === 'number' && TRANSIENT_HTTP_STATUSES.has(err.statusCode)) {
    return true;
  }
  if (isTransientTransportError(err, { allowMidFlight: true })) {
    return true;
  }
  const messages = collectErrorMessages(err);
  for (const msg of messages) {
    if (msg.includes('Lost Dispatcher event stream')) {
      return true;
    }
  }
  return false;
}

function failed(message) {
  return new ProtocolError(message, -32000);
}

function textBlock(text) {
  return { type: 'text', text };
}

export function readOperatorToken(home) {
  if (!home) return undefined;
  const tokenPath = join(home, 'operator.token');
  if (!existsSync(tokenPath)) return undefined;
  const token = readFileSync(tokenPath, 'utf8').trim();
  return token || undefined;
}

export function readOperatorPrivateKey(home) {
  if (!home) return undefined;
  const keyPath = join(home, 'operator-private.pem');
  if (!existsSync(keyPath)) return undefined;
  try {
    return createPrivateKey(readFileSync(keyPath, 'utf8'));
  } catch {
    return undefined;
  }
}

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

export function signOperatorJws(claims, privateKey, type) {
  const header = base64url(JSON.stringify({ alg: 'EdDSA', typ: type }));
  const payload = base64url(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;
  const sig = sign(null, Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url');
  return `${signingInput}.${sig}`;
}

export function parseDispatcherUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const value = rawUrl.trim();
  if (value.startsWith('unix://')) {
    const socketPath = value.slice('unix://'.length);
    if (!socketPath.startsWith('/')) throw new ProtocolError('Invalid unix:// dispatcher_url');
    return { transport: 'unix', socketPath, basePath: '' };
  }
  if (value.startsWith('unix:')) {
    const socketPath = value.slice('unix:'.length);
    if (!socketPath.startsWith('/')) throw new ProtocolError('Invalid unix: dispatcher_url');
    return { transport: 'unix', socketPath, basePath: '' };
  }
  const parsed = URL.parse(value);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new ProtocolError('dispatcher_url must use unix://, http://, or https://');
  }
  return {
    transport: parsed.protocol === 'https:' ? 'https' : 'http',
    hostname: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
    basePath: parsed.pathname.replace(/\/+$/, ''),
  };
}

function requestOptions(target, method, path, headers) {
  const fullPath = `${target.basePath}${path}`;
  if (target.transport === 'unix') {
    return { socketPath: target.socketPath, method, path: fullPath, headers };
  }
  return {
    hostname: target.hostname,
    port: target.port,
    method,
    path: fullPath,
    headers,
  };
}

function httpModule(target) {
  return target.transport === 'https' ? https : http;
}

function requestJsonOnce(target, method, path, headers, payload, { signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? failed('Request aborted'));
    const req = httpModule(target).request(requestOptions(target, method, path, headers), res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_JSON_BYTES) {
          req.destroy(failed('Dispatcher response exceeded size limit'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const text = Buffer.concat(chunks, total).toString('utf8');
        let json = null;
        if (text.trim()) {
          try {
            json = JSON.parse(text);
          } catch {
            json = { raw: text };
          }
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: json });
      });
      res.on('error', err => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
    });

    const onAbort = () => {
      req.destroy(signal.reason ?? failed('Request aborted'));
    };
    const timer = setTimeout(() => {
      req.destroy(failed('Dispatcher request timed out'));
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', err => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export async function requestJson(config, method, path, body, { signal, timeoutMs = REQUEST_TIMEOUT_MS, retryWindowMs } = {}) {
  const target = parseDispatcherUrl(config.dispatcherUrl);
  if (!target) throw failed('Dispatcher URL is not configured');

  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
  const headers = { Accept: 'application/json' };
  if (config.token) headers.Authorization = `Bearer ${config.token}`;
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(payload.length);
  }

  const effectiveRetryWindowMs = resolveWindowMs(
    retryWindowMs ?? config.retryWindowMs,
    'AP_T3_RETRY_WINDOW_MS',
    DEFAULT_RETRY_WINDOW_MS,
  );
  const isSafeMethod = SAFE_HTTP_METHODS.has(String(method).toUpperCase());
  const deadline = Date.now() + effectiveRetryWindowMs;
  let attempt = 0;

  while (true) {
    if (signal?.aborted) throw signal.reason ?? failed('Request aborted');
    try {
      const res = await requestJsonOnce(target, method, path, headers, payload, { signal, timeoutMs });
      if (!TRANSIENT_HTTP_STATUSES.has(res.status)) {
        return res;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0 || signal?.aborted) {
        return res;
      }
      const delay = Math.min(RETRY_BASE_MS * (2 ** attempt), RETRY_MAX_MS, remaining);
      attempt += 1;
      await sleep(delay, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      if (!isTransientTransportError(err, { allowMidFlight: isSafeMethod })) {
        throw err;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw err;
      }
      const delay = Math.min(RETRY_BASE_MS * (2 ** attempt), RETRY_MAX_MS, remaining);
      attempt += 1;
      await sleep(delay, signal);
    }
  }
}

function normalizeModelEntry(entry) {
  if (typeof entry === 'string' && entry.trim()) {
    const modelId = entry.trim();
    return { modelId, name: modelId, thinkingLevels: [], defaultThinkingLevel: undefined };
  }
  if (!entry || typeof entry !== 'object') return null;
  const modelId = entry.id ?? entry.model_id ?? entry.modelId;
  if (typeof modelId !== 'string' || !modelId.trim()) return null;
  const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : modelId.trim();
  const rawLevels = entry.thinking_levels ?? entry.thinkingLevels ?? [];
  const thinkingLevels = Array.isArray(rawLevels)
    ? rawLevels.filter(level => typeof level === 'string' && level.trim()).map(level => level.trim())
    : [];
  const rawDefault = entry.default_thinking_level ?? entry.defaultThinkingLevel;
  const defaultThinkingLevel = typeof rawDefault === 'string' && thinkingLevels.includes(rawDefault)
    ? rawDefault
    : thinkingLevels[0];
  return { modelId: modelId.trim(), name, thinkingLevels, defaultThinkingLevel };
}

export async function discoverModels(config, harness, { repository, project, template, signal } = {}) {
  const params = new URLSearchParams({ harness });
  if (repository) params.set('repository', repository);
  if (project) params.set('project', project);
  if (template) params.set('template', template);
  const res = await requestJson(config, 'GET', `/v1/models?${params.toString()}`, undefined, {
    signal,
    timeoutMs: 5_000,
    retryWindowMs: Math.min(config.retryWindowMs ?? 2_000, 2_000),
  });
  if (res.status < 200 || res.status >= 300) {
    const message = presentBackendError(res.body?.error ?? res.body?.message, {
      reason: res.body?.reason,
      status: res.status,
      repository,
      project,
      template,
      harness,
    });
    const code = res.status === 400 || res.status === 403 || res.status === 422 ? -32602 : -32000;
    const err = new ProtocolError(message, code);
    err.statusCode = res.status;
    throw err;
  }
  const list = Array.isArray(res.body) ? res.body : (Array.isArray(res.body?.models) ? res.body.models : []);
  const models = list.map(normalizeModelEntry).filter(Boolean);
  const requestedDefault = res.body?.default?.model ?? res.body?.default_model ?? res.body?.defaultModel;
  const requestedDefaultThinking = res.body?.default?.thinking_level ?? res.body?.default_thinking_level;
  const defaultModelId = models.some(m => m.modelId === requestedDefault)
    ? requestedDefault
    : models[0]?.modelId;
  if (defaultModelId && typeof requestedDefaultThinking === 'string') {
    const def = models.find(m => m.modelId === defaultModelId);
    if (def && def.thinkingLevels.includes(requestedDefaultThinking)) {
      def.defaultThinkingLevel = requestedDefaultThinking;
    }
  }
  const rawSkills = Array.isArray(res.body?.skills) ? res.body.skills : [];
  const skills = rawSkills
    .filter(s => s && typeof s === 'object' && typeof s.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s.name.trim()))
    .map(s => ({
      name: s.name.trim(),
      description: typeof s.description === 'string' ? s.description.trim() : '',
    }));
  return {
    models,
    defaultModelId,
    skills,
    project: typeof res.body?.project === 'string' && res.body.project.trim() ? res.body.project.trim() : undefined,
    compartment: typeof res.body?.compartment === 'string' && res.body.compartment.trim() ? res.body.compartment.trim() : undefined,
    template: typeof res.body?.template === 'string' && res.body.template.trim() ? res.body.template.trim() : undefined,
    policyRevision: typeof res.body?.policy_revision === 'string' && res.body.policy_revision.trim() ? res.body.policy_revision.trim() : undefined,
  };
}

export async function validateModelSelection(config, { harness, model, thinkingLevel, repository, project, template, signal }) {
  const payload = { harness, model };
  if (thinkingLevel !== undefined && thinkingLevel !== null && thinkingLevel !== '') {
    payload.thinking_level = thinkingLevel;
  }
  if (repository) payload.repository = repository;
  if (project) payload.project = project;
  if (template) payload.template = template;

  const res = await requestJson(config, 'POST', '/v1/models/validate', payload, { signal });
  if (res.status >= 200 && res.status < 300 && res.body?.valid !== false) {
    return {
      valid: true,
      model: res.body?.model ?? model,
      thinkingLevel: res.body?.thinking_level ?? thinkingLevel,
      project: typeof res.body?.project === 'string' && res.body.project.trim() ? res.body.project.trim() : undefined,
      compartment: typeof res.body?.compartment === 'string' && res.body.compartment.trim() ? res.body.compartment.trim() : undefined,
      template: typeof res.body?.template === 'string' && res.body.template.trim() ? res.body.template.trim() : undefined,
      policyRevision: typeof res.body?.policy_revision === 'string' && res.body.policy_revision.trim() ? res.body.policy_revision.trim() : undefined,
    };
  }
  const message = presentBackendError(res.body?.error ?? res.body?.message, {
    reason: res.body?.reason,
    status: res.status,
    repository,
    project,
    template,
    harness,
    model,
  });
  const code = res.status >= 500 ? -32000 : -32602;
  throw new ProtocolError(message, code);
}

function buildSignedLaunch(config, {
  sessionId,
  project,
  repository,
  compartment,
  policyRevision,
  harness,
  model,
  thinkingLevel,
  template,
  resumeFrom = null,
  handoff = false,
  workspaceSeconds,
}) {
  const effectiveCompartment = compartment ?? config.compartment;
  const effectivePolicyRevision = policyRevision ?? config.policyRevision;
  if (!config.operatorKey || !config.brokerId || !effectiveCompartment || !effectivePolicyRevision) {
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  const effectiveProject = project ?? repository ?? config.project ?? config.repository;
  const effectiveRepository = repository ?? effectiveProject;
  const leaseSeconds = Number(process.env.AP_LEASE_SECONDS) || 3600;
  const effectiveWorkspaceSeconds = typeof workspaceSeconds === 'number' && Number.isInteger(workspaceSeconds) && workspaceSeconds > 0
    ? workspaceSeconds
    : leaseSeconds;
  const claims = {
    aud: config.brokerId,
    compartment: effectiveCompartment,
    exp: now + 300,
    harness,
    iat: now,
    interface: HARNESS_INTERFACES[harness] ?? 'rpc',
    jti: randomBytes(16).toString('hex'),
    lease_seconds: leaseSeconds,
    model_id: model,
    policy_revision: effectivePolicyRevision,
    project: effectiveProject,
    repository: effectiveRepository,
    resume_from: resumeFrom,
    sandbox_id: null,
    session_id: sessionId ?? randomBytes(16).toString('hex'),
    workspace_seconds: effectiveWorkspaceSeconds,
  };
  if (handoff) claims.handoff = true;
  if (template) claims.template = template;
  if (thinkingLevel) claims.thinking_level = thinkingLevel;
  return signOperatorJws(claims, config.operatorKey, 'ap-host+jwt');
}

export async function createSession(config, { sessionId, project, repository, compartment, policyRevision, harness, model, thinkingLevel, template, signal }) {
  let payload;
  const signed = buildSignedLaunch(config, {
    sessionId,
    project,
    repository,
    compartment,
    policyRevision,
    harness,
    model,
    thinkingLevel,
    template,
    resumeFrom: null,
  });
  if (signed) {
    payload = { launch: signed };
  } else {
    payload = { harness, model_id: model, interface: 'gui' };
    if (sessionId) payload.session_id = sessionId;
    if (repository) payload.repository = repository;
    if (project) payload.project = project;
    if (template) payload.template = template;
    if (thinkingLevel) payload.thinking_level = thinkingLevel;
  }
  const res = await requestJson(config, 'POST', '/v1/sessions', payload, { signal });
  if (res.status < 200 || res.status >= 300 || !res.body?.session_id) {
    const message = presentBackendError(res.body?.error ?? res.body?.message, {
      reason: res.body?.reason,
      status: res.status,
      repository,
      project,
      template,
      harness,
      model,
    });
    throw new ProtocolError(message, res.status === 400 || res.status === 403 || res.status === 422 ? -32602 : -32000);
  }
  return res.body;
}

async function suspendSessionIfRunning(
  config,
  sessionId,
  { harnessId, project, repository, compartment, policyRevision, signal } = {},
) {
  const effectiveCompartment = compartment ?? config.compartment;
  const effectivePolicyRevision = policyRevision ?? config.policyRevision;
  if (!config.operatorKey || !config.brokerId || !effectiveCompartment || !effectivePolicyRevision || !harnessId) {
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  const effectiveProject = project ?? repository ?? config.project ?? config.repository;
  const effectiveRepository = repository ?? effectiveProject;
  const claims = {
    aud: config.brokerId,
    compartment: effectiveCompartment,
    exp: now + 60,
    iat: now,
    policy_revision: effectivePolicyRevision,
    project: effectiveProject,
    repository: effectiveRepository,
    session_id: sessionId,
    sub: harnessId,
  };
  const launch = signOperatorJws(claims, config.operatorKey, 'ap-host-suspend+jwt');
  const res = await requestJson(config, 'POST', `/v1/sessions/${sessionId}/suspend`, { launch }, { signal });
  if ((res.status >= 200 && res.status < 300) || res.status === 404) {
    return res.body ?? {};
  }
  if (res.status === 409) {
    return null;
  }
  throw failed(`Failed to suspend session (HTTP ${res.status})`);
}

export async function deleteSession(config, sessionId, options = {}) {
  const suspended = await suspendSessionIfRunning(config, sessionId, options);
  if (suspended !== null) {
    return suspended;
  }
  const res = await requestJson(config, 'DELETE', `/v1/sessions/${sessionId}`, undefined, { signal: options.signal });
  if (res.status < 200 || (res.status >= 300 && res.status !== 404)) {
    throw failed(`Failed to delete session (HTTP ${res.status})`);
  }
  return res.body ?? {};
}

export async function handoffSession(
  config,
  sessionId,
  {
    targetHarness,
    model,
    thinkingLevel,
    confirmBrokerClosure,
    repository,
    project,
    compartment,
    policyRevision,
    template,
    resumeFrom,
    workspaceSeconds,
    signal,
  } = {},
) {
  const payload = { target_harness: targetHarness };
  if (model) payload.model = model;
  if (thinkingLevel) payload.thinking_level = thinkingLevel;
  if (typeof confirmBrokerClosure === 'boolean') {
    payload.confirm_broker_closure = confirmBrokerClosure;
  }
  if (config.operatorKey && config.brokerId) {
    const live = await getSession(config, sessionId, { signal }).catch(() => null);
    const effectiveResumeFrom = live?.harness_id ?? resumeFrom ?? null;
    if (effectiveResumeFrom) {
      const signed = buildSignedLaunch(config, {
        sessionId,
        project: live?.project ?? project,
        repository: live?.repository ?? repository,
        compartment: live?.compartment ?? compartment,
        policyRevision: live?.policy_revision ?? policyRevision,
        harness: targetHarness,
        model: model ?? live?.model_id,
        thinkingLevel,
        template: live?.template ?? template,
        resumeFrom: effectiveResumeFrom,
        handoff: true,
        workspaceSeconds: live?.workspace_seconds ?? workspaceSeconds,
      });
      if (signed) payload.launch = signed;
    }
  }
  const res = await requestJson(config, 'POST', `/v1/sessions/${sessionId}/handoff`, payload, { signal });
  if (res.status < 200 || res.status >= 300 || !res.body?.session_id) {
    const message = presentBackendError(res.body?.error ?? res.body?.message, {
      reason: res.body?.reason,
      status: res.status,
      repository,
      project,
      template,
      harness: targetHarness,
      model,
    });
    const code = res.status === 400 || res.status === 403 || res.status === 404 || res.status === 422 ? -32602 : -32000;
    const err = new ProtocolError(message, code);
    err.statusCode = res.status;
    throw err;
  }
  return res.body;
}

export async function forkSession(
  config,
  sessionId,
  { harness, model, thinkingLevel, repository, project, compartment, policyRevision, template, signal } = {},
) {
  const payload = {};
  if (harness) payload.harness = harness;
  if (model) payload.model = model;
  if (thinkingLevel) payload.thinking_level = thinkingLevel;
  const signed = buildSignedLaunch(config, {
    sessionId: randomBytes(16).toString('hex'),
    project,
    repository,
    compartment,
    policyRevision,
    harness,
    model,
    thinkingLevel,
    template,
    resumeFrom: null,
  });
  if (signed) payload.launch = signed;
  const res = await requestJson(config, 'POST', `/v1/sessions/${sessionId}/fork`, payload, { signal });
  if (res.status < 200 || res.status >= 300 || !res.body?.session_id) {
    const message = presentBackendError(res.body?.error ?? res.body?.message, {
      reason: res.body?.reason,
      status: res.status,
      repository,
      project,
      template,
      harness,
      model,
    });
    const code = res.status === 400 || res.status === 403 || res.status === 404 || res.status === 422 ? -32602 : -32000;
    const err = new ProtocolError(message, code);
    err.statusCode = res.status;
    throw err;
  }
  return res.body;
}

export function shouldExtendIdleWatchdog({ invocationStatus, openToolCount = 0, pendingClientToolCount = 0 } = {}) {
  const status = typeof invocationStatus === 'string' ? invocationStatus.trim().toLowerCase() : '';
  if (!ACTIVE_INVOCATION_STATUSES.has(status)) return false;
  if (WAITING_INVOCATION_STATUSES.has(status)) return true;
  return openToolCount > 0 || pendingClientToolCount > 0;
}

export async function inspectInvocationStatus(config, sessionId, invocationId, { signal, timeoutMs = LIVENESS_CHECK_TIMEOUT_MS } = {}) {
  try {
    const res = await requestJson(config, 'GET', `/v1/sessions/${sessionId}/invocations`, undefined, {
      signal,
      timeoutMs,
      retryWindowMs: 0,
    });
    if (res.status < 200 || res.status >= 300) return null;
    const list = Array.isArray(res.body)
      ? res.body
      : (Array.isArray(res.body?.invocations) ? res.body.invocations : []);
    const match = list.find(inv => (inv?.invocation_id ?? inv?.id) === invocationId);
    if (!match || typeof match.status !== 'string') return null;
    const status = match.status.trim().toLowerCase();
    return status || null;
  } catch {
    return null;
  }
}

export async function cancelActiveInvocations(config, sessionId, { signal } = {}) {
  const res = await requestJson(config, 'GET', `/v1/sessions/${sessionId}/invocations`, undefined, { signal });
  if (res.status < 200 || res.status >= 300) return [];
  const list = Array.isArray(res.body)
    ? res.body
    : (Array.isArray(res.body?.invocations) ? res.body.invocations : []);
  const cancelled = [];
  for (const inv of list) {
    const invId = inv?.invocation_id ?? inv?.id;
    const status = String(inv?.status ?? '').toLowerCase();
    if (typeof invId !== 'string' || !invId) continue;
    if (!ACTIVE_INVOCATION_STATUSES.has(status)) continue;
    const cancelRes = await requestJson(
      config,
      'POST',
      `/v1/sessions/${sessionId}/invocations/${invId}/cancel`,
      {},
      { signal },
    ).catch(() => null);
    if (cancelRes && cancelRes.status >= 200 && cancelRes.status < 300) {
      cancelled.push(invId);
    }
  }
  return cancelled;
}

export async function uploadAttachment(config, sessionId, dataUri, filename, { signal } = {}) {
  const validated = validateImageDataUri(dataUri);
  const payload = { data_uri: validated.dataUri };
  if (filename) payload.filename = filename;
  const res = await requestJson(config, 'POST', `/v1/sessions/${sessionId}/attachments`, payload, { signal });
  if (res.status < 200 || res.status >= 300) {
    const reason = res.body?.reason ?? res.body?.error ?? res.body?.message ?? `Attachment upload failed (HTTP ${res.status})`;
    throw new ProtocolError(String(reason), res.status === 400 || res.status === 422 ? -32602 : -32000);
  }
  const attachmentId = res.body?.attachment_id ?? res.body?.id ?? res.body?.sha256;
  if (typeof attachmentId !== 'string' || !attachmentId) {
    throw failed('Dispatcher did not return an attachment_id');
  }
  return {
    attachmentId,
    mediaType: res.body?.media_type ?? validated.mediaType,
    sha256: res.body?.sha256,
    byteSize: res.body?.byte_size,
    filename: res.body?.filename ?? filename,
  };
}

export async function getUsage(config, sessionId, { signal } = {}) {
  const res = await requestJson(config, 'GET', `/v1/sessions/${sessionId}/usage`, undefined, { signal });
  if (res.status < 200 || res.status >= 300) {
    throw failed(`Failed to fetch session usage (HTTP ${res.status})`);
  }
  return res.body ?? {};
}

export async function getUsageCalls(config, sessionId, { afterNumber = 0, signal } = {}) {
  const suffix = afterNumber > 0 ? `?after_number=${Math.trunc(afterNumber)}` : '';
  const res = await requestJson(config, 'GET', `/v1/sessions/${sessionId}/usage/calls${suffix}`, undefined, { signal });
  if (res.status < 200 || res.status >= 300) {
    throw failed(`Failed to fetch session usage calls (HTTP ${res.status})`);
  }
  return Array.isArray(res.body?.calls) ? res.body.calls : [];
}

export async function listSessions(config, { signal } = {}) {
  const res = await requestJson(config, 'GET', '/v1/sessions', undefined, { signal });
  if (res.status < 200 || res.status >= 300) {
    throw failed(`Failed to list sessions (HTTP ${res.status})`);
  }
  if (Array.isArray(res.body?.sessions)) return res.body.sessions;
  if (Array.isArray(res.body)) return res.body;
  return [];
}

export async function getSession(config, sessionId, { signal } = {}) {
  const res = await requestJson(config, 'GET', `/v1/sessions/${sessionId}`, undefined, { signal });
  if (res.status === 404) return null;
  if (res.status < 200 || res.status >= 300) {
    throw failed(`Failed to inspect session (HTTP ${res.status})`);
  }
  return res.body ?? null;
}

export async function* transcriptMessages(config, sessionId, { signal } = {}) {
  let after = -1;
  for (;;) {
    const params = new URLSearchParams({ view: 'messages' });
    if (after >= 0) params.set('after', String(after));
    const res = await requestJson(config, 'GET', `/v1/sessions/${sessionId}/transcript?${params}`, undefined, { signal });
    if (res.status === 404 && after === -1) return;
    if (res.status !== 200 || !Array.isArray(res.body?.entries)) {
      throw failed(`Failed to fetch transcript (HTTP ${res.status})`);
    }
    yield* res.body.entries;
    const next = res.body.next_after;
    if (next == null) return;
    if (!Number.isSafeInteger(next) || next <= after) throw failed('Invalid transcript cursor');
    after = next;
  }
}

export async function cancelInvocation(config, sessionId, invocationId) {
  try {
    await requestJson(config, 'POST', `/v1/sessions/${sessionId}/invocations/${encodeURIComponent(invocationId)}/cancel`, {});
  } catch {
  }
}

export async function completeClientTool(config, sessionId, callId, { result, error } = {}) {
  const payload = error !== undefined ? { error: String(error) } : { result: result ?? {} };
  try {
    await requestJson(
      config,
      'POST',
      `/v1/sessions/${sessionId}/client_tools/${encodeURIComponent(callId)}`,
      payload,
      { retryWindowMs: 2_000 },
    );
  } catch (err) {
    process.stderr.write(`[ap-t3] completeClientTool(${callId}) failed: ${err?.message ?? err}\n`);
  }
}

const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000;

function emitUsageUpdate(rawUsage, update) {
  if (!rawUsage || typeof rawUsage !== 'object') return false;

  const inputTokens = Number(rawUsage.input_tokens ?? rawUsage.inputTokens ?? 0);
  const outputTokens = Number(rawUsage.output_tokens ?? rawUsage.outputTokens ?? 0);
  const cacheReadTokens = Number(
    rawUsage.cache_read_tokens ??
      rawUsage.cacheReadTokens ??
      rawUsage.cached_input_tokens ??
      rawUsage.cachedInputTokens ??
      rawUsage.cache_read_input_tokens ??
      0,
  );
  const explicitUsed = rawUsage.used ?? rawUsage.context_tokens ?? rawUsage.total_tokens ?? rawUsage.totalTokens;
  const computedTotal = inputTokens + outputTokens + cacheReadTokens;
  const used = Number.isFinite(Number(explicitUsed)) && Number(explicitUsed) > 0
    ? Math.trunc(Number(explicitUsed))
    : Math.trunc(computedTotal);

  let cost = null;
  if (rawUsage.cost && typeof rawUsage.cost === 'object' && typeof rawUsage.cost.amount === 'number') {
    cost = { amount: rawUsage.cost.amount, currency: String(rawUsage.cost.currency ?? 'USD') };
  } else if (typeof rawUsage.cost_usd === 'number' && Number.isFinite(rawUsage.cost_usd)) {
    cost = { amount: rawUsage.cost_usd, currency: 'USD' };
  } else if (typeof rawUsage.cost_usd_micros === 'number' && Number.isFinite(rawUsage.cost_usd_micros)) {
    cost = { amount: rawUsage.cost_usd_micros / 1_000_000, currency: 'USD' };
  }

  const hasPositiveCost = cost !== null && cost.amount > 0;
  if (used <= 0 && !hasPositiveCost) return false;

  const rawSize = Number(rawUsage.size ?? rawUsage.context_window ?? rawUsage.contextWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS);
  const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.trunc(rawSize) : DEFAULT_CONTEXT_WINDOW_TOKENS;

  const payload = {
    sessionUpdate: 'usage_update',
    used,
    size,
  };
  if (cost) payload.cost = cost;
  if (computedTotal > 0) {
    payload.usage = {
      inputTokens: Math.trunc(inputTokens),
      outputTokens: Math.trunc(outputTokens),
      cacheReadTokens: Math.trunc(cacheReadTokens),
      totalTokens: Math.trunc(computedTotal),
    };
  }
  update(payload);
  return payload.usage ?? true;
}

async function* readEventStream(res, { onActivity } = {}) {
  const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
  const decoder = new TextDecoder('utf-8', { fatal: false });

  if (contentType.includes('application/json') && !contentType.includes('ndjson')) {
    const chunks = [];
    for await (const chunk of res) {
      onActivity?.();
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const events = Array.isArray(body) ? body : (Array.isArray(body?.events) ? body.events : [body]);
    for (const event of events) yield event;
    return;
  }

  let buffer = '';
  let sseEventName = null;
  let sseDataLines = [];
  const isSse = contentType.includes('text/event-stream');

  for await (const chunk of res) {
    onActivity?.();
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);

      if (isSse) {
        if (line === '') {
          if (sseDataLines.length > 0) {
            const rawData = sseDataLines.join('\n');
            sseDataLines = [];
            const eventType = sseEventName;
            sseEventName = null;
            if (rawData === '[DONE]') continue;
            const parsed = JSON.parse(rawData);
            if (eventType && typeof parsed === 'object' && parsed && !parsed.type) {
              parsed.type = eventType;
            }
            yield parsed;
          } else {
            sseEventName = null;
          }
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          sseEventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          sseDataLines.push(line.slice(5).trimStart());
        }
      } else {
        const trimmed = line.trim();
        if (!trimmed) continue;
        yield JSON.parse(trimmed);
      }
    }
  }

  buffer += decoder.decode();
  if (isSse && sseDataLines.length > 0) {
    const rawData = sseDataLines.join('\n');
    if (rawData !== '[DONE]') {
      const parsed = JSON.parse(rawData);
      if (sseEventName && typeof parsed === 'object' && parsed && !parsed.type) {
        parsed.type = sseEventName;
      }
      yield parsed;
    }
  } else if (!isSse && buffer.trim()) {
    yield JSON.parse(buffer.trim());
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? failed('Aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? failed('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function openEventStream(config, sessionId, invocationId, signal, afterSequence = 0, { clientMcp = false, clientId = null } = {}) {
  const target = parseDispatcherUrl(config.dispatcherUrl);
  if (!target) return Promise.reject(failed('Dispatcher URL is not configured'));

  const params = new URLSearchParams({ invocation_id: invocationId });
  if (afterSequence > 0) params.set('after', String(afterSequence));
  const path = `/v1/sessions/${sessionId}/events?${params.toString()}`;
  const headers = { Accept: 'text/event-stream, application/x-ndjson, application/json' };
  if (afterSequence > 0) headers['Last-Event-ID'] = String(afterSequence);
  if (config.token) headers.Authorization = `Bearer ${config.token}`;
  if (clientMcp) {
    headers['X-Agent-Plane-Client-Mcp'] = '1';
    if (clientId) headers['X-Agent-Plane-Client-Id'] = String(clientId);
  }

  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? failed('Stream aborted'));
    const req = httpModule(target).request(requestOptions(target, 'GET', path, headers), res => {
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        signal.removeEventListener('abort', onAbort);
        res.resume();
        const err = failed(`Dispatcher event stream failed (HTTP ${res.statusCode})`);
        err.statusCode = res.statusCode ?? 0;
        reject(err);
        return;
      }
      res.once('close', () => signal.removeEventListener('abort', onAbort));
      resolve({ req, res });
    });
    const onAbort = () => req.destroy(signal.reason ?? failed('Stream aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', err => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.once('close', () => signal.removeEventListener('abort', onAbort));
    req.end();
  });
}

function unwrapEvent(rawEvent) {
  if (!rawEvent || typeof rawEvent !== 'object') return rawEvent;
  if (rawEvent.payload && typeof rawEvent.payload === 'object' && !Array.isArray(rawEvent.payload)) {
    return { ...rawEvent.payload, ...rawEvent, payload: rawEvent.payload };
  }
  return rawEvent;
}

function normalizeToolResultContent(event) {
  const blocks = [];
  if (event.diff && typeof event.diff === 'object') {
    const path = String(event.diff.path ?? '');
    const oldText = typeof (event.diff.before ?? event.diff.old_text ?? event.diff.oldText) === 'string'
      ? (event.diff.before ?? event.diff.old_text ?? event.diff.oldText)
      : '';
    const newText = typeof (event.diff.after ?? event.diff.new_text ?? event.diff.newText) === 'string'
      ? (event.diff.after ?? event.diff.new_text ?? event.diff.newText)
      : '';
    if (path) {
      blocks.push({ type: 'diff', path, oldText, newText });
    }
  }
  if (Array.isArray(event.content)) {
    for (const part of event.content) {
      if (part && part.type === 'text' && typeof part.text === 'string') {
        blocks.push({ type: 'content', content: textBlock(part.text) });
      }
    }
    return blocks;
  }
  const text = event.output ?? event.text ?? event.result;
  if (typeof text === 'string' && text.length > 0) {
    blocks.push({ type: 'content', content: textBlock(text) });
  } else if (text && typeof text === 'object' && Array.isArray(text.content)) {
    for (const part of text.content) {
      if (part && part.type === 'text' && typeof part.text === 'string') {
        blocks.push({ type: 'content', content: textBlock(part.text) });
      }
    }
  }
  return blocks;
}

function tryParseJsonObject(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function takeClientToolResult(resultsByTool, toolName, event) {
  const key = canonicalToolName(toolName);
  if (!key) return undefined;
  const queue = resultsByTool.get(key);
  if (!queue || queue.length === 0) return undefined;

  let index = 0;
  if (queue.length > 1 && typeof event?.output === 'string') {
    const idMatch = /"attachmentId"\s*:\s*"([^"]+)"/.exec(event.output);
    if (idMatch?.[1]) {
      const matched = queue.findIndex(item => JSON.stringify(item).includes(idMatch[1]));
      if (matched !== -1) index = matched;
    }
  }
  const [matched] = queue.splice(index, 1);
  if (queue.length === 0) resultsByTool.delete(key);
  return matched;
}

export function normalizeToolResultRawOutput(event, { isError = false, clientToolResult = undefined } = {}) {
  if (clientToolResult !== undefined && !isError) {
    return clientToolResult;
  }
  if (event?.rawOutput !== undefined) {
    return event.rawOutput;
  }
  const raw = event?.output ?? event?.result ?? event?.text;
  if (typeof raw === 'string' && raw.length > 0) {
    if (isError) {
      return { isError: true, content: [{ type: 'text', text: raw }] };
    }
    return tryParseJsonObject(raw) ?? raw;
  }
  if (raw && typeof raw === 'object') {
    return isError && !Array.isArray(raw) && raw.isError !== true ? { ...raw, isError: true } : raw;
  }
  if (Array.isArray(event?.content) && event.content.length > 0) {
    return isError ? { isError: true, content: event.content } : { content: event.content };
  }
  return undefined;
}

export function createLifecycleActivity(update, { harness } = {}) {
  let bootCallId = null;
  let bootStartedAt = 0;
  let lastBootKey = null;
  let sandboxCallId = null;
  let sandboxStartedAt = 0;
  let lastSandboxKey = null;

  const formatElapsed = startedAt => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;

  const setBootPhase = (phase, title, { onlyIfOpen = false } = {}) => {
    if (!title) return;
    if (onlyIfOpen && !bootCallId) return;
    const key = `${phase}:${title}`;
    if (key === lastBootKey) return;
    lastBootKey = key;
    if (!bootCallId) {
      bootCallId = `ap:boot:${randomUUID()}`;
      bootStartedAt = Date.now();
      update({
        sessionUpdate: 'tool_call',
        toolCallId: bootCallId,
        title,
        kind: 'other',
        status: 'in_progress',
        rawInput: { phase, ...(harness ? { harness } : {}) },
      });
    } else {
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: bootCallId,
        title,
        status: 'in_progress',
      });
    }
  };

  const completeBoot = (ok = true, failureMessage = undefined) => {
    if (!bootCallId) return;
    const id = bootCallId;
    const elapsed = formatElapsed(bootStartedAt);
    bootCallId = null;
    lastBootKey = null;
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: id,
      status: ok ? 'completed' : 'failed',
      title: ok
        ? (harness ? `${harness} ready (${elapsed})` : `Session ready (${elapsed})`)
        : (failureMessage || 'Session startup failed'),
    });
  };

  const startSandbox = (phase, title) => {
    if (!title) return;
    const key = `${phase}:${title}`;
    if (key === lastSandboxKey && sandboxCallId) return;
    lastSandboxKey = key;
    if (!sandboxCallId) {
      sandboxCallId = `ap:sandbox:${randomUUID()}`;
      sandboxStartedAt = Date.now();
      update({
        sessionUpdate: 'tool_call',
        toolCallId: sandboxCallId,
        title,
        kind: 'other',
        status: 'in_progress',
        rawInput: { phase },
      });
    } else {
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: sandboxCallId,
        title,
        status: 'in_progress',
      });
    }
  };

  const completeSandbox = (ok = true, message = undefined) => {
    if (!sandboxCallId) return;
    const id = sandboxCallId;
    const elapsed = formatElapsed(sandboxStartedAt);
    sandboxCallId = null;
    lastSandboxKey = null;
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: id,
      status: ok ? 'completed' : 'failed',
      title: ok
        ? `${message || 'Sandbox ready'} (${elapsed})`
        : (message || 'Sandbox boot failed'),
    });
  };

  const finish = (ok = true) => {
    completeSandbox(ok);
    completeBoot(ok);
  };

  return {
    setBootPhase,
    completeBoot,
    startSandbox,
    completeSandbox,
    finish,
  };
}

export async function promptDispatcher(config, sessionId, options, update, cancel, disconnect) {
  const {
    message,
    harness,
    model,
    thinkingLevel,
    attachments = [],
    cursor,
    target,
    sessionState,
    createdSession,
    t3McpProxy,
    onTitleEmitted,
    lifecycleActivity,
  } = options;
  const signal = AbortSignal.any([cancel, disconnect]);
  const lifecycle = lifecycleActivity ?? createLifecycleActivity(update, { harness });
  const emittedApprovalRequests = new Set();
  const emitStatus = (phase, text) => {
    if (!text) return;
    if (phase === 'starting_sandbox' || phase === 'waking_sandbox') {
      lifecycle.startSandbox(phase, text);
      return;
    }
    lifecycle.setBootPhase(phase, text);
  };

  const buildResumeForPlacement = live => {
    if (!live?.harness_id || !config.operatorKey || !config.brokerId) return null;
    return buildSignedLaunch(config, {
      sessionId,
      project: live.project ?? target?.project,
      repository: live.repository ?? target?.repository,
      compartment: live.compartment ?? target?.compartment,
      policyRevision: live.policy_revision ?? target?.policyRevision,
      harness: live.harness ?? harness,
      model: live.model_id ?? live.model ?? model,
      thinkingLevel: live.thinking_level ?? thinkingLevel,
      template: live.template ?? target?.template,
      resumeFrom: live.harness_id,
    });
  };

  const switchLiveTuiToStructured = async live => {
    if (!live || live.interface !== 'tui') return false;
    if (live.status !== 'running' && live.status !== 'starting') return false;
    emitStatus('switching_tui', 'Switching session from terminal to T3…');
    await suspendSessionIfRunning(config, sessionId, {
      harnessId: live.harness_id,
      project: live.project ?? target?.project,
      repository: live.repository ?? target?.repository,
      compartment: live.compartment ?? target?.compartment,
      policyRevision: live.policy_revision ?? target?.policyRevision,
      signal,
    });
    return true;
  };

  let resumeLaunch = null;
  let needsResumeNow = false;
  if (createdSession?.harness_id) {
    if (sessionState) sessionState.harnessId = createdSession.harness_id;
    const switchedTui = await switchLiveTuiToStructured(createdSession);
    needsResumeNow = switchedTui ||
      (Boolean(createdSession.status) &&
        createdSession.status !== 'running' &&
        createdSession.status !== 'starting') ||
      createdSession.interface === 'tui';
    resumeLaunch = buildResumeForPlacement(createdSession);
  } else if (config.operatorKey && config.brokerId) {
    const showRes = await requestJson(config, 'GET', `/v1/sessions/${sessionId}`, undefined, { signal });
    if (showRes.status === 404 && target && harness && model) {
      emitStatus('starting_session', 'Starting session…');
      const fresh = await createSession(config, {
        sessionId,
        project: target.project,
        repository: target.repository,
        template: target.template,
        compartment: target.compartment,
        policyRevision: target.policyRevision,
        harness,
        model,
        thinkingLevel,
        signal,
      });
      if (fresh?.harness_id) {
        if (sessionState) sessionState.harnessId = fresh.harness_id;
        needsResumeNow = Boolean(fresh.status) && fresh.status !== 'running' && fresh.status !== 'starting';
        resumeLaunch = buildResumeForPlacement(fresh);
      }
    } else if (showRes.status >= 200 && showRes.status < 300 && showRes.body?.harness_id) {
      const live = showRes.body;
      if (sessionState) sessionState.harnessId = live.harness_id;
      const switchedTui = await switchLiveTuiToStructured(live);
      needsResumeNow = switchedTui ||
        (live.status !== 'running' && live.status !== 'starting') ||
        live.interface === 'tui';
      resumeLaunch = buildResumeForPlacement(live);
    }
  }

  const uploadedAttachments = [];
  for (const attachment of attachments) {
    if (cancel.aborted || disconnect.aborted) return CANCELLED;
    const validated = validateImageDataUri(attachment.dataUri);
    const uploaded = await uploadAttachment(config, sessionId, validated.dataUri, attachment.filename, {
      signal,
    });
    const entry = {
      type: 'image',
      attachment_id: uploaded.attachmentId,
      media_type: uploaded.mediaType,
      mime_type: uploaded.mediaType,
      data: validated.base64,
      data_uri: validated.dataUri,
    };
    if (uploaded.sha256) entry.sha256 = uploaded.sha256;
    if (typeof uploaded.byteSize === 'number') entry.byte_size = uploaded.byteSize;
    if (uploaded.filename) entry.filename = uploaded.filename;
    uploadedAttachments.push(entry);
  }

  if (cancel.aborted || disconnect.aborted) return CANCELLED;

  const effectivePrompt = typeof message === 'string' && message.trim().length > 0
    ? message
    : (uploadedAttachments.length > 0 ? '[Attached image]' : '');
  const invokeBody = {
    prompt: effectivePrompt,
    model,
  };
  if (thinkingLevel) invokeBody.thinking_level = thinkingLevel;
  if (uploadedAttachments.length > 0) invokeBody.attachments = uploadedAttachments;
  if (needsResumeNow && resumeLaunch) {
    invokeBody.resume_launch = resumeLaunch;
    emitStatus('waking_session', 'Waking sandbox and harness…');
  }

  const invokeTimeoutMs = invokeBody.resume_launch ? WAKE_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
  let invokeRes = await requestJson(
    config,
    'POST',
    `/v1/sessions/${sessionId}/invocations`,
    invokeBody,
    { signal, timeoutMs: invokeTimeoutMs },
  );
  for (let conflictAttempt = 0; conflictAttempt < 3 && invokeRes.status === 409; conflictAttempt += 1) {
    if (!config.operatorKey || !config.brokerId) break;
    const showRes = await requestJson(config, 'GET', `/v1/sessions/${sessionId}`, undefined, { signal });
    if (showRes.status < 200 || showRes.status >= 300 || !showRes.body?.harness_id) break;
    const live = showRes.body;
    if (sessionState) sessionState.harnessId = live.harness_id;
    if (live.status === 'stopping') {
      await sleep(250, signal);
      continue;
    }
    if (invokeRes.body?.error === 'interface_mismatch' && live.interface === 'tui') {
      await switchLiveTuiToStructured(live);
      const freshResume = buildResumeForPlacement(live);
      if (!freshResume) break;
      invokeBody.resume_launch = freshResume;
    } else if (live.status === 'running' || live.status === 'starting') {
      if (!invokeBody.resume_launch) break;
      delete invokeBody.resume_launch;
    } else {
      const freshResume = buildResumeForPlacement(live);
      if (!freshResume) break;
      invokeBody.resume_launch = freshResume;
    }
    invokeRes = await requestJson(
      config,
      'POST',
      `/v1/sessions/${sessionId}/invocations`,
      invokeBody,
      { signal, timeoutMs: invokeBody.resume_launch ? WAKE_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS },
    );
  }
  if (invokeRes.status < 200 || invokeRes.status >= 300) {
    const errMsg = presentBackendError(invokeRes.body?.error ?? invokeRes.body?.message, {
      reason: invokeRes.body?.reason,
      status: invokeRes.status,
      repository: target?.repository,
      project: target?.project,
      template: target?.template,
      harness,
      model,
    });
    throw new ProtocolError(errMsg, invokeRes.status === 400 || invokeRes.status === 403 || invokeRes.status === 422 ? -32602 : -32000);
  }
  if (invokeRes.body?.harness_id && sessionState) {
    sessionState.harnessId = invokeRes.body.harness_id;
  }
  const invocationId = invokeRes.body?.invocation_id ?? invokeRes.body?.id;
  if (typeof invocationId !== 'string' || !invocationId) {
    throw failed('Dispatcher did not return an invocation_id');
  }

  const streamAbort = new AbortController();
  const openTools = new Map();
  const blockedTools = new Set();
  const pendingClientTools = new Set();
  const completedClientToolResults = new Map();
  let usageEmitted = false;
  let cancelSent = false;
  let cancelGraceTimer = null;
  let activeReq = null;
  let lastSequence = cursor?.lastSequence ?? 0;
  let seenSequencedEvent = false;

  const onDisconnect = () => {
    streamAbort.abort(new Error('Client disconnected'));
    activeReq?.destroy();
  };
  const onCancel = () => {
    if (cancelSent) return;
    cancelSent = true;
    void cancelInvocation(config, sessionId, invocationId);
    cancelGraceTimer = setTimeout(() => {
      streamAbort.abort(new Error('Cancel grace timeout'));
      activeReq?.destroy();
    }, 3_000);
  };

  const streamIdleTimeoutMs = resolveWindowMs(
    config.streamIdleTimeoutMs,
    'AP_T3_STREAM_IDLE_TIMEOUT_MS',
    DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  );
  let idleTimer = null;
  let idleTimerGeneration = 0;
  let streamFinished = false;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    idleTimerGeneration += 1;
    if (streamIdleTimeoutMs <= 0 || streamFinished || streamAbort.signal.aborted) return;
    const generation = idleTimerGeneration;
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      if (streamFinished || streamAbort.signal.aborted || generation !== idleTimerGeneration) return;
      const invocationStatus = await inspectInvocationStatus(config, sessionId, invocationId, {
        signal: AbortSignal.any([streamAbort.signal, cancel, disconnect]),
      });
      if (streamFinished || streamAbort.signal.aborted || generation !== idleTimerGeneration) return;
      if (shouldExtendIdleWatchdog({
        invocationStatus,
        openToolCount: openTools.size,
        pendingClientToolCount: pendingClientTools.size,
      })) {
        resetIdleTimer();
        return;
      }
      if (!cancelSent) {
        cancelSent = true;
        void cancelInvocation(config, sessionId, invocationId);
      }
      streamAbort.abort(failed('Invocation timed out after inactivity'));
      activeReq?.destroy();
    }, streamIdleTimeoutMs);
  };

  disconnect.addEventListener('abort', onDisconnect, { once: true });
  cancel.addEventListener('abort', onCancel, { once: true });
  resetIdleTimer();

  if (cancel.aborted) onCancel();

  const streamReconnectWindowMs = resolveWindowMs(
    config.streamReconnectWindowMs,
    'AP_T3_STREAM_RECONNECT_WINDOW_MS',
    DEFAULT_STREAM_RECONNECT_WINDOW_MS,
  );
  let disconnectSince = null;
  let reconnectAttempt = 0;

  try {
    while (!streamAbort.signal.aborted) {
      let isSnapshotStream = false;
      let receivedAny = false;

      try {
        const { req, res } = await openEventStream(config, sessionId, invocationId, streamAbort.signal, lastSequence, {
          clientMcp: Boolean(t3McpProxy),
          clientId: `t3-${process.pid}`,
        });
        activeReq = req;
        const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
        const hasContentLength = res.headers['content-length'] !== undefined;
        isSnapshotStream =
          String(res.headers['x-accel-buffering'] ?? '').toLowerCase() === 'no' ||
          (contentType.includes('text/event-stream') && (hasContentLength || seenSequencedEvent));
        if (isSnapshotStream) {
          disconnectSince = null;
          reconnectAttempt = 0;
        }

        for await (const rawEvent of readEventStream(res, { onActivity: resetIdleTimer })) {
          if (!rawEvent || typeof rawEvent !== 'object') continue;
          if (typeof rawEvent.sequence === 'number' && Number.isInteger(rawEvent.sequence)) {
            seenSequencedEvent = true;
            if (rawEvent.sequence <= lastSequence) continue;
            lastSequence = rawEvent.sequence;
            if (cursor) cursor.lastSequence = lastSequence;
          }
          receivedAny = true;
          disconnectSince = null;
          reconnectAttempt = 0;

          const event = unwrapEvent(rawEvent);
          const type = event.type;

        switch (type) {
          case 'text_delta':
          case 'message_delta':
          case 'agent_message_chunk': {
            const text = event.delta ?? event.text ?? event.content?.text;
            if (typeof text === 'string' && text.length > 0) {
              lifecycle.completeBoot(true);
              update({ sessionUpdate: 'agent_message_chunk', content: textBlock(text) });
            }
            break;
          }
          case 'thinking_delta':
          case 'thought_delta':
          case 'agent_thought_chunk': {
            const text = event.delta ?? event.text ?? event.thinking ?? event.content?.text;
            if (typeof text === 'string' && text.length > 0) {
              lifecycle.completeBoot(true);
              update({ sessionUpdate: 'agent_thought_chunk', content: textBlock(text) });
            }
            break;
          }
          case 'tool_call':
          case 'tool_execution_start': {
            lifecycle.completeBoot(true);
            const toolCallId = String(event.call_id ?? event.tool_call_id ?? event.toolCallId ?? event.id ?? randomUUID());
            const title = String(event.tool ?? event.tool_name ?? event.toolName ?? event.name ?? event.title ?? 'tool');
            const kind = event.kind ?? TOOL_KINDS.get(canonicalToolName(title)) ?? 'other';
            const rawInput = event.args ?? event.input ?? event.rawInput ?? {};

            if (isHtmlTool(title)) {
              try {
                validateInlineHtml(rawInput);
              } catch (err) {
                blockedTools.add(toolCallId);
                update({
                  sessionUpdate: 'tool_call',
                  toolCallId,
                  title,
                  kind,
                  status: 'in_progress',
                  rawInput: { blocked: true },
                });
                update({
                  sessionUpdate: 'tool_call_update',
                  toolCallId,
                  status: 'failed',
                  content: [{ type: 'content', content: textBlock(err.message) }],
                });
                break;
              }
            }

            openTools.set(toolCallId, title);
            update({
              sessionUpdate: 'tool_call',
              toolCallId,
              title,
              kind,
              status: 'in_progress',
              rawInput,
            });
            const planEntries = extractPlanEntries(title, rawInput);
            if (planEntries.length > 0) {
              update({
                sessionUpdate: 'plan',
                entries: planEntries,
              });
            }
            break;
          }
          case 'tool_result':
          case 'tool_execution_end': {
            lifecycle.completeSandbox(true);
            const toolCallId = String(event.call_id ?? event.tool_call_id ?? event.toolCallId ?? event.id ?? '');
            if (blockedTools.has(toolCallId)) {
              blockedTools.delete(toolCallId);
              break;
            }
            const toolName = openTools.get(toolCallId) ?? event.tool ?? event.tool_name ?? event.toolName;
            if (isHtmlTool(toolName)) {
              const candidateHtml = event.html ?? (typeof event.output === 'object' ? event.output : undefined);
              if (candidateHtml !== undefined) {
                try {
                  validateInlineHtml(candidateHtml);
                } catch (err) {
                  openTools.delete(toolCallId);
                  update({
                    sessionUpdate: 'tool_call_update',
                    toolCallId,
                    status: 'failed',
                    content: [{ type: 'content', content: textBlock(err.message) }],
                  });
                  break;
                }
              }
            }

            const isError = Boolean(event.is_error ?? event.isError ?? event.error);
            const clientToolResult = !isError
              ? takeClientToolResult(completedClientToolResults, toolName, event)
              : undefined;
            const rawOutput = normalizeToolResultRawOutput(event, { isError, clientToolResult });
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: isError ? 'failed' : 'completed',
              content: normalizeToolResultContent(event),
              ...(rawOutput !== undefined ? { rawOutput } : {}),
            });
            openTools.delete(toolCallId);
            break;
          }
          case 'diff': {
            const path = String(event.path ?? '');
            const oldText = typeof (event.old_text ?? event.oldText ?? event.before) === 'string'
              ? (event.old_text ?? event.oldText ?? event.before)
              : '';
            const newText = typeof (event.new_text ?? event.newText ?? event.after) === 'string'
              ? (event.new_text ?? event.newText ?? event.after)
              : '';
            const toolCallId = String(event.call_id ?? event.tool_call_id ?? event.toolCallId ?? `diff:${randomUUID()}`);
            if (!openTools.has(toolCallId)) {
              update({
                sessionUpdate: 'tool_call',
                toolCallId,
                title: path || 'diff',
                kind: 'edit',
                status: 'in_progress',
                rawInput: { path },
              });
            }
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: 'completed',
              content: [{ type: 'diff', path, oldText, newText }],
            });
            openTools.delete(toolCallId);
            break;
          }
          case 'html_preview':
          case 'html_render': {
            const toolCallId = String(event.call_id ?? event.tool_call_id ?? event.toolCallId ?? event.id ?? `${type}:${randomUUID()}`);
            try {
              const { html } = validateInlineHtml(event);
              if (t3McpProxy) {
                const args = { html };
                if (typeof event.title === 'string') args.title = event.title;
                if (typeof event.height === 'number') args.height = event.height;
                if (typeof event.width === 'number') args.width = event.width;
                if (typeof event.appearance === 'string') args.appearance = event.appearance;
                const p = t3McpProxy.call(type, args).catch(() => {});
                pendingClientTools.add(p);
                p.finally(() => pendingClientTools.delete(p));
              }
              update({
                sessionUpdate: 'tool_call',
                toolCallId,
                title: type,
                kind: 'other',
                status: 'in_progress',
                rawInput: { html },
              });
              update({
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: 'completed',
                content: [{ type: 'content', content: textBlock(html) }],
              });
            } catch (err) {
              update({
                sessionUpdate: 'tool_call',
                toolCallId,
                title: type,
                kind: 'other',
                status: 'in_progress',
                rawInput: { blocked: true },
              });
              update({
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: 'failed',
                content: [{ type: 'content', content: textBlock(err.message) }],
              });
            }
            break;
          }
          case 'client_tool_request': {
            const callId = String(event.call_id ?? event.tool_call_id ?? event.id ?? '');
            const rpcMethod = String(event.method ?? 'tools/call');
            const tool = String(event.tool ?? event.tool_name ?? event.name ?? '');
            const args = event.arguments ?? event.args ?? event.input ?? {};
            if (!callId) break;
            if (rpcMethod !== 'tools/list' && !tool) break;
            const runClientTool = (async () => {
              if (!t3McpProxy) {
                if (rpcMethod === 'tools/list') {
                  await completeClientTool(config, sessionId, callId, { result: { tools: [] } });
                } else {
                  await completeClientTool(config, sessionId, callId, {
                    error: 'T3 UI tools are not connected for this session',
                  });
                }
                return;
              }
              try {
                if (rpcMethod === 'tools/list') {
                  const tools = await t3McpProxy.listTools();
                  await completeClientTool(config, sessionId, callId, { result: { tools } });
                  return;
                }
                const toolResult = await t3McpProxy.call(tool, args);
                if (toolResult !== undefined && !toolResult?.isError) {
                  const canonical = canonicalToolName(tool);
                  if (canonical) {
                    const queue = completedClientToolResults.get(canonical) ?? [];
                    queue.push(toolResult);
                    completedClientToolResults.set(canonical, queue);
                  }
                }
                if (
                  canonicalToolName(tool) === 't3_thread_update' &&
                  !toolResult?.isError &&
                  (args?.action === 'rename' || args?.action === 'regenerate_title')
                ) {
                  const candidateTitle = [
                    toolResult?.title,
                    toolResult?.structuredContent?.title,
                    args?.action === 'rename' ? args?.title : undefined,
                  ].find(v => typeof v === 'string' && v.trim());
                  const resolvedTitle = candidateTitle ? candidateTitle.trim() : undefined;
                  if (resolvedTitle) {
                    update({ sessionUpdate: 'session_info_update', title: resolvedTitle });
                  }
                  if (onTitleEmitted) onTitleEmitted(resolvedTitle);
                }
                await completeClientTool(config, sessionId, callId, { result: toolResult });
              } catch (err) {
                await completeClientTool(config, sessionId, callId, { error: err?.message || 'T3 UI tool failed' });
              }
            })();
            pendingClientTools.add(runClientTool);
            runClientTool.finally(() => pendingClientTools.delete(runClientTool));
            break;
          }
          case 'usage':
          case 'usage_update': {
            if (emitUsageUpdate(event, update)) {
              usageEmitted = true;
              if (harness !== 'codex' && harness !== 'pi' && harness !== 'claude') {
                recordUsageTurn({
                  sessionId,
                  invocationId,
                  harness,
                  model: event.model ?? model,
                  rawUsage: event,
                });
              }
            }
            break;
          }
          case 'session_info_update':
          case 'title_update':
          case 'thread_title': {
            if (typeof event.title === 'string' && event.title.trim()) {
              const title = event.title.trim();
              update({ sessionUpdate: 'session_info_update', title });
              if (onTitleEmitted) onTitleEmitted(title);
              if (t3McpProxy) {
                const p = t3McpProxy.call('t3_thread_update', { action: 'rename', title }).catch(() => {});
                pendingClientTools.add(p);
                p.finally(() => pendingClientTools.delete(p));
              }
            }
            break;
          }
          case 'state_change': {
            if (event.harness_id && sessionState) {
              sessionState.harnessId = event.harness_id;
            }
            if (event.state === 'cancelled') return CANCELLED;
            if (event.state === 'ended' || event.state === 'exited') {
              if (cancel.aborted) return CANCELLED;
              const err = failed('Session ended before invocation completed');
              err.terminal = true;
              throw err;
            }
            if (event.state === 'failed') {
              const err = failed(
                typeof event.reason === 'string' && event.reason.trim()
                  ? event.reason.trim()
                  : 'Invocation failed',
              );
              err.terminal = true;
              throw err;
            }
            if (event.state === 'waking' || event.state === 'starting') {
              const phase = typeof event.phase === 'string' && event.phase ? event.phase : event.state;
              const statusMsg = typeof event.message === 'string' && event.message.trim()
                ? event.message.trim()
                : (phase === 'starting_sandbox'
                  ? 'Booting sandbox…'
                  : (phase === 'waking_sandbox' ? 'Waking sandbox…' : 'Starting harness…'));
              emitStatus(phase, statusMsg);
            } else if (event.phase === 'harness_ready') {
              const statusMsg = typeof event.message === 'string' && event.message.trim()
                ? event.message.trim()
                : `Waiting for ${model ?? harness ?? 'model'}…`;
              lifecycle.setBootPhase('harness_ready', statusMsg, { onlyIfOpen: true });
            } else if (event.phase === 'sandbox_ready') {
              const statusMsg = typeof event.message === 'string' && event.message.trim()
                ? event.message.trim()
                : 'Sandbox ready';
              lifecycle.completeSandbox(true, statusMsg);
            } else if (event.phase === 'sandbox_failed') {
              const statusMsg = typeof event.message === 'string' && event.message.trim()
                ? event.message.trim()
                : 'Sandbox boot failed';
              lifecycle.completeSandbox(false, statusMsg);
            } else if (event.state === 'needs_approval' && typeof event.approval_url === 'string' && event.approval_url.trim()) {
              const reqKey = event.request_id ?? event.approval_url;
              if (!emittedApprovalRequests.has(reqKey)) {
                emittedApprovalRequests.add(reqKey);
                const actionLabel = event.tool_name ?? event.capability ?? 'requested action';
                update({
                  sessionUpdate: 'agent_message_chunk',
                  content: {
                    type: 'text',
                    text: `\nApproval required for \`${actionLabel}\`. Review and approve with your hardware passkey:\n${event.approval_url.trim()}\n`,
                  },
                });
              }
            }
            break;
          }
          case 'cancelled':
            return CANCELLED;
          case 'error': {
            const errMsg = presentBackendError(event.message ?? event.error, {
              reason: event.reason,
              repository: target?.repository,
              project: target?.project,
              template: target?.template,
              harness,
              model,
            });
            const err = failed(errMsg);
            err.terminal = true;
            throw err;
          }
          case 'invocation_complete':
          case 'invocation_end':
          case 'done':
          case 'completed': {
            if (cancel.aborted || event.aborted || event.status === 'cancelled' || event.stop_reason === 'cancelled') {
              return CANCELLED;
            }
            if (event.usage && emitUsageUpdate(event.usage, update)) {
              usageEmitted = true;
              const resolvedModel = event.model ?? event.usage.model ?? model;
              if (harness === 'codex' || harness === 'pi' || harness === 'claude') {
                let synced = false;
                try {
                  const calls = await getUsageCalls(config, sessionId, { signal });
                  if (calls.length > 0 && syncSessionUsageCalls({ harness, sessionId, calls, fallbackModel: resolvedModel })) {
                    synced = true;
                  }
                } catch {
                }
                if (!synced) {
                  if (harness === 'codex') {
                    const diffed = diffCumulativeUsage(event.usage, sessionState?.lastCodexUsage);
                    if (diffed) {
                      if (sessionState) sessionState.lastCodexUsage = diffed.nextSnapshot;
                      recordUsageTurn({
                        sessionId,
                        invocationId,
                        harness,
                        model: resolvedModel,
                        rawUsage: diffed.delta,
                      });
                    }
                  } else {
                    recordUsageTurn({
                      sessionId,
                      invocationId,
                      harness,
                      model: resolvedModel,
                      rawUsage: event.usage,
                    });
                  }
                }
              } else {
                recordUsageTurn({
                  sessionId,
                  invocationId,
                  harness,
                  model: resolvedModel,
                  rawUsage: event.usage,
                });
              }
            }
            if (pendingClientTools.size > 0) {
              await Promise.allSettled([...pendingClientTools]);
            }
            if (!usageEmitted && !cancel.aborted && !disconnect.aborted) {
              try {
                const usageData = await getUsage(config, sessionId, { signal });
                if (emitUsageUpdate(usageData, update)) {
                  usageEmitted = true;
                  const diffed = diffCumulativeUsage(usageData, sessionState?.lastCumulativeUsage);
                  if (diffed) {
                    if (sessionState) sessionState.lastCumulativeUsage = diffed.nextSnapshot;
                    recordUsageTurn({
                      sessionId,
                      invocationId,
                      harness,
                      model,
                      rawUsage: diffed.delta,
                    });
                  }
                }
              } catch {
              }
            }
            lifecycle.finish(true);
            const stopReason = event.stop_reason ?? event.stopReason ?? 'end_turn';
            if (stopReason === 'max_tokens' || stopReason === 'length') return { stopReason: 'max_tokens' };
            return { stopReason: 'end_turn' };
          }
        }
        }

        activeReq = null;
        if (cancel.aborted || disconnect.aborted) return CANCELLED;
        if (!isSnapshotStream && (!seenSequencedEvent || !receivedAny)) {
          throw failed('Lost Dispatcher event stream before invocation completed');
        }
      } catch (err) {
        activeReq = null;
        if (cancel.aborted || disconnect.aborted) return CANCELLED;
        if (streamAbort.signal.aborted) {
          throw streamAbort.signal.reason instanceof Error ? streamAbort.signal.reason : err;
        }
        if (!isTransientStreamError(err)) {
          throw err;
        }

        const now = Date.now();
        if (disconnectSince === null) disconnectSince = now;
        const remaining = streamReconnectWindowMs - (now - disconnectSince);
        if (remaining <= 0) {
          throw err;
        }
        const delay = Math.min(STREAM_RECONNECT_BASE_MS * (2 ** reconnectAttempt), STREAM_RECONNECT_MAX_MS, remaining);
        reconnectAttempt += 1;
        await sleep(delay, AbortSignal.any([streamAbort.signal, cancel, disconnect]));
        continue;
      }

      await sleep(receivedAny ? 10 : POLL_INTERVAL_MS, AbortSignal.any([streamAbort.signal, cancel, disconnect]));
    }

    if (cancel.aborted || disconnect.aborted) return CANCELLED;
    throw failed('Lost Dispatcher event stream before invocation completed');
  } catch (err) {
    if (cancel.aborted || disconnect.aborted) return CANCELLED;
    if (err instanceof ProtocolError) throw err;
    throw failed(err?.message || 'Dispatcher invocation failed');
  } finally {
    streamFinished = true;
    idleTimerGeneration += 1;
    if (idleTimer) clearTimeout(idleTimer);
    if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
    disconnect.removeEventListener('abort', onDisconnect);
    cancel.removeEventListener('abort', onCancel);
    activeReq?.destroy();
    lifecycle.finish(false);
    for (const toolCallId of openTools.keys()) {
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'failed',
        content: [{ type: 'content', content: textBlock('No result received; tool outcome unknown.') }],
      });
    }
    openTools.clear();
  }
}
