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
});
