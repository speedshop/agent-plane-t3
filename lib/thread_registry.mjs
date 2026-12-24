import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_REGISTRY_ENTRIES = 500;
const T3_SERVER_NAMES = new Set(['t3-code', 't3_code', 't3code']);

function cleanString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function decodeJwtPayload(token) {
  const raw = String(token ?? '').replace(/^Bearer\s+/i, '').trim();
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractThreadIdFromEndpoint(endpoint) {
  const raw = cleanString(endpoint);
  if (!raw) return null;
  const parsed = URL.parse(raw);
  if (!parsed) return null;
  const fromQuery = cleanString(parsed.searchParams.get('threadId') ?? parsed.searchParams.get('thread_id'));
  if (fromQuery) return fromQuery;
  const pathMatch = /\/threads\/([^/]+)/i.exec(parsed.pathname);
  if (pathMatch?.[1]) {
    try {
      return cleanString(decodeURIComponent(pathMatch[1]));
    } catch {
      return cleanString(pathMatch[1]);
    }
  }
  return null;
}

function extractThreadIdFromServers(servers) {
  if (!Array.isArray(servers)) return null;
  const server = servers.find(
    entry => entry && typeof entry === 'object' && T3_SERVER_NAMES.has(String(entry.name ?? '').toLowerCase()),
  );
  if (!server) return null;

  let endpoint = null;
  let authorization = null;
  if (server.type === 'http') {
    endpoint = cleanString(server.url);
    const headers = Array.isArray(server.headers) ? server.headers : [];
    const authEntry = headers.find(
      hdr => hdr && typeof hdr === 'object' && String(hdr.name ?? '').toLowerCase() === 'authorization',
    );
    authorization = cleanString(authEntry?.value);
  } else {
    const envEntries = Array.isArray(server.env) ? server.env : [];
    for (const entry of envEntries) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.name === 'T3_ACP_MCP_ENDPOINT') endpoint = cleanString(entry.value);
      if (entry.name === 'T3_ACP_MCP_AUTHORIZATION') authorization = cleanString(entry.value);
    }
  }

  const fromEndpoint = extractThreadIdFromEndpoint(endpoint);
  if (fromEndpoint) return fromEndpoint;

  if (authorization) {
    const claims = decodeJwtPayload(authorization);
    const fromJwt = cleanString(claims?.threadId ?? claims?.thread_id ?? claims?.t3ThreadId);
    if (fromJwt) return fromJwt;
  }
  return null;
}

export function extractT3ThreadId(params = {}, env = process.env) {
  if (params && typeof params === 'object') {
    const direct = cleanString(
      params.threadId ??
        params.t3ThreadId ??
        params.thread_id ??
        params._meta?.threadId ??
        params._meta?.t3ThreadId ??
        params._meta?.thread_id,
    );
    if (direct) return direct;
    const fromServers = extractThreadIdFromServers(params.mcpServers);
    if (fromServers) return fromServers;
  }
  const fromEnvEndpoint = extractThreadIdFromEndpoint(env?.T3_ACP_MCP_ENDPOINT);
  if (fromEnvEndpoint) return fromEnvEndpoint;
  if (cleanString(env?.T3_ACP_MCP_AUTHORIZATION)) {
    const claims = decodeJwtPayload(env.T3_ACP_MCP_AUTHORIZATION);
    const fromEnvJwt = cleanString(claims?.threadId ?? claims?.thread_id ?? claims?.t3ThreadId);
    if (fromEnvJwt) return fromEnvJwt;
  }
  return null;
}

export function parseContextHandoffPrompt(rawPrompt) {
  if (typeof rawPrompt !== 'string' || !rawPrompt.trim()) return null;

  let text = rawPrompt;
  text = text.replace(
    /^## T3 Code interaction mode: (?:Default|Plan)\s+[\s\S]*?Treat this mode as active until T3 Code supplies a different interaction-mode instruction\.\s*/i,
    '',
  );

  const trimmedStart = text.trimStart();
  const isSideChat =
    /^You are in a side chat beside the main thread\./i.test(trimmedStart) ||
    /(?:^|\r?\n)You are in a side chat beside the main thread\./i.test(text);
  const isContextHandoff = /^(?:Context handoff\s*\(|Provider context handoff\.)/i.test(trimmedStart);

  if (!isContextHandoff && !isSideChat) return null;

  const threadMatch =
    /Provider context handoff\.\s*Thread:\s*([A-Za-z0-9_.:-]+?)(?:\.|\s|$)/i.exec(text) ??
    /Use t3_thread_read on thread\s+([A-Za-z0-9_.:-]+?)(?:\.|\s|$)/i.exec(text);
  const sourceThreadId = cleanString(threadMatch?.[1]);
  if (!sourceThreadId) return null;

  return {
    kind: isSideChat ? 'fork' : 'handoff',
    sourceThreadId,
  };
}

export function resolveThreadRegistryPath(home, env = process.env) {
  const override = cleanString(env?.AP_T3_THREAD_REGISTRY_PATH);
  if (override) return override;
  const cleanHome = cleanString(home);
  if (!cleanHome) return null;
  return join(cleanHome, 't3-threads.json');
}

function readRegistry(registryPath) {
  if (!registryPath || !existsSync(registryPath)) {
    return { version: 1, threads: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(registryPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.threads && typeof parsed.threads === 'object' && !Array.isArray(parsed.threads)) {
      return { version: 1, threads: { ...parsed.threads } };
    }
  } catch {
  }
  return { version: 1, threads: {} };
}

function writeRegistry(registryPath, registry) {
  if (!registryPath) return;
  const entries = Object.entries(registry.threads);
  if (entries.length > MAX_REGISTRY_ENTRIES) {
    entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
    registry.threads = Object.fromEntries(entries.slice(0, MAX_REGISTRY_ENTRIES));
  }
  const tmpPath = `${registryPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(registry, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmpPath, registryPath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
    }
  }
}

export function lookupThreadSession(registryPath, t3ThreadId, acpSessionId) {
  const tid = cleanString(t3ThreadId);
  if (!registryPath || (!tid && !acpSessionId)) return null;
  const { threads } = readRegistry(registryPath);
  const entry = (tid && threads[tid]) ?? (acpSessionId && Object.values(threads).find(row => row?.acpSessionId === acpSessionId));
  if (!entry || typeof entry !== 'object' || typeof entry.dispatcherSessionId !== 'string') {
    return null;
  }
  return entry;
}

export function recordThreadSession(registryPath, t3ThreadId, entry) {
  const tid = cleanString(t3ThreadId);
  const key = tid ?? (entry?.acpSessionId && `acp:${entry.acpSessionId}`);
  if (!registryPath || !key || !entry?.dispatcherSessionId) return;
  const registry = readRegistry(registryPath);
  if (tid && entry.acpSessionId) delete registry.threads[`acp:${entry.acpSessionId}`];
  registry.threads[key] = {
    t3ThreadId: tid,
    acpSessionId: entry.acpSessionId,
    dispatcherSessionId: entry.dispatcherSessionId,
    harness: entry.harness ?? null,
    harnessId: entry.harnessId ?? null,
    modelId: entry.modelId ?? null,
    thinkingLevel: entry.thinkingLevel ?? null,
    target: entry.target ?? null,
    updatedAt: Date.now(),
  };
  writeRegistry(registryPath, registry);
}

export function removeThreadSession(registryPath, t3ThreadId, dispatcherSessionId, acpSessionId) {
  const tid = cleanString(t3ThreadId) ?? (acpSessionId && `acp:${acpSessionId}`);
  if (!registryPath || !tid) return;
  const registry = readRegistry(registryPath);
  const existing = registry.threads[tid];
  if (!existing) return;
  if (dispatcherSessionId && existing.dispatcherSessionId !== dispatcherSessionId) return;
  delete registry.threads[tid];
  writeRegistry(registryPath, registry);
}
