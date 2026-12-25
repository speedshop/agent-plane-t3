import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  SUPPORTED_USAGE_HARNESSES,
  buildPiUsageEntry,
  diffCumulativeUsage,
  inferProvider,
  recordUsageTurn,
  repairCodexUsageLogs,
  repairUsageLogs,
  resolveUsageSink,
  syncClaudeSessionUsageCalls,
  syncCodexSessionUsageCalls,
  syncPiSessionUsageCalls,
} from '../lib/usage-log.mjs';

function decodeProtobufFields(bytes) {
  let offset = 0;
  const result = new Map();
  const readVarint = () => {
    let shift = 0n;
    let value = 0n;
    while (offset < bytes.length) {
      const byte = bytes[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return Number(value);
      shift += 7n;
    }
    throw new Error('Truncated varint');
  };
  while (offset < bytes.length) {
    const tag = readVarint();
    const fieldNumber = Math.floor(tag / 8);
    const wire = tag % 8;
    let val;
    if (wire === 0) {
      val = readVarint();
    } else if (wire === 2) {
      const len = readVarint();
      val = bytes.subarray(offset, offset + len);
      offset += len;
    } else {
      throw new Error(`Unsupported wire type ${wire}`);
    }
    const list = result.get(fieldNumber);
    if (list) list.push(val);
    else result.set(fieldNumber, [val]);
  }
  return result;
}

describe('T3 Pi-format usage log (BUG-012)', () => {
  it('infers provider from model and harness', () => {
    assert.equal(inferProvider('claude-opus-5-5', 'pi'), 'anthropic');
    assert.equal(inferProvider('gpt-6.3-astra', 'codex'), 'openai');
    assert.equal(inferProvider('gemini-4-carbon', 'agy'), 'google');
    assert.equal(inferProvider('anthropic/claude-haiku-5-5', 'claude'), 'anthropic');
  });

  it('writes Pi-compatible session header and usage entries for T3 Usage dashboard', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ap-t3-usage-test-'));
    try {
      const r1 = recordUsageTurn({
        sessionId: 'sess-abc-123',
        invocationId: 'inv-1',
        harness: 'claude',
        model: 'claude-haiku-5-5',
        rawUsage: {
          input_tokens: 1200,
          output_tokens: 300,
          cache_read_tokens: 500,
          cost_usd_micros: 2500,
        },
        outputDir: dir,
        now: new Date('2026-12-16T03:00:00.000Z'),
      });
      assert.ok(r1);

      const r2 = recordUsageTurn({
        sessionId: 'sess-abc-123',
        invocationId: 'inv-2',
        harness: 'claude',
        model: 'claude-opus-5-5',
        rawUsage: {
          input_tokens: 800,
          output_tokens: 200,
          cost_usd_micros: 4000,
        },
        outputDir: dir,
        now: new Date('2026-12-16T03:01:00.000Z'),
      });
      assert.ok(r2);

      const lines = readFileSync(r1.filePath, 'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(lines.length, 3);
      assert.deepEqual(lines[0], { type: 'session', id: 'sess-abc-123' });
      assert.equal(lines[1].type, 'usage');
      assert.equal(lines[1].provider, 'anthropic');
      assert.equal(lines[1].model, 'claude-haiku-5-5');
      assert.deepEqual(lines[1].usage, {
        input: 1200,
        output: 300,
        cacheRead: 500,
        cacheWrite: 0,
        reasoning: 0,
        cost: { total: 0.0025 },
      });
      assert.equal(lines[2].model, 'claude-opus-5-5');
      assert.equal(lines[2].usage.cost.total, 0.004);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('diffs cumulative session usage without double counting', () => {
    const first = diffCumulativeUsage(
      { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 100, cost_usd_micros: 1500 },
      null,
    );
    assert.deepEqual(first.delta, {
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 100,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      cost_usd_micros: 1500,
    });

    const second = diffCumulativeUsage(
      { input_tokens: 1600, output_tokens: 350, cache_read_tokens: 100, cost_usd_micros: 2400 },
      first.nextSnapshot,
    );
    assert.deepEqual(second.delta, {
      input_tokens: 600,
      output_tokens: 150,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      cost_usd_micros: 900,
    });

    const zeroEntry = buildPiUsageEntry({
      sessionId: 's1',
      harness: 'pi',
      model: 'claude-haiku-5-5',
      rawUsage: { input_tokens: 0, output_tokens: 0, cost_usd_micros: 0 },
    });
    assert.equal(zeroEntry, null);
  });

  it('SWARM2-005: preserves cached_input_tokens and routes claude/codex/pi turns to native T3 usage directories', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'ap-t3-usage-home-'));
    try {
      const env = {
        CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'),
        CODEX_HOME: join(fakeHome, '.codex'),
        PI_CODING_AGENT_DIR: join(fakeHome, '.pi', 'agent'),
      };

      const claudeRes = recordUsageTurn({
        sessionId: 'sess-claude-1',
        invocationId: 'inv-c1',
        harness: 'claude',
        model: 'claude-sonnet-5-5',
        rawUsage: {
          input_tokens: 1500,
          output_tokens: 400,
          cache_read_tokens: 25000,
          cache_write_tokens: 1200,
          cost_usd: 0.042,
        },
        env,
        now: new Date('2026-12-17T01:00:00.000Z'),
      });
      assert.ok(claudeRes);
      assert.ok(claudeRes.filePath.startsWith(join(fakeHome, '.claude', 'projects', 'agent-plane')));
      const claudeLines = readFileSync(claudeRes.filePath, 'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(claudeLines.length, 1);
      assert.equal(claudeLines[0].type, 'assistant');
      assert.equal(claudeLines[0].sessionId, 'sess-claude-1');
      assert.equal(claudeLines[0].message.model, 'claude-sonnet-5-5');
      assert.equal(claudeLines[0].message.usage.input_tokens, 1500);
      assert.equal(claudeLines[0].message.usage.output_tokens, 400);
      assert.equal(claudeLines[0].message.usage.cache_read_input_tokens, 25000);
      assert.equal(claudeLines[0].message.usage.cache_creation_input_tokens, 1200);

      const codexRes = recordUsageTurn({
        sessionId: 'sess-codex-1',
        invocationId: 'inv-x1',
        harness: 'codex',
        model: 'gpt-6.3-astra',
        rawUsage: {
          input_tokens: 987996,
          output_tokens: 3805,
          cached_input_tokens: 283392,
        },
        env,
        now: new Date('2026-12-17T01:05:00.000Z'),
      });
      assert.ok(codexRes);
      assert.ok(codexRes.filePath.startsWith(join(fakeHome, '.codex', 'sessions', '2026', '12', '17')));
      const codexLines = readFileSync(codexRes.filePath, 'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(codexLines[0].type, 'session_meta');
      assert.equal(codexLines[0].payload.id, 'sess-codex-1');
      assert.equal(codexLines[1].type, 'turn_context');
      assert.equal(codexLines[1].payload.model, 'gpt-6.3-astra');
      assert.equal(codexLines[2].type, 'event_msg');
      assert.equal(codexLines[2].payload.type, 'token_count');
      assert.equal(codexLines[2].payload.info.last_token_usage.input_tokens, 987996);
      assert.equal(codexLines[2].payload.info.last_token_usage.cached_input_tokens, 283392);
      assert.equal(codexLines[2].payload.info.last_token_usage.output_tokens, 3805);

      const piEntry = buildPiUsageEntry({
        sessionId: 'sess-pi-1',
        harness: 'pi',
        model: 'gpt-6.3-astra',
        rawUsage: { input_tokens: 1000, output_tokens: 100, cached_input_tokens: 400 },
      });
      assert.equal(piEntry.usage.cacheRead, 400);
      assert.equal(piEntry.usage.input, 600);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('SWARM3-001: routes agy turns to native Antigravity SQLite conversations DB instead of Pi and never falls through unknown harnesses to Pi', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'ap-t3-usage-agy-'));
    try {
      const env = {
        HOME: fakeHome,
        CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'),
        CODEX_HOME: join(fakeHome, '.codex'),
        PI_CODING_AGENT_DIR: join(fakeHome, '.pi', 'agent'),
        ANTIGRAVITY_DATA_DIR: join(fakeHome, '.gemini', 'antigravity'),
      };

      const agyTurn1 = recordUsageTurn({
        sessionId: 'sess-agy-1',
        invocationId: 'inv-ag-1',
        harness: 'agy',
        model: 'google/gemini-4-neon',
        rawUsage: {
          input_tokens: 12000,
          output_tokens: 450,
          cache_read_tokens: 3000,
          cache_write_tokens: 500,
          reasoning_tokens: 120,
        },
        env,
        now: new Date('2026-12-17T01:30:00.000Z'),
      });
      assert.ok(agyTurn1);
      assert.ok(
        agyTurn1.filePath.startsWith(join(fakeHome, '.gemini', 'antigravity', 'conversations')),
        `expected agy usage under Antigravity conversations dir, got ${agyTurn1.filePath}`,
      );
      assert.ok(agyTurn1.filePath.endsWith('.db'), `expected SQLite .db file, got ${agyTurn1.filePath}`);
      assert.equal(
        existsSync(join(fakeHome, '.pi', 'agent', 'sessions', 'agent-plane', 'sess-agy-1.jsonl')),
        false,
        'agy turns must NEVER be written into Pi sessions dir',
      );

      const agyTurn2 = recordUsageTurn({
        sessionId: 'sess-agy-1',
        invocationId: 'inv-ag-2',
        harness: 'agy',
        model: 'gemini-4-carbon',
        rawUsage: {
          input_tokens: 8000,
          output_tokens: 300,
          cache_read_tokens: 1500,
        },
        env,
        now: new Date('2026-12-17T01:31:00.000Z'),
      });
      assert.ok(agyTurn2);
      assert.equal(agyTurn2.filePath, agyTurn1.filePath);

      const db = new DatabaseSync(agyTurn1.filePath, { readOnly: true });
      try {
        const rows = db.prepare('SELECT rowid AS row_id, idx, metadata AS data FROM steps ORDER BY rowid').all();
        assert.equal(rows.length, 2);

        const step0 = decodeProtobufFields(rows[0].data);
        const ts0 = decodeProtobufFields(step0.get(1)[0]);
        assert.equal(ts0.get(1)[0], Math.floor(Date.parse('2026-12-17T01:30:00.000Z') / 1000));
        const model0 = decodeProtobufFields(step0.get(24)[0]);
        assert.equal(Buffer.from(model0.get(12)[0]).toString('utf8'), 'gemini-4-neon');
        assert.equal(Buffer.from(model0.get(8)[0]).toString('utf8'), 'gemini-4-neon');
        const usage0 = decodeProtobufFields(step0.get(9)[0]);
        assert.equal(usage0.get(2)[0], 12000);
        assert.equal(usage0.get(3)[0], 450);
        assert.equal(usage0.get(4)[0], 500);
        assert.equal(usage0.get(5)[0], 3000);
        assert.equal(usage0.get(9)[0], 120);
        assert.ok(Buffer.from(usage0.get(11)[0]).toString('utf8').startsWith('sess-agy-1:inv-ag-1:'));

        const step1 = decodeProtobufFields(rows[1].data);
        const model1 = decodeProtobufFields(step1.get(24)[0]);
        assert.equal(Buffer.from(model1.get(12)[0]).toString('utf8'), 'gemini-4-carbon');
        const usage1 = decodeProtobufFields(step1.get(9)[0]);
        assert.equal(usage1.get(2)[0], 8000);
        assert.equal(usage1.get(3)[0], 300);
        assert.equal(usage1.get(5)[0], 1500);
      } finally {
        db.close();
      }

      const apT3Source = readFileSync(new URL('../bin/ap-t3.mjs', import.meta.url), 'utf8');
      const harnessKeys = [...apT3Source.matchAll(/^\s+(pi|claude|codex|agy):\s+\{\s+key:/gm)].map((m) => m[1]);
      assert.deepEqual([...harnessKeys].sort(), [...SUPPORTED_USAGE_HARNESSES].sort());
      const sinks = new Set(SUPPORTED_USAGE_HARNESSES.map((h) => resolveUsageSink(h)));
      assert.equal(sinks.size, SUPPORTED_USAGE_HARNESSES.length);
      assert.equal(sinks.has(null), false);

      const unknownRes = recordUsageTurn({
        sessionId: 'sess-unknown-1',
        invocationId: 'inv-u1',
        harness: 'future-harness',
        model: 'gemini-4-carbon',
        rawUsage: { input_tokens: 1000, output_tokens: 100 },
        env,
        now: new Date('2026-12-17T01:32:00.000Z'),
      });
      assert.equal(unknownRes, null);
      assert.equal(
        existsSync(join(fakeHome, '.pi', 'agent', 'sessions', 'agent-plane', 'sess-unknown-1.jsonl')),
        false,
        'unknown harness must never fall through to Pi',
      );
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
  it('diffCumulativeUsage preserves OpenAI cached_input_tokens semantics without double-counting into totalInput', () => {
    const turn1 = diffCumulativeUsage(
      { input_tokens: 405912, output_tokens: 5379, cached_input_tokens: 137600 },
      null,
    );
    const turn2 = diffCumulativeUsage(
      { input_tokens: 551027, output_tokens: 6902, cached_input_tokens: 158336 },
      turn1.nextSnapshot,
    );
    assert.equal(turn2.delta.input_tokens, 145115);
    assert.equal(turn2.delta.output_tokens, 1523);
    assert.equal(turn2.delta.cached_input_tokens, 20736);

    const fakeHome = mkdtempSync(join(tmpdir(), 'ap-t3-usage-diff-'));
    try {
      const res = recordUsageTurn({
        sessionId: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
        invocationId: 'inv-2',
        harness: 'codex',
        model: 'gpt-6.3-astra',
        rawUsage: turn2.delta,
        env: { HOME: fakeHome, CODEX_HOME: join(fakeHome, '.codex') },
        now: new Date('2026-12-24T16:33:15.000Z'),
      });
      const lines = readFileSync(res.filePath, 'utf8').trim().split('\n').map(JSON.parse);
      const usage = lines[2].payload.info.last_token_usage;
      assert.equal(usage.input_tokens, 145115);
      assert.equal(usage.cached_input_tokens, 20736);
      assert.equal(usage.output_tokens, 1523);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('syncCodexSessionUsageCalls writes one per-request token_count per Broker call and repairs inflated rollouts', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'ap-t3-usage-repair-'));
    const env = { HOME: fakeHome, CODEX_HOME: join(fakeHome, '.codex') };
    const sid = '55ef2135b1288afee25b2ef2760f474a';
    try {
      recordUsageTurn({
        sessionId: sid,
        invocationId: 'turn-1',
        harness: 'codex',
        model: 'gpt-6.3-astra',
        rawUsage: { input_tokens: 405912, output_tokens: 5379, cached_input_tokens: 137600 },
        env,
        now: new Date('2026-12-23T23:55:00.000Z'),
      });
      recordUsageTurn({
        sessionId: sid,
        invocationId: 'turn-2',
        harness: 'codex',
        model: 'gpt-6.3-astra',
        rawUsage: { input_tokens: 551027, output_tokens: 6902, cached_input_tokens: 158336 },
        env,
        now: new Date('2026-12-24T16:33:15.000Z'),
      });

      const day23Path = join(fakeHome, '.codex', 'sessions', '2026', '12', '23', `rollout-${sid}.jsonl`);
      const day24Dir = join(fakeHome, '.codex', 'sessions', '2026', '12', '24');
      assert.ok(existsSync(day23Path));

      const foreignPath = join(day24Dir, 'rollout-local-codex-session.jsonl');
      const { writeFileSync } = await import('node:fs');
      writeFileSync(foreignPath, '{"type":"session_meta","payload":{"id":"local-codex-session"}}\n');

      const brokerCalls = [
        {
          number: 1,
          route: 'responses',
          model_id: 'gpt-6.3-astra',
          input_tokens: 120000,
          output_tokens: 1800,
          cache_read_tokens: 80000,
          input_includes_cache_read: true,
          finished_at: '2026-12-24T16:05:00.000Z',
        },
        {
          number: 2,
          route: 'responses',
          model_id: 'gpt-6.3-astra',
          input_tokens: 140000,
          output_tokens: 2100,
          cache_read_tokens: 100000,
          input_includes_cache_read: true,
          finished_at: '2026-12-24T16:07:30.000Z',
        },
        {
          number: 3,
          route: 'responses',
          model_id: 'gpt-6.3-astra',
          input_tokens: 145115,
          output_tokens: 1523,
          cache_read_tokens: 110000,
          input_includes_cache_read: true,
          finished_at: '2026-12-24T16:33:10.000Z',
        },
      ];

      const fetched = [];
      const summary = await repairCodexUsageLogs({
        env,
        fetchCalls: async (sessionId) => {
          fetched.push(sessionId);
          return sessionId === sid ? brokerCalls : [];
        },
      });

      assert.deepEqual(fetched, [sid]);
      assert.equal(summary.repaired, 1);

      assert.equal(existsSync(day23Path), false);

      const repairedPath = join(day24Dir, `rollout-${sid}.jsonl`);
      const lines = readFileSync(repairedPath, 'utf8').trim().split('\n').map(JSON.parse);
      const tokenEvents = lines.filter((l) => l.type === 'event_msg' && l.payload?.type === 'token_count');
      assert.equal(tokenEvents.length, 3);
      assert.deepEqual(
        tokenEvents.map((e) => e.payload.info.last_token_usage.input_tokens),
        [120000, 140000, 145115],
      );
      assert.deepEqual(
        tokenEvents.map((e) => e.payload.info.last_token_usage.cached_input_tokens),
        [80000, 100000, 110000],
      );

      const secondSync = syncCodexSessionUsageCalls({ sessionId: sid, calls: brokerCalls, env });
      assert.ok(secondSync);
      const linesAfter = readFileSync(repairedPath, 'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(linesAfter.length, lines.length);

      assert.equal(
        readFileSync(foreignPath, 'utf8'),
        '{"type":"session_meta","payload":{"id":"local-codex-session"}}\n',
      );
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });


  it('syncCodexSessionUsageCalls emits running total_token_usage so identical consecutive calls are preserved', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'ap-t3-codex-cum-'));
    const env = { HOME: fakeHome, CODEX_HOME: join(fakeHome, '.codex') };
    const sid = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    try {
      const res = syncCodexSessionUsageCalls({
        sessionId: sid,
        env,
        calls: [
          { number: 1, route: 'responses', model_id: 'gpt-6.3-astra', input_tokens: 1000, output_tokens: 100, cache_read_tokens: 500, input_includes_cache_read: true, finished_at: '2026-12-25T10:00:00.000Z' },
          { number: 2, route: 'responses', model_id: 'gpt-6.3-astra', input_tokens: 1000, output_tokens: 100, cache_read_tokens: 500, input_includes_cache_read: true, finished_at: '2026-12-25T10:01:00.000Z' },
        ],
      });
      assert.ok(res);
      const lines = readFileSync(res.files[0], 'utf8').trim().split('\n').map(JSON.parse);
      const tokenEvents = lines.filter((l) => l.type === 'event_msg' && l.payload?.type === 'token_count');
      assert.equal(tokenEvents.length, 2);
      assert.equal(tokenEvents[0].payload.info.total_token_usage.input_tokens, 1000);
      assert.equal(tokenEvents[1].payload.info.total_token_usage.input_tokens, 2000);
      assert.equal(tokenEvents[1].payload.info.total_token_usage.output_tokens, 200);
      assert.equal(tokenEvents[1].payload.info.total_token_usage.cached_input_tokens, 1000);
      assert.equal(tokenEvents[1].payload.info.total_token_usage.total_tokens, 2200);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('syncPiSessionUsageCalls and syncClaudeSessionUsageCalls write per-request entries with cache_creation_tokens and repairUsageLogs repairs all harnesses', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'ap-t3-all-repair-'));
    const env = {
      HOME: fakeHome,
      CODEX_HOME: join(fakeHome, '.codex'),
      PI_CODING_AGENT_DIR: join(fakeHome, '.pi', 'agent'),
      CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'),
    };
    const piSid = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const claudeSid = 'cccccccccccccccccccccccccccccccc';
    try {
      // Seed turn-aggregated inflated Pi and Claude logs
      recordUsageTurn({
        sessionId: piSid,
        invocationId: 'turn-1',
        harness: 'pi',
        model: 'gpt-6.3-astra',
        rawUsage: { input_tokens: 320000, output_tokens: 4000, cached_input_tokens: 200000 },
        env,
        now: new Date('2026-12-25T10:00:00.000Z'),
      });
      recordUsageTurn({
        sessionId: claudeSid,
        invocationId: 'turn-1',
        harness: 'claude',
        model: 'claude-sonnet-5-6',
        rawUsage: { input_tokens: 100, output_tokens: 500, cache_read_tokens: 10000 },
        env,
        now: new Date('2026-12-25T10:00:00.000Z'),
      });

      const piCalls = [
        { number: 1, route: 'chat/completions', model_id: 'gpt-6.3-astra', input_tokens: 160000, output_tokens: 2000, cache_read_tokens: 100000, cache_creation_tokens: 0, input_includes_cache_read: true, cost_usd_micros: 999999, finished_at: '2026-12-25T10:00:01.000Z' },
        { number: 2, route: 'chat/completions', model_id: 'gpt-6.3-astra', input_tokens: 160000, output_tokens: 2000, cache_read_tokens: 100000, cache_creation_tokens: 0, input_includes_cache_read: true, cost_usd_micros: 999999, finished_at: '2026-12-25T10:00:02.000Z' },
      ];
      const claudeCalls = [
        { number: 1, route: 'messages', model_id: 'claude-sonnet-5-6', input_tokens: 100, output_tokens: 500, cache_read_tokens: 10000, cache_creation_tokens: 25000, input_includes_cache_read: false, cost_usd_micros: 999999, finished_at: '2026-12-25T10:00:05.000Z' },
      ];

      const summary = await repairUsageLogs({
        env,
        fetchCalls: async (sid) => (sid === piSid ? piCalls : sid === claudeSid ? claudeCalls : []),
      });
      assert.equal(summary.repaired, 2);

      const piPath = join(fakeHome, '.pi', 'agent', 'sessions', 'agent-plane', `${piSid}.jsonl`);
      const piLines = readFileSync(piPath, 'utf8').trim().split('\n').map(JSON.parse);
      const piEntries = piLines.filter((l) => l.type === 'usage');
      assert.equal(piEntries.length, 2);
      assert.equal(piEntries[0].usage.input, 60000);
      assert.equal(piEntries[0].usage.cacheRead, 100000);
      assert.equal(piEntries[0].usage.output, 2000);
      assert.equal(piEntries[0].usage.cost, undefined);

      const claudePath = join(fakeHome, '.claude', 'projects', 'agent-plane', `${claudeSid}.jsonl`);
      const claudeLines = readFileSync(claudePath, 'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(claudeLines.length, 1);
      assert.equal(claudeLines[0].costUSD, undefined);
      assert.deepEqual(claudeLines[0].message.usage, {
        input_tokens: 100,
        output_tokens: 500,
        cache_read_input_tokens: 10000,
        cache_creation_input_tokens: 25000,
      });
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
