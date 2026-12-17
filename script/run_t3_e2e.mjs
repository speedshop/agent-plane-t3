#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SUITE_PATH = join(__dirname, '..', 'test', 'e2e', 't3_ui_e2e.py');
const REQUIRED = process.env.AP_E2E_REQUIRED === '1';

function hasTargetConfig() {
  if (process.env.AP_CLIENT_HOME?.trim()) return true;
  return Boolean(process.env.AP_DISPATCHER_URL?.trim() && process.env.AP_OPERATOR_TOKEN?.trim());
}

function canImportPlaywright(pythonBin) {
  const res = spawnSync(pythonBin, ['-c', 'import playwright.sync_api'], { stdio: 'ignore' });
  return res.status === 0;
}

function resolvePlaywrightPython() {
  if (process.env.PLAYWRIGHT_PYTHON?.trim() && canImportPlaywright(process.env.PLAYWRIGHT_PYTHON.trim())) {
    return process.env.PLAYWRIGHT_PYTHON.trim();
  }
  if (canImportPlaywright('python3')) {
    return 'python3';
  }
  try {
    const pwCli = execFileSync('which', ['playwright'], { encoding: 'utf8' }).trim();
    if (pwCli) {
      const sibling = join(dirname(realpathSync(pwCli)), 'python');
      if (existsSync(sibling) && canImportPlaywright(sibling)) {
        return sibling;
      }
    }
  } catch {
  }
  return null;
}

if (!hasTargetConfig()) {
  const msg =
    '[t3-e2e] Target not configured (set AP_CLIENT_HOME or AP_DISPATCHER_URL + AP_OPERATOR_TOKEN).';
  if (REQUIRED) {
    console.error(`${msg} Failing because AP_E2E_REQUIRED=1.`);
    process.exit(1);
  }
  console.log(`${msg} Skipping real T3 Code Playwright E2E.`);
  process.exit(0);
}

const pythonBin = resolvePlaywrightPython();
if (!pythonBin) {
  console.error(
    '[t3-e2e] Python Playwright not found. Install it (`pip install playwright && playwright install chromium`) or set PLAYWRIGHT_PYTHON.',
  );
  process.exit(1);
}

const res = spawnSync(pythonBin, [SUITE_PATH, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
});
process.exit(res.status ?? 1);
