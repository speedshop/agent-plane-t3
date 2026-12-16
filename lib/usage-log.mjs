import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

function nonNegativeInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export function inferProvider(model, harness) {
  const m = String(model ?? '').trim().toLowerCase();
  if (m.includes('/')) {
    const [prefix] = m.split('/', 2);
    if (prefix) return prefix;
  }
  if (m.startsWith('claude')) return 'anthropic';
  if (m.startsWith('gpt-') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4') || m.startsWith('codex')) {
    return 'openai';
  }
  if (m.startsWith('gemini')) return 'google';
  if (m.startsWith('grok')) return 'xai';
  const h = String(harness ?? '').trim().toLowerCase();
  if (h === 'claude') return 'anthropic';
  if (h === 'codex') return 'openai';
  if (h === 'agy') return 'google';
  return h || 'agent-plane';
}

export function normalizeModelName(model, provider) {
  const raw = String(model ?? '').trim();
  if (!raw) return 'unknown';
  const prefix = `${provider}/`;
  if (raw.toLowerCase().startsWith(prefix.toLowerCase()) && raw.length > prefix.length) {
    return raw.slice(prefix.length);
  }
  return raw;
}

export function resolveUsageDir(env = process.env) {
  if (env.AP_T3_DISABLE_USAGE_LOG === '1') return null;
  const explicit = (env.AP_T3_USAGE_DIR ?? '').trim();
  if (explicit) return explicit;
  const piDir = (env.PI_CODING_AGENT_DIR ?? '').trim() || join(homedir(), '.pi', 'agent');
  return join(piDir, 'sessions', 'agent-plane');
}

export function buildPiUsageEntry({ sessionId, entryId, harness, model, rawUsage, now = new Date() }) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;

  const input = nonNegativeInt(rawUsage.input_tokens ?? rawUsage.inputTokens ?? rawUsage.input);
  const output = nonNegativeInt(rawUsage.output_tokens ?? rawUsage.outputTokens ?? rawUsage.output);
  const cacheRead = nonNegativeInt(rawUsage.cache_read_tokens ?? rawUsage.cacheReadTokens ?? rawUsage.cacheRead);
  const cacheWrite = nonNegativeInt(
    rawUsage.cache_write_tokens ?? rawUsage.cacheWriteTokens ?? rawUsage.cache_creation_tokens ?? rawUsage.cacheWrite,
  );
  const reasoning = Math.min(
    output,
    nonNegativeInt(rawUsage.reasoning_tokens ?? rawUsage.reasoningTokens ?? rawUsage.reasoning),
  );

  let costTotal = null;
  if (rawUsage.cost && typeof rawUsage.cost === 'object' && typeof rawUsage.cost.amount === 'number' && rawUsage.cost.amount > 0) {
    costTotal = rawUsage.cost.amount;
  } else if (typeof rawUsage.cost_usd === 'number' && Number.isFinite(rawUsage.cost_usd) && rawUsage.cost_usd > 0) {
    costTotal = rawUsage.cost_usd;
  } else if (typeof rawUsage.cost_usd_micros === 'number' && Number.isFinite(rawUsage.cost_usd_micros) && rawUsage.cost_usd_micros > 0) {
    costTotal = rawUsage.cost_usd_micros / 1_000_000;
  }

  if (input + output + cacheRead + cacheWrite === 0 && costTotal === null) {
    return null;
  }

  const provider = inferProvider(model, harness);
  const normalizedModel = normalizeModelName(model, provider);
  const usage = {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
  };
  if (costTotal !== null) {
    usage.cost = { total: costTotal };
  }

  return {
    type: 'usage',
    id: String(entryId || `${sessionId || 'session'}:${randomUUID()}`),
    timestamp: (now instanceof Date ? now : new Date(now)).toISOString(),
    provider,
    model: normalizedModel,
    usage,
  };
}

export function diffCumulativeUsage(current, previous) {
  if (!current || typeof current !== 'object') return null;
  const prev = previous && typeof previous === 'object' ? previous : {};
  const delta = {
    input_tokens: Math.max(0, nonNegativeInt(current.input_tokens ?? current.inputTokens) - nonNegativeInt(prev.input_tokens)),
    output_tokens: Math.max(0, nonNegativeInt(current.output_tokens ?? current.outputTokens) - nonNegativeInt(prev.output_tokens)),
    cache_read_tokens: Math.max(0, nonNegativeInt(current.cache_read_tokens ?? current.cacheReadTokens) - nonNegativeInt(prev.cache_read_tokens)),
    cache_write_tokens: Math.max(0, nonNegativeInt(current.cache_write_tokens ?? current.cacheWriteTokens ?? current.cache_creation_tokens) - nonNegativeInt(prev.cache_write_tokens)),
    reasoning_tokens: Math.max(0, nonNegativeInt(current.reasoning_tokens ?? current.reasoningTokens) - nonNegativeInt(prev.reasoning_tokens)),
    cost_usd_micros: Math.max(0, nonNegativeInt(current.cost_usd_micros) - nonNegativeInt(prev.cost_usd_micros)),
  };
  const nextSnapshot = {
    input_tokens: nonNegativeInt(current.input_tokens ?? current.inputTokens),
    output_tokens: nonNegativeInt(current.output_tokens ?? current.outputTokens),
    cache_read_tokens: nonNegativeInt(current.cache_read_tokens ?? current.cacheReadTokens),
    cache_write_tokens: nonNegativeInt(current.cache_write_tokens ?? current.cacheWriteTokens ?? current.cache_creation_tokens),
    reasoning_tokens: nonNegativeInt(current.reasoning_tokens ?? current.reasoningTokens),
    cost_usd_micros: nonNegativeInt(current.cost_usd_micros),
  };
  return { delta, nextSnapshot };
}

export function recordUsageTurn({
  sessionId,
  invocationId,
  harness,
  model,
  rawUsage,
  outputDir,
  env = process.env,
  now = new Date(),
}) {
  try {
    const dir = outputDir ?? resolveUsageDir(env);
    if (!dir) return null;

    const sid = String(sessionId ?? '').trim();
    if (!sid) return null;

    const entry = buildPiUsageEntry({
      sessionId: sid,
      entryId: invocationId ? `${sid}:${invocationId}:${Date.now()}` : `${sid}:${randomUUID()}`,
      harness,
      model,
      rawUsage,
      now,
    });
    if (!entry) return null;

    mkdirSync(dir, { recursive: true });
    const safeName = sid.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = join(dir, `${safeName}.jsonl`);
    if (!existsSync(filePath)) {
      appendFileSync(filePath, `${JSON.stringify({ type: 'session', id: sid })}\n`);
    }
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`);
    return { filePath, entry };
  } catch {
    // Best-effort local usage log for T3 Usage dashboard; never fail a turn.
    return null;
  }
}
