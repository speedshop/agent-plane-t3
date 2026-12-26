import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const GITHUB_URL_RE = /(?:github\.com[/:])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;
const MAX_GIT_CONFIG_BYTES = 64 * 1024;

export function extractGithubSlug(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(GITHUB_URL_RE);
  if (urlMatch) {
    const [, owner, repo] = urlMatch;
    if (
      SAFE_SEGMENT.test(owner) &&
      SAFE_SEGMENT.test(repo) &&
      owner !== '.' && owner !== '..' &&
      repo !== '.' && repo !== '..'
    ) {
      return `${owner}/${repo}`;
    }
    return null;
  }

  const parts = trimmed.split('/');
  if (
    parts.length === 2 &&
    SAFE_SEGMENT.test(parts[0]) &&
    SAFE_SEGMENT.test(parts[1]) &&
    parts[0] !== '.' && parts[0] !== '..' &&
    parts[1] !== '.' && parts[1] !== '..'
  ) {
    return `${parts[0]}/${parts[1]}`;
  }
  return null;
}

function resolveGitConfigPath(cwd) {
  const dotGit = join(cwd, '.git');
  let stat;
  try {
    stat = statSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) {
    return join(dotGit, 'config');
  }
  if (stat.isFile() && stat.size <= 4096) {
    try {
      const content = readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (!match) return null;
      const gitDir = match[1].trim();
      const absGitDir = isAbsolute(gitDir) ? gitDir : resolve(cwd, gitDir);
      const directConfig = join(absGitDir, 'config');
      try {
        if (statSync(directConfig).isFile()) return directConfig;
      } catch {
      }
      try {
        const commonRaw = readFileSync(join(absGitDir, 'commondir'), 'utf8').trim();
        if (commonRaw) {
          const commonDir = isAbsolute(commonRaw) ? commonRaw : resolve(absGitDir, commonRaw);
          return join(commonDir, 'config');
        }
      } catch {
        return null;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function parseGitRemoteFromCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const configPath = resolveGitConfigPath(cwd);
  if (!configPath) return null;

  let raw;
  try {
    const stat = statSync(configPath);
    if (!stat.isFile() || stat.size > MAX_GIT_CONFIG_BYTES) return null;
    raw = readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }

  let inOrigin = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    if (trimmed.startsWith('[')) {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(trimmed);
      continue;
    }
    if (inOrigin) {
      const urlMatch = /^url\s*=\s*(.+)$/i.exec(trimmed);
      if (urlMatch) {
        return extractGithubSlug(urlMatch[1]);
      }
    }
  }
  return null;
}

function projectDirSlug(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  const parts = trimmed.split('/');
  if (parts.length > 2 || parts.some(part => !SAFE_SEGMENT.test(part) || part === '.' || part === '..')) return null;
  return trimmed;
}

function pruneStaleProjectStubs(resolvedProjectsRoot, expectedDirs) {
  const pruned = [];

  const visit = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const child = resolve(dir, entry.name);
      if (!child.startsWith(resolvedProjectsRoot + '/')) continue;
      if (depth < 2) {
        visit(child, depth + 1);
      }

      if (expectedDirs.has(child)) continue;

      let childEntries;
      try {
        childEntries = readdirSync(child, { withFileTypes: true });
      } catch {
        continue;
      }

      if (
        childEntries.length === 1 &&
        childEntries[0].isFile() &&
        childEntries[0].name === '.agent-plane.json'
      ) {
        try {
          unlinkSync(join(child, '.agent-plane.json'));
          rmdirSync(child);
          pruned.push(child);
        } catch {
        }
      } else if (childEntries.length === 0) {
        try {
          rmdirSync(child);
        } catch {
        }
      }
    }
  };

  visit(resolvedProjectsRoot, 1);
  return pruned.sort();
}

export async function syncProjects({ dispatcherUrl, token, targetDir, fetchImpl = fetch }) {
  const baseUrl = String(dispatcherUrl ?? '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('dispatcher_url is required to sync projects');
  }
  if (!isAbsolute(targetDir ?? '')) {
    throw new Error('targetDir must be an absolute path');
  }

  const headers = { Accept: 'application/json' };
  if (typeof token === 'string' && token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }

  const response = await fetchImpl(`${baseUrl}/v1/projects`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Dispatcher /v1/projects returned HTTP ${response.status}`);
  }
  const body = await response.json();
  if (!Array.isArray(body?.projects)) {
    throw new Error('Dispatcher /v1/projects returned a malformed payload');
  }
  const projects = body.projects;

  const projectsRoot = join(targetDir, 'projects');
  mkdirSync(projectsRoot, { recursive: true });

  const resolvedProjectsRoot = resolve(projectsRoot);
  const syncedProjects = [];
  const expectedDirs = new Set();

  for (const project of projects) {
    if (!project || typeof project !== 'object') continue;

    const repoCandidates = [
      project.repository,
      ...(Array.isArray(project.repositories)
        ? project.repositories.map(r => (typeof r === 'string' ? r : r?.url))
        : []),
    ];
    let primaryRepo = null;
    for (const candidate of repoCandidates) {
      const slug = extractGithubSlug(candidate);
      if (slug) {
        primaryRepo = slug;
        break;
      }
    }

    const dirSlug = projectDirSlug(project.name);
    if (dirSlug) {
      const target = resolve(projectsRoot, dirSlug);
      if (target.startsWith(resolvedProjectsRoot + '/')) {
        mkdirSync(target, { recursive: true });
        const meta = { project: project.name };
        const title =
          typeof project.title === 'string' && project.title.trim()
            ? project.title.trim()
            : project.name;
        if (typeof project.title === 'string' && project.title.trim()) {
          meta.title = project.title.trim();
        }
        if (primaryRepo) meta.repository = primaryRepo;
        if (typeof project.default_template === 'string' && project.default_template.trim()) {
          meta.template = project.default_template.trim();
        }
        const markerPath = join(target, '.agent-plane.json');
        const serialized = `${JSON.stringify(meta, null, 2)}\n`;
        let current = null;
        try {
          if (existsSync(markerPath)) current = readFileSync(markerPath, 'utf8');
        } catch {
          current = null;
        }
        if (current !== serialized) {
          writeFileSync(markerPath, serialized, 'utf8');
        }
        expectedDirs.add(target);
        syncedProjects.push({ name: project.name, title, path: target, ...meta });
      }
    }
  }

  const prunedProjects = pruneStaleProjectStubs(resolvedProjectsRoot, expectedDirs);

  return { projectsRoot, syncedProjects, prunedProjects };
}

export function installProviderSettings({ settingsPath, providerInstances, dispatcherUrl, operatorToken } = {}) {
  if (!isAbsolute(settingsPath ?? '')) {
    throw new Error('settingsPath must be an absolute path');
  }
  if (!providerInstances || typeof providerInstances !== 'object' || Array.isArray(providerInstances)) {
    throw new Error('providerInstances must be an object');
  }

  let existing = {};
  try {
    const raw = readFileSync(settingsPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      existing = parsed;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new Error(`Failed to parse existing T3 settings at ${settingsPath}: ${err.message}`);
    }
  }

  const currentProviders =
    existing.providerInstances && typeof existing.providerInstances === 'object' && !Array.isArray(existing.providerInstances)
      ? existing.providerInstances
      : {};

  const USAGE_READER_STUB_BINARY = '/nonexistent/agent-plane-usage-reader';
  const ensureUsageAccess = (key, driver) => {
    const cur =
      currentProviders[key] && typeof currentProviders[key] === 'object' && !Array.isArray(currentProviders[key])
        ? currentProviders[key]
        : {};
    const { config: curConfig, ...curRest } = cur;
    const isLegacyUsageStub = curConfig?.binaryPath === USAGE_READER_STUB_BINARY;
    const nextConfig = isLegacyUsageStub
      ? Object.fromEntries(Object.entries(curConfig).filter(([k]) => k !== 'binaryPath'))
      : curConfig;
    return {
      driver,
      ...curRest,
      enabled: isLegacyUsageStub ? false : (cur.enabled ?? false),
      ...(nextConfig && Object.keys(nextConfig).length > 0 ? { config: nextConfig } : {}),
      ...(cur.usageAccess === 'denied' ? {} : { usageAccess: 'allowed' }),
    };
  };

  const DEFAULT_USAGE_PRICE_OVERRIDES = {
    'gemini-4-hydrogen': {
      inputCostPerMillionTokens: 1.5,
      outputCostPerMillionTokens: 7.5,
      cacheReadCostPerMillionTokens: 0.075,
    },
    'gemini-4-neon': {
      inputCostPerMillionTokens: 3,
      outputCostPerMillionTokens: 15,
      cacheReadCostPerMillionTokens: 0.15,
    },
    'gemini-4-carbon': {
      inputCostPerMillionTokens: 4,
      outputCostPerMillionTokens: 20,
      cacheReadCostPerMillionTokens: 0.2,
    },
    'gemini-4-argon': {
      inputCostPerMillionTokens: 4,
      outputCostPerMillionTokens: 20,
      cacheReadCostPerMillionTokens: 0.2,
    },
  };
  const currentUsagePriceOverrides =
    existing.usagePriceOverrides &&
    typeof existing.usagePriceOverrides === 'object' &&
    !Array.isArray(existing.usagePriceOverrides)
      ? existing.usagePriceOverrides
      : {};

  const currentUsageLimitSources =
    existing.usageLimitSources &&
    typeof existing.usageLimitSources === 'object' &&
    !Array.isArray(existing.usageLimitSources)
      ? existing.usageLimitSources
      : {};
  const normalizedDispatcherUrl = typeof dispatcherUrl === 'string' ? dispatcherUrl.trim().replace(/\/+$/, '') : '';
  const nextUsageLimitSources = normalizedDispatcherUrl
    ? {
        ...currentUsageLimitSources,
        'agent-plane': {
          ...(currentUsageLimitSources['agent-plane'] && typeof currentUsageLimitSources['agent-plane'] === 'object'
            ? currentUsageLimitSources['agent-plane']
            : {}),
          kind: 'http',
          label: 'Agent Plane',
          url: `${normalizedDispatcherUrl}/v1/usage/limits`,
          managementKey: typeof operatorToken === 'string' ? operatorToken.trim() : '',
          enabled: currentUsageLimitSources['agent-plane']?.enabled ?? true,
        },
      }
    : existing.usageLimitSources;

  const merged = {
    ...existing,
    ...(nextUsageLimitSources !== undefined ? { usageLimitSources: nextUsageLimitSources } : {}),
    usagePriceOverrides: {
      ...DEFAULT_USAGE_PRICE_OVERRIDES,
      ...currentUsagePriceOverrides,
    },
    providerInstances: {
      ...currentProviders,
      pi: ensureUsageAccess('pi', 'pi'),
      claudeAgent: ensureUsageAccess('claudeAgent', 'claudeAgent'),
      codex: ensureUsageAccess('codex', 'codex'),
      antigravity: ensureUsageAccess('antigravity', 'antigravity'),
      ...providerInstances,
    },
  };

  mkdirSync(dirname(settingsPath), { recursive: true });
  const tmpPath = `${settingsPath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, settingsPath);
  return merged;
}
