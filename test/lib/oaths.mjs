import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OATHS_OUT = resolve(__dirname, '../oath-results.json');

export function createOathRecorder(outPath = process.env.AP_T3_OATHS_OUT || DEFAULT_OATHS_OUT) {
  const oaths = {};

  function record(oathIds, { passed, scenario, detail = null }) {
    const ids = Array.isArray(oathIds) ? oathIds : [oathIds];
    const ts = new Date().toISOString();
    for (const id of ids) {
      if (!id) continue;
      if (!oaths[id]) {
        oaths[id] = {
          passed: true,
          scenarios: [],
          last_detail: null,
          verified_at: ts,
        };
      }
      if (!passed) {
        oaths[id].passed = false;
        oaths[id].last_detail = detail || 'failed';
      }
      if (scenario && !oaths[id].scenarios.includes(scenario)) {
        oaths[id].scenarios.push(scenario);
      }
      oaths[id].verified_at = ts;
    }
  }

  async function verify(oathIds, scenario, fn) {
    try {
      const result = await fn();
      record(oathIds, { passed: true, scenario });
      return result;
    } catch (err) {
      record(oathIds, { passed: false, scenario, detail: String(err?.message || err) });
      throw err;
    }
  }

  function flush() {
    mkdirSync(dirname(outPath), { recursive: true });
    const summary = {
      generated_at: new Date().toISOString(),
      target: process.env.AP_E2E_TARGET || 'ephemeral',
      total_oaths: Object.keys(oaths).length,
      passed_oaths: Object.values(oaths).filter(o => o.passed).length,
      failed_oaths: Object.values(oaths).filter(o => !o.passed).length,
      oaths,
    };
    const tmp = `${outPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(summary, null, 2) + '\n', 'utf8');
    renameSync(tmp, outPath);
    return summary;
  }

  function reset() {
    if (existsSync(outPath)) {
      try {
        unlinkSync(outPath);
      } catch {
        // Ignore cleanup races.
      }
    }
  }

  return { outPath, record, verify, flush, reset };
}

export function readOathResults(outPath = DEFAULT_OATHS_OUT) {
  return JSON.parse(readFileSync(outPath, 'utf8'));
}
