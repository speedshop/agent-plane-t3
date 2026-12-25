import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const SUPPORTED_USAGE_HARNESSES = Object.freeze(['pi', 'claude', 'codex', 'agy']);

const HARNESS_TO_SINK = Object.freeze({
  pi: 'pi',
  claude: 'claude',
  codex: 'codex',
  agy: 'antigravity',
  antigravity: 'antigravity',
});

export function resolveUsageSink(harness) {
  const normalized = String(harness ?? '').trim().toLowerCase();
  return Object.hasOwn(HARNESS_TO_SINK, normalized) ? HARNESS_TO_SINK[normalized] : null;
}

function resolveHomeDir(env = process.env) {
  return (env.HOME ?? '').trim() || homedir();
}

function nonNegativeInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function encodeVarint(value) {
  let n = BigInt(Math.max(0, Math.trunc(value)));
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Uint8Array.from(bytes);
}

function concatBytes(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function encodeVarintField(fieldNumber, value) {
  if (!Number.isFinite(value) || value <= 0) return new Uint8Array(0);
  return concatBytes([encodeVarint(fieldNumber * 8), encodeVarint(value)]);
}

function encodeBytesField(fieldNumber, bytes) {
  if (!bytes || bytes.length === 0) return new Uint8Array(0);
  return concatBytes([encodeVarint(fieldNumber * 8 + 2), encodeVarint(bytes.length), bytes]);
}

function encodeStringField(fieldNumber, text) {
  const value = String(text ?? '').trim();
  if (!value) return new Uint8Array(0);
  return encodeBytesField(fieldNumber, Buffer.from(value, 'utf8'));
}

export function encodeAntigravityStepMetadata({ timestampMs, model, tokens, dedupeId }) {
  const seconds = Math.floor(timestampMs / 1000);
  const nanos = Math.max(0, Math.trunc((timestampMs % 1000) * 1_000_000));
  const timestampMsg = concatBytes([
    encodeVarintField(1, seconds),
    encodeVarintField(2, nanos),
  ]);
  const modelMsg = concatBytes([
    encodeStringField(8, model),
    encodeStringField(12, model),
  ]);
  const usageMsg = concatBytes([
    encodeVarintField(2, tokens.uncachedInput),
    encodeVarintField(3, tokens.output),
    encodeVarintField(4, tokens.cacheWrite),
    encodeVarintField(5, tokens.cacheRead),
    encodeVarintField(9, tokens.reasoning),
    encodeStringField(11, dedupeId),
  ]);
  return concatBytes([
    encodeBytesField(1, timestampMsg),
    encodeBytesField(9, usageMsg),
    encodeBytesField(24, modelMsg),
  ]);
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
  const piDir = (env.PI_CODING_AGENT_DIR ?? '').trim() || join(resolveHomeDir(env), '.pi', 'agent');
  return join(piDir, 'sessions', 'agent-plane');
}

function resolveClaudeUsageDir(env = process.env) {
  const claudeDir = (env.CLAUDE_CONFIG_DIR ?? '').trim() || join(resolveHomeDir(env), '.claude');
  return join(claudeDir, 'projects', 'agent-plane');
}

function resolveCodexUsageDir(env = process.env, now = new Date()) {
  const codexDir = (env.CODEX_HOME ?? '').trim() || join(resolveHomeDir(env), '.codex');
  const d = now instanceof Date ? now : new Date(now);
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return join(codexDir, 'sessions', yyyy, mm, dd);
}

export function resolveAntigravityUsageDir(env = process.env) {
  const configured = String(env.ANTIGRAVITY_DATA_DIR ?? '')
    .split(',')
    .map((v) => v.trim())
    .find(Boolean);
  const root = configured || join(resolveHomeDir(env), '.gemini', 'antigravity');
  return join(root, 'conversations');
}

function extractUsageTokens(rawUsage) {
  const rawInput = nonNegativeInt(rawUsage.input_tokens ?? rawUsage.inputTokens ?? rawUsage.input);
  const output = nonNegativeInt(rawUsage.output_tokens ?? rawUsage.outputTokens ?? rawUsage.output);
  const hasCachedInputField =
    typeof rawUsage.input_includes_cache_read === 'boolean'
      ? rawUsage.input_includes_cache_read
      : rawUsage.cached_input_tokens !== undefined || rawUsage.cachedInputTokens !== undefined;
  const cacheRead = nonNegativeInt(
    rawUsage.cache_read_tokens ??
      rawUsage.cacheReadTokens ??
      rawUsage.cached_input_tokens ??
      rawUsage.cachedInputTokens ??
      rawUsage.cache_read_input_tokens ??
      rawUsage.cacheRead,
  );
  const cacheWrite = nonNegativeInt(
    rawUsage.cache_write_tokens ??
      rawUsage.cacheWriteTokens ??
      rawUsage.cache_creation_tokens ??
      rawUsage.cache_creation_input_tokens ??
      rawUsage.cache_write_input_tokens ??
      rawUsage.cacheWrite,
  );
  const reasoning = Math.min(
    output,
    nonNegativeInt(
      rawUsage.reasoning_tokens ??
        rawUsage.reasoningTokens ??
        rawUsage.reasoning_output_tokens ??
        rawUsage.reasoning,
    ),
  );
  // VENDOR: OpenAI/Codex reports `input_tokens` inclusive of `cached_input_tokens`; Anthropic/Pi report uncached `input_tokens` separately.
  const uncachedInput =
    hasCachedInputField && rawInput >= cacheRead ? rawInput - cacheRead : rawInput;
  const totalInput = hasCachedInputField ? rawInput : rawInput + cacheRead + cacheWrite;

  let costTotal = null;
  if (rawUsage.cost && typeof rawUsage.cost === 'object' && typeof rawUsage.cost.amount === 'number' && rawUsage.cost.amount > 0) {
    costTotal = rawUsage.cost.amount;
  } else if (typeof rawUsage.cost_usd === 'number' && Number.isFinite(rawUsage.cost_usd) && rawUsage.cost_usd > 0) {
    costTotal = rawUsage.cost_usd;
  } else if (typeof rawUsage.cost_usd_micros === 'number' && Number.isFinite(rawUsage.cost_usd_micros) && rawUsage.cost_usd_micros > 0) {
    costTotal = rawUsage.cost_usd_micros / 1_000_000;
  }

  return { uncachedInput, totalInput, output, cacheRead, cacheWrite, reasoning, costTotal };
}

export function buildPiUsageEntry({ sessionId, entryId, harness, model, rawUsage, now = new Date() }) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;

  const { uncachedInput, output, cacheRead, cacheWrite, reasoning, costTotal } = extractUsageTokens(rawUsage);

  if (uncachedInput + output + cacheRead + cacheWrite === 0 && costTotal === null) {
    return null;
  }

  const provider = inferProvider(model, harness);
  const normalizedModel = normalizeModelName(model, provider);
  const usage = {
    input: uncachedInput,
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
  const curCacheRead = nonNegativeInt(
    current.cache_read_tokens ??
      current.cacheReadTokens ??
      current.cached_input_tokens ??
      current.cachedInputTokens ??
      current.cache_read_input_tokens,
  );
  const curCacheWrite = nonNegativeInt(
    current.cache_write_tokens ??
      current.cacheWriteTokens ??
      current.cache_creation_tokens ??
      current.cache_creation_input_tokens ??
      current.cache_write_input_tokens,
  );
  const curReasoning = nonNegativeInt(
    current.reasoning_tokens ?? current.reasoningTokens ?? current.reasoning_output_tokens,
  );
  const hasCachedInputField =
    current.cached_input_tokens !== undefined || current.cachedInputTokens !== undefined;
  const deltaCacheRead = Math.max(0, curCacheRead - nonNegativeInt(prev.cache_read_tokens));
  const delta = {
    input_tokens: Math.max(0, nonNegativeInt(current.input_tokens ?? current.inputTokens) - nonNegativeInt(prev.input_tokens)),
    output_tokens: Math.max(0, nonNegativeInt(current.output_tokens ?? current.outputTokens) - nonNegativeInt(prev.output_tokens)),
    cache_read_tokens: deltaCacheRead,
    ...(hasCachedInputField ? { cached_input_tokens: deltaCacheRead } : {}),
    cache_write_tokens: Math.max(0, curCacheWrite - nonNegativeInt(prev.cache_write_tokens)),
    reasoning_tokens: Math.max(0, curReasoning - nonNegativeInt(prev.reasoning_tokens)),
    cost_usd_micros: Math.max(0, nonNegativeInt(current.cost_usd_micros) - nonNegativeInt(prev.cost_usd_micros)),
  };
  const nextSnapshot = {
    input_tokens: nonNegativeInt(current.input_tokens ?? current.inputTokens),
    output_tokens: nonNegativeInt(current.output_tokens ?? current.outputTokens),
    cache_read_tokens: curCacheRead,
    cache_write_tokens: curCacheWrite,
    reasoning_tokens: curReasoning,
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
    if (env.AP_T3_DISABLE_USAGE_LOG === '1' && !outputDir) return null;

    const sid = String(sessionId ?? '').trim();
    if (!sid || !rawUsage || typeof rawUsage !== 'object') return null;

    const safeName = sid.replace(/[^a-zA-Z0-9._-]/g, '_');
    const nowDate = now instanceof Date ? now : new Date(now);
    const ts = nowDate.toISOString();
    const timestampMs = nowDate.getTime();
    const entryId = invocationId ? `${sid}:${invocationId}:${Date.now()}` : `${sid}:${randomUUID()}`;
    const explicitDir = outputDir ?? ((env.AP_T3_USAGE_DIR ?? '').trim() || null);

    if (explicitDir) {
      const entry = buildPiUsageEntry({
        sessionId: sid,
        entryId,
        harness,
        model,
        rawUsage,
        now: nowDate,
      });
      if (!entry) return null;

      mkdirSync(explicitDir, { recursive: true });
      const filePath = join(explicitDir, `${safeName}.jsonl`);
      if (!existsSync(filePath)) {
        appendFileSync(filePath, `${JSON.stringify({ type: 'session', id: sid })}\n`);
      }
      appendFileSync(filePath, `${JSON.stringify(entry)}\n`);
      return { filePath, entry };
    }

    const sink = resolveUsageSink(harness);
    if (!sink) return null;

    if (sink === 'claude') {
      const tokens = extractUsageTokens(rawUsage);
      if (tokens.uncachedInput + tokens.output + tokens.cacheRead + tokens.cacheWrite === 0 && tokens.costTotal === null) {
        return null;
      }
      const dir = resolveClaudeUsageDir(env);
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, `${safeName}.jsonl`);
      const normalizedModel = normalizeModelName(model, 'anthropic');
      const entry = {
        type: 'assistant',
        sessionId: sid,
        timestamp: ts,
        requestId: entryId,
        ...(tokens.costTotal !== null ? { costUSD: tokens.costTotal } : {}),
        message: {
          id: entryId,
          model: normalizedModel,
          usage: {
            input_tokens: tokens.uncachedInput,
            output_tokens: tokens.output,
            cache_read_input_tokens: tokens.cacheRead,
            cache_creation_input_tokens: tokens.cacheWrite,
            ...(tokens.reasoning > 0 ? { output_tokens_details: { thinking_tokens: tokens.reasoning } } : {}),
          },
        },
      };
      appendFileSync(filePath, `${JSON.stringify(entry)}\n`);
      return { filePath, entry };
    }

    if (sink === 'codex') {
      const tokens = extractUsageTokens(rawUsage);
      if (tokens.totalInput + tokens.output + tokens.cacheRead + tokens.cacheWrite === 0 && tokens.costTotal === null) {
        return null;
      }
      const dir = resolveCodexUsageDir(env, nowDate);
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, `rollout-${safeName}.jsonl`);
      const normalizedModel = normalizeModelName(model, 'openai');
      const lines = [];
      if (!existsSync(filePath)) {
        lines.push(JSON.stringify({
          type: 'session_meta',
          timestamp: ts,
          payload: { id: sid, model_provider: 'openai' },
        }));
      }
      lines.push(JSON.stringify({
        type: 'turn_context',
        timestamp: ts,
        payload: { model: normalizedModel, turn_id: String(invocationId || entryId) },
      }));
      const entry = {
        type: 'event_msg',
        timestamp: ts,
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: tokens.totalInput,
              cached_input_tokens: tokens.cacheRead,
              cache_write_input_tokens: tokens.cacheWrite,
              output_tokens: tokens.output,
              reasoning_output_tokens: tokens.reasoning,
            },
          },
        },
      };
      lines.push(JSON.stringify(entry));
      appendFileSync(filePath, `${lines.join('\n')}\n`);
      return { filePath, entry };
    }

    if (sink === 'antigravity') {
      const tokens = extractUsageTokens(rawUsage);
      if (tokens.uncachedInput + tokens.output + tokens.cacheRead + tokens.cacheWrite === 0) {
        return null;
      }
      const provider = inferProvider(model, 'agy');
      const normalizedModel = normalizeModelName(model, provider);
      const metadata = encodeAntigravityStepMetadata({
        timestampMs,
        model: normalizedModel,
        tokens,
        dedupeId: entryId,
      });
      const dir = resolveAntigravityUsageDir(env);
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, `${safeName}.db`);
      const db = new DatabaseSync(filePath);
      try {
        db.exec('PRAGMA journal_mode = DELETE');
        db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY AUTOINCREMENT, metadata BLOB NOT NULL)');
        db.prepare('INSERT INTO steps (metadata) VALUES (?)').run(metadata);
      } finally {
        db.close();
      }
      const entry = {
        provider: 'antigravity',
        sessionId: sid,
        timestamp: ts,
        model: normalizedModel,
        dedupeId: entryId,
        usage: {
          input: tokens.uncachedInput,
          output: tokens.output,
          cacheRead: tokens.cacheRead,
          cacheWrite: tokens.cacheWrite,
          reasoning: tokens.reasoning,
        },
      };
      return { filePath, entry };
    }

    if (sink === 'pi') {
      const dir = resolveUsageDir(env);
      if (!dir) return null;

      const entry = buildPiUsageEntry({
        sessionId: sid,
        entryId,
        harness,
        model,
        rawUsage,
        now: nowDate,
      });
      if (!entry) return null;

      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, `${safeName}.jsonl`);
      if (!existsSync(filePath)) {
        appendFileSync(filePath, `${JSON.stringify({ type: 'session', id: sid })}\n`);
      }
      appendFileSync(filePath, `${JSON.stringify(entry)}\n`);
      return { filePath, entry };
    }

    return null;
  } catch {
    return null;
  }
}

const AP_SESSION_ROLLOUT_RE = /^rollout-([0-9a-f]{32})\.jsonl$/;

function resolveCodexSessionsRoot(env = process.env) {
  const codexDir = (env.CODEX_HOME ?? '').trim() || join(resolveHomeDir(env), '.codex');
  return join(codexDir, 'sessions');
}

function listCodexSessionRolloutFiles(sessionsRoot) {
  const results = [];
  if (!existsSync(sessionsRoot)) return results;
  let years;
  try {
    years = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const y of years) {
    if (!y.isDirectory() || !/^\d{4}$/.test(y.name)) continue;
    const yPath = join(sessionsRoot, y.name);
    let months;
    try {
      months = readdirSync(yPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const m of months) {
      if (!m.isDirectory() || !/^\d{2}$/.test(m.name)) continue;
      const mPath = join(yPath, m.name);
      let days;
      try {
        days = readdirSync(mPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of days) {
        if (!d.isDirectory() || !/^\d{2}$/.test(d.name)) continue;
        const dPath = join(mPath, d.name);
        let files;
        try {
          files = readdirSync(dPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const f of files) {
          if (!f.isFile()) continue;
          const match = AP_SESSION_ROLLOUT_RE.exec(f.name);
          if (!match) continue;
          results.push({ sessionId: match[1], filePath: join(dPath, f.name) });
        }
      }
    }
  }
  return results;
}

/**
 * Atomically writes exact per-request Broker InferenceCall entries for a Codex
 * session into `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<sessionId>.jsonl`.
 * Idempotent: replaces any previously written cumulative or turn-aggregated
 * rollout file(s) for the same session ID and removes stale cross-day duplicates.
 */
export function syncCodexSessionUsageCalls({
  sessionId,
  calls,
  fallbackModel = 'gpt-6.3-astra',
  env = process.env,
}) {
  try {
    if (env.AP_T3_DISABLE_USAGE_LOG === '1') return null;
    const sid = String(sessionId ?? '').trim();
    if (!sid || !Array.isArray(calls) || calls.length === 0) return null;

    const safeName = sid.replace(/[^a-zA-Z0-9._-]/g, '_');
    const sorted = [...calls]
      .filter((c) => c && typeof c === 'object')
      .sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));

    const byDate = new Map();
    for (const call of sorted) {
      const rawIn = nonNegativeInt(call.input_tokens);
      const out = nonNegativeInt(call.output_tokens);
      const cacheRead = nonNegativeInt(call.cache_read_tokens ?? call.cached_input_tokens);
      if (rawIn + out + cacheRead === 0) continue;

      const includesCache = call.input_includes_cache_read !== false;
      const totalInput = includesCache ? rawIn : rawIn + cacheRead;
      const tsDate = call.finished_at ? new Date(call.finished_at) : new Date();
      const validDate = Number.isNaN(tsDate.getTime()) ? new Date() : tsDate;
      const dateDir = resolveCodexUsageDir(env, validDate);
      if (!byDate.has(dateDir)) byDate.set(dateDir, []);
      byDate.get(dateDir).push({
        number: Number(call.number) || 0,
        ts: validDate.toISOString(),
        model: normalizeModelName(call.model_id || fallbackModel, 'openai'),
        totalInput,
        cacheRead: Math.min(cacheRead, totalInput),
        output: out,
      });
    }

    if (byDate.size === 0) return null;

    const writtenFiles = [];
    const expectedPaths = new Set();
    for (const [dir, entries] of byDate.entries()) {
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, `rollout-${safeName}.jsonl`);
      expectedPaths.add(filePath);
      const lines = [
        JSON.stringify({
          type: 'session_meta',
          timestamp: entries[0].ts,
          payload: { id: sid, model_provider: 'openai' },
        }),
      ];
      const running = {
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
      };
      for (const e of entries) {
        const lastUsage = {
          input_tokens: e.totalInput,
          cached_input_tokens: e.cacheRead,
          cache_write_input_tokens: 0,
          output_tokens: e.output,
          reasoning_output_tokens: 0,
          total_tokens: e.totalInput + e.output,
        };
        running.input_tokens += lastUsage.input_tokens;
        running.cached_input_tokens += lastUsage.cached_input_tokens;
        running.output_tokens += lastUsage.output_tokens;
        running.total_tokens += lastUsage.total_tokens;
        lines.push(
          JSON.stringify({
            type: 'turn_context',
            timestamp: e.ts,
            payload: { model: e.model, turn_id: `${sid}:call:${e.number}` },
          }),
        );
        lines.push(
          JSON.stringify({
            type: 'event_msg',
            timestamp: e.ts,
            payload: {
              type: 'token_count',
              info: {
                last_token_usage: lastUsage,
                total_token_usage: { ...running },
              },
            },
          }),
        );
      }
      const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmpPath, `${lines.join('\n')}\n`, 'utf8');
      renameSync(tmpPath, filePath);
      writtenFiles.push(filePath);
    }

    const sessionsRoot = resolveCodexSessionsRoot(env);
    for (const existing of listCodexSessionRolloutFiles(sessionsRoot)) {
      if (existing.sessionId === sid && !expectedPaths.has(existing.filePath)) {
        try {
          unlinkSync(existing.filePath);
        } catch {
        }
      }
    }

    return { sessionId: sid, files: writtenFiles, callCount: sorted.length };
  } catch {
    return null;
  }
}

/**
 * Scans `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<32hex>.jsonl` and repairs
 * each Agent Plane Codex session file from Broker's authoritative per-request
 * inference calls. Non-Agent-Plane rollout files are left untouched.
 */
export async function repairCodexUsageLogs({ fetchCalls, env = process.env } = {}) {
  const summary = { scanned: 0, repaired: 0, skipped: 0, errors: 0 };
  if (env.AP_T3_DISABLE_USAGE_LOG === '1' || typeof fetchCalls !== 'function') {
    return summary;
  }
  const sessionsRoot = resolveCodexSessionsRoot(env);
  const files = listCodexSessionRolloutFiles(sessionsRoot);
  const sessionIds = [...new Set(files.map((f) => f.sessionId))];
  summary.scanned = sessionIds.length;
  for (const sessionId of sessionIds) {
    try {
      const calls = await fetchCalls(sessionId);
      if (Array.isArray(calls) && calls.length > 0) {
        const res = syncCodexSessionUsageCalls({ sessionId, calls, env });
        if (res) {
          summary.repaired += 1;
        } else {
          summary.skipped += 1;
        }
      } else {
        summary.skipped += 1;
      }
    } catch {
      summary.errors += 1;
    }
  }
  return summary;
}

const AP_SESSION_JSONL_RE = /^([0-9a-f]{32})\.jsonl$/;

function listSessionJsonlFiles(dir) {
  const results = [];
  if (!dir || !existsSync(dir)) return results;
  let files;
  try {
    files = readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const f of files) {
    if (!f.isFile()) continue;
    const match = AP_SESSION_JSONL_RE.exec(f.name);
    if (!match) continue;
    results.push({ sessionId: match[1], filePath: join(dir, f.name) });
  }
  return results;
}

function normalizeBrokerCallTokens(call) {
  const rawIn = nonNegativeInt(call.input_tokens);
  const out = nonNegativeInt(call.output_tokens);
  const cacheRead = nonNegativeInt(call.cache_read_tokens ?? call.cached_input_tokens);
  const cacheWrite = nonNegativeInt(call.cache_creation_tokens ?? call.cache_creation_input_tokens ?? call.cache_write_tokens);
  const includesCache = call.input_includes_cache_read === true;
  const uncachedInput = includesCache && rawIn >= cacheRead ? rawIn - cacheRead : rawIn;
  return { uncachedInput, out, cacheRead, cacheWrite };
}

function writeFileAtomically(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, filePath);
}

/**
 * Atomically writes exact per-request Broker InferenceCall entries for a Pi
 * session into `$PI_CODING_AGENT_DIR/sessions/agent-plane/<sessionId>.jsonl`.
 * Omits Broker cost estimates so T3 prices each request from LiteLLM rates
 * without multi-call context-tier inflation.
 */
export function syncPiSessionUsageCalls({
  sessionId,
  calls,
  fallbackModel = 'unknown',
  env = process.env,
}) {
  try {
    if (env.AP_T3_DISABLE_USAGE_LOG === '1') return null;
    const sid = String(sessionId ?? '').trim();
    if (!sid || !Array.isArray(calls) || calls.length === 0) return null;

    const dir = resolveUsageDir(env);
    if (!dir) return null;

    const sorted = [...calls]
      .filter((c) => c && typeof c === 'object')
      .sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));

    const lines = [JSON.stringify({ type: 'session', id: sid })];
    let count = 0;
    for (const call of sorted) {
      const { uncachedInput, out, cacheRead, cacheWrite } = normalizeBrokerCallTokens(call);
      if (uncachedInput + out + cacheRead + cacheWrite === 0) continue;

      const tsDate = call.finished_at ? new Date(call.finished_at) : new Date();
      const validDate = Number.isNaN(tsDate.getTime()) ? new Date() : tsDate;
      const modelId = call.model_id || fallbackModel;
      const provider = inferProvider(modelId, 'pi');
      const normalizedModel = normalizeModelName(modelId, provider);
      const entry = {
        type: 'usage',
        id: `${sid}:call:${Number(call.number) || count + 1}`,
        timestamp: validDate.toISOString(),
        provider,
        model: normalizedModel,
        usage: {
          input: uncachedInput,
          output: out,
          cacheRead,
          cacheWrite,
          reasoning: 0,
        },
      };
      lines.push(JSON.stringify(entry));
      count += 1;
    }

    if (count === 0) return null;

    mkdirSync(dir, { recursive: true });
    const safeName = sid.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = join(dir, `${safeName}.jsonl`);
    writeFileAtomically(filePath, `${lines.join('\n')}\n`);
    return { sessionId: sid, files: [filePath], callCount: count };
  } catch {
    return null;
  }
}

/**
 * Atomically writes exact per-request Broker InferenceCall entries for a Claude
 * session into `$CLAUDE_CONFIG_DIR/projects/agent-plane/<sessionId>.jsonl`.
 * Preserves cache_creation_input_tokens and omits Broker cost estimates so T3
 * prices each request accurately from LiteLLM rates.
 */
export function syncClaudeSessionUsageCalls({
  sessionId,
  calls,
  fallbackModel = 'unknown',
  env = process.env,
}) {
  try {
    if (env.AP_T3_DISABLE_USAGE_LOG === '1') return null;
    const sid = String(sessionId ?? '').trim();
    if (!sid || !Array.isArray(calls) || calls.length === 0) return null;

    const sorted = [...calls]
      .filter((c) => c && typeof c === 'object')
      .sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));

    const lines = [];
    for (const call of sorted) {
      const { uncachedInput, out, cacheRead, cacheWrite } = normalizeBrokerCallTokens(call);
      if (uncachedInput + out + cacheRead + cacheWrite === 0) continue;

      const tsDate = call.finished_at ? new Date(call.finished_at) : new Date();
      const validDate = Number.isNaN(tsDate.getTime()) ? new Date() : tsDate;
      const normalizedModel = normalizeModelName(call.model_id || fallbackModel, 'anthropic');
      const entryId = `${sid}:call:${Number(call.number) || lines.length + 1}`;
      const entry = {
        type: 'assistant',
        sessionId: sid,
        timestamp: validDate.toISOString(),
        requestId: entryId,
        message: {
          id: entryId,
          model: normalizedModel,
          usage: {
            input_tokens: uncachedInput,
            output_tokens: out,
            cache_read_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheWrite,
          },
        },
      };
      lines.push(JSON.stringify(entry));
    }

    if (lines.length === 0) return null;

    const dir = resolveClaudeUsageDir(env);
    mkdirSync(dir, { recursive: true });
    const safeName = sid.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = join(dir, `${safeName}.jsonl`);
    writeFileAtomically(filePath, `${lines.join('\n')}\n`);
    return { sessionId: sid, files: [filePath], callCount: lines.length };
  } catch {
    return null;
  }
}

export function syncSessionUsageCalls({ harness, sessionId, calls, fallbackModel, env = process.env }) {
  const sink = resolveUsageSink(harness);
  if (sink === 'codex') return syncCodexSessionUsageCalls({ sessionId, calls, fallbackModel, env });
  if (sink === 'pi') return syncPiSessionUsageCalls({ sessionId, calls, fallbackModel, env });
  if (sink === 'claude') return syncClaudeSessionUsageCalls({ sessionId, calls, fallbackModel, env });
  return null;
}

/**
 * Repairs Agent Plane Codex, Pi, and Claude usage logs from Broker's
 * authoritative per-request inference calls. Non-Agent-Plane files are left untouched.
 */
export async function repairUsageLogs({ fetchCalls, harnesses = ['codex', 'pi', 'claude'], env = process.env } = {}) {
  const summary = { scanned: 0, repaired: 0, skipped: 0, errors: 0 };
  if (env.AP_T3_DISABLE_USAGE_LOG === '1' || typeof fetchCalls !== 'function') {
    return summary;
  }

  const targets = [];
  if (harnesses.includes('codex')) {
    const codexFiles = listCodexSessionRolloutFiles(resolveCodexSessionsRoot(env));
    for (const sid of new Set(codexFiles.map((f) => f.sessionId))) {
      targets.push({ harness: 'codex', sessionId: sid });
    }
  }
  if (harnesses.includes('pi')) {
    const piFiles = listSessionJsonlFiles(resolveUsageDir(env));
    for (const sid of new Set(piFiles.map((f) => f.sessionId))) {
      targets.push({ harness: 'pi', sessionId: sid });
    }
  }
  if (harnesses.includes('claude')) {
    const claudeFiles = listSessionJsonlFiles(resolveClaudeUsageDir(env));
    for (const sid of new Set(claudeFiles.map((f) => f.sessionId))) {
      targets.push({ harness: 'claude', sessionId: sid });
    }
  }

  summary.scanned = targets.length;
  for (const { harness, sessionId } of targets) {
    try {
      const calls = await fetchCalls(sessionId);
      if (Array.isArray(calls) && calls.length > 0) {
        const res = syncSessionUsageCalls({ harness, sessionId, calls, env });
        if (res) {
          summary.repaired += 1;
        } else {
          summary.skipped += 1;
        }
      } else {
        summary.skipped += 1;
      }
    } catch {
      summary.errors += 1;
    }
  }
  return summary;
}
