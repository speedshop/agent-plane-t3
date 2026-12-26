import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractGithubSlug, installProviderSettings, parseGitRemoteFromCwd, syncProjects } from '../lib/sync.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ADAPTER = join(ROOT, 'bin', 'ap-t3.mjs');

test('extractGithubSlug and parseGitRemoteFromCwd handle HTTPS, SSH, and worktrees', t => {
  assert.equal(extractGithubSlug('https://github.com/puma/puma.git'), 'puma/puma');
  assert.equal(extractGithubSlug('git@github.com:puma/puma.git'), 'puma/puma');
  assert.equal(extractGithubSlug('ssh://git@github.com/speedshop/agent-plane'), 'speedshop/agent-plane');
  assert.equal(extractGithubSlug('puma/puma'), 'puma/puma');
  assert.equal(extractGithubSlug('https://example.com/foo/bar.git'), null);

  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ap-t3-git-remote-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const repoDir = join(tmp, 'my-local-puma');
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  writeFileSync(
    join(repoDir, '.git', 'config'),
    '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:puma/puma.git\n',
  );
  assert.equal(parseGitRemoteFromCwd(repoDir), 'puma/puma');

  const wtGitDir = join(repoDir, '.git', 'worktrees', 'feat');
  mkdirSync(wtGitDir, { recursive: true });
  writeFileSync(join(wtGitDir, 'commondir'), '../..\n');
  const wtDir = join(tmp, 'puma-wt');
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`);
  assert.equal(parseGitRemoteFromCwd(wtDir), 'puma/puma');

  const plainDir = join(tmp, 'plain');
  mkdirSync(plainDir, { recursive: true });
  assert.equal(parseGitRemoteFromCwd(plainDir), null);
});

test('syncProjects and --sync-projects create pruned zero-code workspace stubs without gh duplicates', async t => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ap-t3-sync-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  let seenAuth = null;
  let currentProjects = [
    {
      name: 'puma/puma',
      title: 'Puma',
      default_template: 'puma',
      repositories: [{ url: 'https://github.com/puma/puma.git', path: '/work/puma' }],
    },
    {
      name: 'agent-plane',
      default_template: 'setup',
      repositories: [],
    },
  ];
  let failProjects = false;

  const server = createServer((req, res) => {
    if (req.url === '/v1/projects') {
      seenAuth = req.headers.authorization;
      if (failProjects) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: currentProjects }));
      return;
    }
    if (req.url === '/v1/models/validate') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ valid: true, project: 'puma/puma' }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const dispatcherUrl = `http://127.0.0.1:${port}`;

  const clientHome = join(tmp, 'client');
  mkdirSync(clientHome, { recursive: true });
  writeFileSync(join(clientHome, 'client.json'), JSON.stringify({ dispatcher_url: dispatcherUrl }));
  writeFileSync(join(clientHome, 'operator.token'), 'op-secret-token\n');

  const t3Home = join(tmp, 't3-home');
  mkdirSync(join(t3Home, 'projects', 'old-org', 'old-repo'), { recursive: true });
  writeFileSync(join(t3Home, 'projects', 'old-org', 'old-repo', '.agent-plane.json'), JSON.stringify({ project: 'old-org/old-repo' }));
  mkdirSync(join(t3Home, 'projects', 'legacy-flat'), { recursive: true });
  writeFileSync(join(t3Home, 'projects', 'legacy-flat', '.agent-plane.json'), JSON.stringify({ project: 'legacy-flat' }));
  mkdirSync(join(t3Home, 'projects', 'custom-user-dir'), { recursive: true });
  writeFileSync(join(t3Home, 'projects', 'custom-user-dir', '.agent-plane.json'), JSON.stringify({ project: 'custom-user-dir' }));
  writeFileSync(join(t3Home, 'projects', 'custom-user-dir', 'notes.txt'), 'keep me\n');

  const { stdout } = await execFileAsync(process.execPath, [ADAPTER, '--home', clientHome, '--sync-projects', t3Home], {
    encoding: 'utf8',
  });
  const summary = JSON.parse(stdout);
  assert.equal(seenAuth, 'Bearer op-secret-token');
  assert.equal(summary.syncedProjects.length, 2);
  assert.equal(summary.prunedProjects.length, 2);

  const pumaMeta = JSON.parse(readFileSync(join(t3Home, 'projects', 'puma', 'puma', '.agent-plane.json'), 'utf8'));
  assert.deepEqual(pumaMeta, { project: 'puma/puma', title: 'Puma', repository: 'puma/puma', template: 'puma' });

  const setupMeta = JSON.parse(readFileSync(join(t3Home, 'projects', 'agent-plane', '.agent-plane.json'), 'utf8'));
  assert.deepEqual(setupMeta, { project: 'agent-plane', template: 'setup' });

  assert.equal(existsSync(join(t3Home, 'gh')), false, 'syncProjects must not create duplicate gh/ tree');
  assert.equal(existsSync(join(t3Home, 'projects', 'old-org')), false, 'stale 2-segment stub and empty parent must be pruned');
  assert.equal(existsSync(join(t3Home, 'projects', 'legacy-flat')), false, 'stale 1-segment stub must be pruned');
  assert.equal(existsSync(join(t3Home, 'projects', 'custom-user-dir', 'notes.txt')), true, 'non-stub user files must never be pruned');
  failProjects = true;
  await assert.rejects(
    syncProjects({ dispatcherUrl, token: 'op-secret-token', targetDir: t3Home }),
    /HTTP 503/,
  );
  assert.equal(existsSync(join(t3Home, 'projects', 'puma', 'puma', '.agent-plane.json')), true);
  failProjects = false;
  currentProjects = [currentProjects[1]];
  const direct = await syncProjects({ dispatcherUrl, token: 'op-secret-token', targetDir: t3Home });
  assert.equal(direct.syncedProjects.length, 1);
  assert.equal(direct.prunedProjects.length, 1);
  assert.equal(existsSync(join(t3Home, 'projects', 'puma')), false);
});

test('--install merges providerInstances into T3 userdata/settings.json without clobbering existing settings', t => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ap-t3-install-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const clientHome = join(tmp, 'client');
  mkdirSync(clientHome, { recursive: true });
  writeFileSync(join(clientHome, 'client.json'), JSON.stringify({
    models: { pi: 'claude-opus-5-5', claude: 'claude-opus-5-5' },
  }));

  const fakeAp = join(tmp, 'ap');
  writeFileSync(fakeAp, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const settingsPath = join(tmp, 'userdata', 'settings.json');
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({
    theme: 'dark',
    providerInstances: {
      customLocal: { driver: 'local', displayName: 'Keep Me' },
    },
  }, null, 2));

  const out = execFileSync(
    process.execPath,
    [ADAPTER, '--ap', fakeAp, '--home', clientHome, '--install', settingsPath],
    { encoding: 'utf8' },
  );
  const installed = JSON.parse(out);
  assert.equal(installed.installed, settingsPath);
  assert.deepEqual(installed.providers, ['ap_pi', 'ap_claude', 'ap_codex', 'ap_agy']);

  const merged = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(merged.theme, 'dark');
  assert.equal(merged.providerInstances.customLocal.displayName, 'Keep Me');
  assert.equal(merged.providerInstances.ap_claude.displayName, 'Agent Plane Claude');
  assert.equal(merged.providerInstances.ap_agy.displayName, 'Agent Plane agy');

  const updated = installProviderSettings({
    settingsPath,
    providerInstances: { extra: { enabled: true } },
  });
  assert.equal(updated.providerInstances.extra.enabled, true);
  assert.equal(updated.providerInstances.customLocal.displayName, 'Keep Me');
});

test('ap-t3 routes a local git checkout via .git/config remote.origin.url even without client.json repository', async t => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ap-t3-git-acp-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const seenDiscover = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/v1/models') {
      seenDiscover.push({
        repository: url.searchParams.get('repository'),
        project: url.searchParams.get('project'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', thinking_levels: ['medium'] }],
        default_model: 'claude-opus-5-5',
        project: url.searchParams.get('repository') ?? url.searchParams.get('project') ?? 'scratch',
      }));
      return;
    }
    if (req.url === '/v1/models/validate') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ valid: true, project: 'puma/puma' }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const clientHome = join(tmp, 'client');
  mkdirSync(clientHome, { recursive: true });
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(join(clientHome, 'operator-private.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  writeFileSync(join(clientHome, 'operator.token'), 'tok\n');
  writeFileSync(join(clientHome, 'client.json'), JSON.stringify({
    dispatcher_url: `http://127.0.0.1:${port}`,
    broker_id: 'broker-1',
    compartment: 'personal',
    policy_revision: 'rev-1',
  }));

  const localPuma = join(tmp, 'code', 'puma');
  mkdirSync(join(localPuma, '.git'), { recursive: true });
  writeFileSync(
    join(localPuma, '.git', 'config'),
    '[remote "origin"]\n\turl = https://github.com/puma/puma.git\n',
  );

  const fakeAp = join(tmp, 'ap');
  writeFileSync(fakeAp, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const child = spawn(process.execPath, [ADAPTER, '--ap', fakeAp, '--home', clientHome, '--harness', 'claude'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));

  const responses = [];
  let buf = '';
  const waitForId = id => new Promise((resolve, reject) => {
    const check = () => {
      const idx = responses.findIndex(r => r.id === id);
      if (idx >= 0) return resolve(responses[idx]);
    };
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          responses.push(JSON.parse(line));
          check();
        }
      }
    });
    child.on('exit', code => reject(new Error(`ap-t3 exited early with code ${code}`)));
    check();
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
  await waitForId(1);

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: localPuma, mcpServers: [] } }) + '\n');
  const sessionRes = await waitForId(2);
  assert.ok(sessionRes.result?.sessionId);
  assert.equal(seenDiscover.some(d => d.repository === 'puma/puma'), true);
});

test('BUG-012: installProviderSettings keeps built-in providers disabled while setting usageAccess=allowed and cleans up legacy usage-reader stubs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ap-t3-usage-settings-'));
  const settingsPath = join(dir, 'settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({
      theme: 'dark',
      providerInstances: {
        pi: { driver: 'pi', enabled: false },
        codex: {
          driver: 'codex',
          enabled: true,
          usageAccess: 'allowed',
          config: { binaryPath: '/nonexistent/agent-plane-usage-reader' },
        },
        claudeAgent: {
          driver: 'claudeAgent',
          enabled: true,
          config: { binaryPath: '/usr/local/bin/claude' },
        },
      },
    }),
    'utf8',
  );

  const merged = installProviderSettings({
    settingsPath,
    providerInstances: { 'ap-claude': { driver: 'acpRegistry', enabled: true } },
  });
  assert.equal(merged.providerInstances.pi.driver, 'pi');
  assert.equal(merged.providerInstances.pi.enabled, false);
  assert.equal(merged.providerInstances.pi.usageAccess, 'allowed');
  assert.equal(merged.providerInstances.codex.enabled, false);
  assert.equal(merged.providerInstances.codex.config, undefined);
  assert.equal(merged.providerInstances.codex.usageAccess, 'allowed');
  assert.equal(merged.providerInstances.claudeAgent.enabled, true);
  assert.equal(merged.providerInstances.claudeAgent.config.binaryPath, '/usr/local/bin/claude');
  assert.equal(merged.providerInstances.claudeAgent.usageAccess, 'allowed');
  assert.equal(merged.providerInstances.antigravity.driver, 'antigravity');
  assert.equal(merged.providerInstances.antigravity.enabled, false);
  assert.equal(merged.providerInstances.antigravity.usageAccess, 'allowed');

  writeFileSync(settingsPath, JSON.stringify({ providerInstances: { pi: { driver: 'pi', enabled: true, usageAccess: 'denied' } } }), 'utf8');
  const denied = installProviderSettings({
    settingsPath,
    providerInstances: { 'ap-claude': { driver: 'acpRegistry', enabled: true } },
  });
  assert.equal(denied.providerInstances.pi.usageAccess, 'denied');
  assert.equal(denied.providerInstances.pi.enabled, true);
});

test('installProviderSettings seeds Gemini 4 usagePriceOverrides from models.dev without clobbering user overrides', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ap-t3-gemini4-overrides-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, 'settings.json');

  writeFileSync(
    settingsPath,
    JSON.stringify({
      usagePriceOverrides: {
        'gemini-4-neon': { inputCostPerMillionTokens: 99, outputCostPerMillionTokens: 199 },
        'custom-model': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
      },
    }),
    'utf8',
  );

  const merged = installProviderSettings({
    settingsPath,
    providerInstances: { 'ap-agy': { driver: 'acpRegistry', enabled: true } },
  });

  assert.deepEqual(merged.usagePriceOverrides['gemini-4-hydrogen'], {
    inputCostPerMillionTokens: 1.5,
    outputCostPerMillionTokens: 7.5,
    cacheReadCostPerMillionTokens: 0.075,
  });
  assert.deepEqual(merged.usagePriceOverrides['gemini-4-carbon'], {
    inputCostPerMillionTokens: 4,
    outputCostPerMillionTokens: 20,
    cacheReadCostPerMillionTokens: 0.2,
  });
  assert.deepEqual(merged.usagePriceOverrides['gemini-4-argon'], {
    inputCostPerMillionTokens: 4,
    outputCostPerMillionTokens: 20,
    cacheReadCostPerMillionTokens: 0.2,
  });
  assert.deepEqual(merged.usagePriceOverrides['gemini-4-neon'], {
    inputCostPerMillionTokens: 99,
    outputCostPerMillionTokens: 199,
  });
  assert.deepEqual(merged.usagePriceOverrides['custom-model'], {
    inputCostPerMillionTokens: 1,
    outputCostPerMillionTokens: 2,
  });

  const freshPath = join(dir, 'fresh-settings.json');
  const fresh = installProviderSettings({
    settingsPath: freshPath,
    providerInstances: { 'ap-agy': { driver: 'acpRegistry', enabled: true } },
  });
  assert.deepEqual(fresh.usagePriceOverrides['gemini-4-neon'], {
    inputCostPerMillionTokens: 3,
    outputCostPerMillionTokens: 15,
    cacheReadCostPerMillionTokens: 0.15,
  });
});

test('installProviderSettings configures Agent Plane HTTP usageLimitSources without clobbering other sources', t => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ap-t3-limits-source-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const settingsPath = join(tmp, 'userdata', 'settings.json');
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({
    usageLimitSources: {
      customHub: { kind: 'http', label: 'Custom', url: 'https://example.test/quota', enabled: true },
    },
  }, null, 2));

  const merged = installProviderSettings({
    settingsPath,
    providerInstances: { ap_claude: { enabled: true } },
    dispatcherUrl: 'http://127.0.0.1:4040/',
    operatorToken: 'op-limit-token',
  });

  assert.equal(merged.usageLimitSources.customHub.url, 'https://example.test/quota');
  assert.deepEqual(merged.usageLimitSources['agent-plane'], {
    kind: 'http',
    label: 'Agent Plane',
    url: 'http://127.0.0.1:4040/v1/usage/limits',
    managementKey: 'op-limit-token',
    enabled: true,
  });
});
