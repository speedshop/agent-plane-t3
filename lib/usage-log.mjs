import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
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
    rawUsage.cached_input_tokens !== undefined || rawUsage.cachedInputTokens !== undefined;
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
  // OpenAI/Codex reports `input_tokens` inclusive of `cached_input_tokens`; Anthropic/Pi report uncached `input_tokens` separately.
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
  const delta = {
    input_tokens: Math.max(0, nonNegativeInt(current.input_tokens ?? current.inputTokens) - nonNegativeInt(prev.input_tokens)),
    output_tokens: Math.max(0, nonNegativeInt(current.output_tokens ?? current.outputTokens) - nonNegativeInt(prev.output_tokens)),
    cache_read_tokens: Math.max(0, curCacheRead - nonNegativeInt(prev.cache_read_tokens)),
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

    // Explicit Pi outputDir override (used by tests / custom sinks).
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

    // Poka-yoke: dispatch strictly by known harness sink — never silently fall through to Pi.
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
    // Best-effort local usage log for T3 Usage dashboard; never fail a turn.
    return null;
  }
}
