import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPiUsageEntry,
  diffCumulativeUsage,
  inferProvider,
  recordUsageTurn,
} from '../lib/usage-log.mjs';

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

      // Pi format also extracts cached_input_tokens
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
});
