#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  cancelActiveInvocations,
  createLifecycleActivity,
  createSession,
  deleteSession,
  discoverModels,
  forkSession,
  getSession,
  getTranscript,
  handoffSession,
  listSessions,
  promptDispatcher,
  readOperatorPrivateKey,
  readOperatorToken,
  validateModelSelection,
} from '../lib/dispatcher.mjs';
import { deriveThreadTitle } from '../lib/errors.mjs';
import { formatInlineTextAttachment, inlineT3AttachmentFilePath, inlineT3FileAttachments } from '../lib/file_attachments.mjs';
import { validateImageDataUri } from '../lib/html_sanitize.mjs';
import { previewCommand, runPreview } from '../lib/preview.mjs';
import { installProviderSettings, parseGitRemoteFromCwd, syncProjects } from '../lib/sync.mjs';
import { T3McpProxy } from '../lib/t3_mcp_proxy.mjs';
import {
  extractT3ThreadId,
  lookupThreadSession,
  parseContextHandoffPrompt,
  recordThreadSession,
  removeThreadSession,
  resolveThreadRegistryPath,
} from '../lib/thread_registry.mjs';
import { ProtocolError, records } from '../lib/wire.mjs';

const HARNESSES = {
  pi: { key: 'ap_pi', displayName: 'Agent Plane Pi', title: 'Agent Plane (Pi)' },
  claude: { key: 'ap_claude', displayName: 'Agent Plane Claude', title: 'Agent Plane (Claude)' },
  codex: { key: 'ap_codex', displayName: 'Agent Plane Codex', title: 'Agent Plane (Codex)' },
  agy: { key: 'ap_agy', displayName: 'Agent Plane agy', title: 'Agent Plane (agy)' },
};

const { values: parsed } = parseArgs({
  options: {
    ap: { type: 'string' },
    home: { type: 'string' },
    harness: { type: 'string', default: 'pi' },
    provider: { type: 'boolean' },
    'provider-all': { type: 'boolean' },
    'sync-projects': { type: 'string' },
    install: { type: 'string' },
  },
});

const { ap, home, harness, provider } = parsed;
const providerAll = parsed['provider-all'];
const syncProjectsDir = parsed['sync-projects'];
const installSettingsPath = parsed.install;

if (syncProjectsDir !== undefined) {
  if (!isAbsolute(home ?? '') || !isAbsolute(syncProjectsDir)) {
    console.error('Usage: ap-t3 --home /absolute/path/to/client --sync-projects /absolute/path/to/t3-home');
    process.exit(2);
  }
  const clientData = readClientJsonSafe(home);
  const token = readOperatorToken(home);
  const result = await syncProjects({
    dispatcherUrl: clientData.dispatcher_url,
    token,
    targetDir: syncProjectsDir,
  });
  writeFileSync(1, JSON.stringify(result, null, 2) + '\n');
  process.exit(0);
}

if (!isAbsolute(ap ?? '') || !isAbsolute(home ?? '') || !Object.hasOwn(HARNESSES, harness)) {
  console.error(
    'Usage: ap-t3 --ap /absolute/path/to/ap --home /absolute/path/to/client [--harness pi|claude|codex|agy] [--provider | --provider-all | --install /path/to/settings.json | --sync-projects /path/to/t3-home]',
  );
  process.exit(2);
}

function staticModelsFor(modelsObj, targetHarness) {
  const entry = modelsObj?.[targetHarness];
  if (typeof entry === 'string') {
    if (!/^[!-~]{1,200}$/.test(entry)) return { models: [], defaultModelId: undefined };
    return {
      models: [{ modelId: entry, name: entry, thinkingLevels: [], defaultThinkingLevel: undefined }],
      defaultModelId: entry,
    };
  }
  if (Array.isArray(entry)) {
    const models = [];
    for (const item of entry) {
      if (typeof item === 'string' && /^[!-~]{1,200}$/.test(item)) {
        models.push({ modelId: item, name: item, thinkingLevels: [], defaultThinkingLevel: undefined });
      } else if (item && typeof item === 'object') {
        const modelId = item.id ?? item.model_id ?? item.modelId;
        if (typeof modelId === 'string' && /^[!-~]{1,200}$/.test(modelId)) {
          const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : modelId;
          const rawLevels = item.thinking_levels ?? item.thinkingLevels ?? [];
          const thinkingLevels = Array.isArray(rawLevels) ? rawLevels.filter(l => typeof l === 'string' && l.trim()) : [];
          const rawDefault = item.default_thinking_level ?? item.defaultThinkingLevel;
          const defaultThinkingLevel = thinkingLevels.includes(rawDefault) ? rawDefault : thinkingLevels[0];
          models.push({ modelId, name, thinkingLevels, defaultThinkingLevel });
        }
      }
    }
    return { models, defaultModelId: models[0]?.modelId };
  }
  return { models: [], defaultModelId: undefined };
}

function readClientJsonSafe(clientHome) {
  const path = join(clientHome, 'client.json');
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

async function resolveCatalogFor(clientData, token, targetHarness) {
  const fallback = staticModelsFor(clientData.models, targetHarness);
  if (typeof clientData.dispatcher_url === 'string' && clientData.dispatcher_url.trim()) {
    try {
      const live = await discoverModels(
        { dispatcherUrl: clientData.dispatcher_url.trim(), token },
        targetHarness,
        { repository: clientData.repository, project: clientData.project, template: clientData.template },
      );
      if (live.models.length > 0) return live;
    } catch {
    }
  }
  return fallback;
}

async function buildProviderEntry(targetHarness, clientData, token) {
  const meta = HARNESSES[targetHarness];
  const commandArgs = [fileURLToPath(import.meta.url), '--ap', ap, '--home', home, '--harness', targetHarness];
  const config = { source: 'local', enabled: true, commandPath: process.execPath, commandArgs };
  const entry = { driver: 'acpRegistry', displayName: meta.displayName, enabled: true, config };
  const discovered = await resolveCatalogFor(clientData, token, targetHarness);
  if (discovered.models.length > 0) {
    entry.models = {
      currentModelId: discovered.defaultModelId,
      availableModels: discovered.models.map(m => ({
        modelId: m.modelId,
        name: m.name,
        ...(m.thinkingLevels.length > 0 ? { thinkingLevels: m.thinkingLevels } : {}),
      })),
    };
  }
  return [meta.key, entry];
}

if (provider || providerAll || installSettingsPath !== undefined) {
  const clientData = readClientJsonSafe(home);
  const token = readOperatorToken(home);
  const targets = (providerAll || (installSettingsPath !== undefined && !provider))
    ? Object.keys(HARNESSES)
    : [harness];
  const providerInstances = {};
  for (const targetHarness of targets) {
    const [key, entry] = await buildProviderEntry(targetHarness, clientData, token);
    providerInstances[key] = entry;
  }
  if (installSettingsPath !== undefined) {
    if (!isAbsolute(installSettingsPath)) {
      console.error('--install requires an absolute path to T3 userdata/settings.json');
      process.exit(2);
    }
    installProviderSettings({ settingsPath: installSettingsPath, providerInstances });
    writeFileSync(1, JSON.stringify({ installed: installSettingsPath, providers: Object.keys(providerInstances) }, null, 2) + '\n');
    process.exit(0);
  }
  writeFileSync(1, JSON.stringify({ providerInstances }, null, 2) + '\n');
  process.exit(0);
}

const clientData = JSON.parse(readFileSync(join(home, 'client.json'), 'utf8'));
const {
  repository,
  models,
  preview_origin: previewOrigin,
  dispatcher_url: dispatcherUrl,
  broker_id: brokerId,
  compartment,
  policy_revision: policyRevision,
  project,
  template,
} = clientData;

const token = readOperatorToken(home);
const operatorKey = readOperatorPrivateKey(home);
if (typeof dispatcherUrl !== 'string' || !dispatcherUrl.trim()) {
  throw new Error('Configure dispatcher_url in client.json');
}
const dispatcherConfig = {
  dispatcherUrl: dispatcherUrl.trim(),
  token,
  operatorKey,
  brokerId,
  compartment,
  policyRevision,
  project,
  repository,
};
const harnessMeta = HARNESSES[harness];

const MAX_PROJECT_CONFIG_BYTES = 16 * 1024;
const GH_SLUG_SEGMENT = /^[A-Za-z0-9_.-]+$/;

function optionalNonEmptyString(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readDotAgentPlaneJson(cwd) {
  const filePath = join(cwd, '.agent-plane.json');
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_PROJECT_CONFIG_BYTES) return null;
  let parsed;
  try {
    const raw = readFileSync(filePath);
    if (raw.byteLength > MAX_PROJECT_CONFIG_BYTES) return null;
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const targetProject = optionalNonEmptyString(parsed.project);
  const targetRepository = optionalNonEmptyString(parsed.repository);
  const targetTemplate = optionalNonEmptyString(parsed.template);
  if (!targetProject && !targetRepository && !targetTemplate) return null;
  return { project: targetProject, repository: targetRepository, template: targetTemplate };
}

function parseGhRepoFromCwd(cwd) {
  const normalized = cwd.replace(/\/+$/, '');
  const match = /\/gh\/([^/]+)\/([^/]+)$/.exec(normalized);
  if (!match) return null;
  const [, owner, repo] = match;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  if (!GH_SLUG_SEGMENT.test(owner) || !GH_SLUG_SEGMENT.test(repo)) return null;
  return `${owner}/${repo}`;
}

function resolveTargetFromCwd(cwd, fallback) {
  const cleanCwd = optionalNonEmptyString(cwd);
  if (cleanCwd) {
    const fileConfig = readDotAgentPlaneJson(cleanCwd);
    if (fileConfig) {
      if (fileConfig.project || fileConfig.repository) {
        return {
          project: fileConfig.project,
          repository: fileConfig.repository,
          template: fileConfig.template,
        };
      }
      const ghRepo = parseGhRepoFromCwd(cleanCwd) ?? parseGitRemoteFromCwd(cleanCwd);
      if (ghRepo) {
        return { project: undefined, repository: ghRepo, template: fileConfig.template };
      }
      return {
        project: fallback.project,
        repository: fallback.repository,
        template: fileConfig.template,
      };
    }
    const ghRepo = parseGhRepoFromCwd(cleanCwd) ?? parseGitRemoteFromCwd(cleanCwd);
    if (ghRepo) {
      return { project: undefined, repository: ghRepo, template: undefined };
    }
  }
  return {
    project: fallback.project,
    repository: fallback.repository,
    template: fallback.template,
  };
}

const defaultTarget = {
  project: optionalNonEmptyString(project) ?? (!optionalNonEmptyString(repository) ? 'scratch' : undefined),
  repository: optionalNonEmptyString(repository),
  template: optionalNonEmptyString(template),
};

if (!defaultTarget.repository && !defaultTarget.project) {
  throw new Error(`Configure a repository and a hosted ${harness} model in client.json`);
}

let catalog = staticModelsFor(models, harness);

const sessions = new Map();
const disconnect = new AbortController();
const threadRegistryPath = resolveThreadRegistryPath(home, process.env);
let initialized = false;
let interactive = false;

async function refreshCatalog(target = defaultTarget, targetHarness = harness, { allowEmpty = false } = {}) {
  const fallbackFor = () => (targetHarness === harness ? catalog : staticModelsFor(models, targetHarness));
  try {
    const live = await discoverModels(dispatcherConfig, targetHarness, target);
    if (live.models.length > 0) {
      if (target === defaultTarget && targetHarness === harness) {
        catalog = live;
      }
      return live;
    }
    const fallback = fallbackFor();
    if (fallback.models.length > 0) {
      return fallback;
    }
    if (allowEmpty) {
      return live;
    }
    throw new ProtocolError(
      `No models available for harness ${targetHarness} from Agent Plane dispatcher`,
      -32000,
    );
  } catch (err) {
    if (err instanceof ProtocolError && (err.statusCode === 400 || err.statusCode === 403 || err.statusCode === 422)) {
      throw err;
    }
    const fallback = fallbackFor();
    if (fallback.models.length === 0) {
      if (allowEmpty) {
        return fallback;
      }
      if (err instanceof ProtocolError && err.code === -32000) {
        throw err;
      }
      const detail = err?.cause?.code || err?.code || err?.message || 'unreachable';
      throw new ProtocolError(
        `Cannot reach Agent Plane dispatcher at ${dispatcherConfig.dispatcherUrl}: ${detail}`,
        -32000,
      );
    }
    return fallback;
  }
}

function buildSetup(currentCatalog, currentModelId, currentThinkingLevel) {
  const selected = currentCatalog.models.find(m => m.modelId === currentModelId) ?? currentCatalog.models[0];
  if (!selected) {
    throw new ProtocolError(`No models available for harness ${harness}`, -32000);
  }
  const configOptions = [{
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: selected.modelId,
    options: currentCatalog.models.map(m => ({ value: m.modelId, name: m.name })),
  }];
  let effectiveThinking = currentThinkingLevel;
  if (selected.thinkingLevels.length > 0) {
    if (!effectiveThinking || !selected.thinkingLevels.includes(effectiveThinking)) {
      effectiveThinking = selected.defaultThinkingLevel ?? selected.thinkingLevels[0];
    }
    configOptions.push({
      id: 'thinking_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: effectiveThinking,
      options: selected.thinkingLevels.map(level => ({ value: level, name: level })),
    });
  }
  return {
    configOptions,
    models: {
      currentModelId: selected.modelId,
      availableModels: currentCatalog.models.map(m => ({ modelId: m.modelId, name: m.name })),
    },
  };
}

async function validateSelection(
  modelId,
  thinkingLevel,
  target = defaultTarget,
  targetHarness = harness,
) {
  if (typeof modelId !== 'string' || !modelId.trim()) {
    throw new ProtocolError('Model is required', -32602);
  }
  return validateModelSelection(dispatcherConfig, {
    harness: targetHarness,
    model: modelId,
    thinkingLevel,
    repository: target.repository,
    project: target.project,
    template: target.template,
  });
}

function send(payload) {
  if (disconnect.signal.aborted) return;
  if (process.stdout.writableLength > 2 * 1024 * 1024) {
    shutdown();
    throw new ProtocolError('Client stopped reading', -32000);
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
}

function validateId(id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw new ProtocolError('Invalid Agent Plane session ID');
}

function hostedPrompt(blocks) {
  const parts = blocks.map(part => part.text);
  const runtime = parts.at(-1) ?? '';
  if (parts.length > 1 && !parts.at(-2).startsWith('<external_') &&
      runtime.startsWith("<runtime_info>In case you're asked: you are running in T3 Code through the acpRegistry harness") &&
      runtime.includes("so the user can open it in T3 Code's files viewer.</runtime_info>\n\n<pull_request_linking>\n") &&
      runtime.endsWith('\n</pull_request_linking>')) {
    parts.pop();
  }
  const last = parts.at(-1) ?? '';
  const header = '<t3_code_instructions>\n';
  const separator = '\n</t3_code_instructions>\n\n<user_request>\n';
  const footer = '\n</user_request>';
  const boundary = last.indexOf(separator);
  if (last.startsWith(header) && boundary > 0 && last.endsWith(footer)) {
    const instructions = last.slice(header.length, boundary);
    const mode = instructions.split('\n\n## T3 Code browser\n', 1)[0];
    if (/^## T3 Code interaction mode: (Default|Plan)\n\n/.test(mode) &&
        mode.endsWith('Treat this mode as active until T3 Code supplies a different interaction-mode instruction.') &&
        instructions.includes('\n\n## T3 Code orchestration\n') &&
        instructions.includes('\n\nACP fallback: if the T3 tools are absent')) {
      parts[parts.length - 1] = mode + '\n\n' + last.slice(boundary + separator.length, -footer.length);
    }
  }
  return parts.join('\n');
}

function extractImageFilename(part) {
  if (typeof part.filename === 'string' && part.filename.trim()) return part.filename.trim();
  if (typeof part.name === 'string' && part.name.trim()) return part.name.trim();
  const rawUri = typeof part.uri === 'string' ? part.uri : (typeof part.resource?.uri === 'string' ? part.resource.uri : '');
  if (rawUri && !rawUri.startsWith('data:')) {
    try {
      const parsed = new URL(rawUri);
      const base = basename(decodeURIComponent(parsed.pathname));
      if (base && base !== '/' && base !== '.') return base;
    } catch {
    }
  }
  return undefined;
}

function extractPromptAndAttachments(blocks) {
  if (!Array.isArray(blocks)) throw new ProtocolError('Only text prompts are supported');
  const textBlocks = [];
  const embeddedBlocks = [];
  const attachments = [];

  for (const part of blocks) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      textBlocks.push(part);
      continue;
    }
    if (part?.type === 'image') {
      let dataUri;
      const mimeType = typeof part.mimeType === 'string' ? part.mimeType : part.mime_type;
      if (typeof part.data === 'string' && part.data.trim()) {
        const trimmedData = part.data.trim();
        if (trimmedData.startsWith('data:')) {
          dataUri = trimmedData;
        } else if (typeof mimeType === 'string' && mimeType.trim()) {
          dataUri = `data:${mimeType.trim()};base64,${trimmedData}`;
        } else {
          throw new ProtocolError('Image attachment with inline data must provide a mimeType');
        }
      } else if (typeof part.uri === 'string') {
        dataUri = part.uri;
      } else if (typeof part.url === 'string') {
        dataUri = part.url;
      } else {
        throw new ProtocolError('Image attachment must provide a base64 data:image/* URI');
      }
      const validated = validateImageDataUri(dataUri);
      attachments.push({
        dataUri: validated.dataUri,
        mediaType: validated.mediaType,
        filename: extractImageFilename(part),
      });
      continue;
    }
    if (
      part?.type === 'resource' &&
      typeof part.resource?.blob === 'string' &&
      typeof part.resource?.mimeType === 'string' &&
      part.resource.mimeType.startsWith('image/')
    ) {
      const dataUri = `data:${part.resource.mimeType.trim()};base64,${part.resource.blob.trim()}`;
      const validated = validateImageDataUri(dataUri);
      attachments.push({
        dataUri: validated.dataUri,
        mediaType: validated.mediaType,
        filename: extractImageFilename(part),
      });
      continue;
    }
    if (part?.type === 'resource' && typeof part.resource?.text === 'string') {
      const filename = extractImageFilename(part) ?? 'attachment.txt';
      const mimeType = typeof part.resource.mimeType === 'string' && part.resource.mimeType.trim()
        ? part.resource.mimeType.trim()
        : 'text/plain';
      embeddedBlocks.push(formatInlineTextAttachment({ filename, mimeType, text: part.resource.text }));
      continue;
    }
    if (part?.type === 'resource_link' && typeof part.uri === 'string') {
      const filename = extractImageFilename(part) ?? 'attachment';
      const mimeType = typeof part.mimeType === 'string' && part.mimeType.trim()
        ? part.mimeType.trim()
        : 'application/octet-stream';
      let localPath = null;
      if (part.uri.startsWith('file://')) {
        try {
          localPath = fileURLToPath(part.uri);
        } catch {
          localPath = null;
        }
      }
      const inlined = localPath ? inlineT3AttachmentFilePath(localPath, { filename, mimeType }) : null;
      if (inlined) {
        embeddedBlocks.push(inlined);
      }
      continue;
    }
    throw new ProtocolError('Only text prompts, embedded file resources, and base64 data:image/* attachments are supported');
  }

  const rawMessage = textBlocks.length > 0 ? hostedPrompt(textBlocks) : '';
  const baseMessage = inlineT3FileAttachments(rawMessage);
  const message = embeddedBlocks.length > 0
    ? (baseMessage ? `${baseMessage}\n\n${embeddedBlocks.join('\n\n')}` : embeddedBlocks.join('\n\n'))
    : baseMessage;
  if (!message.trim() && attachments.length === 0) throw new ProtocolError('Empty prompt');
  return { message, attachments };
}

async function invoke(method, params) {
  if (method === 'initialize') {
    if (initialized || !Number.isSafeInteger(params.protocolVersion) || params.protocolVersion < 1) {
      throw new ProtocolError('Expected an ACP version compatible with v1');
    }
    initialized = true;
    interactive = params.clientInfo?.name === 't3-code';
    await refreshCatalog(defaultTarget, harness, { allowEmpty: true });
    return {
      protocolVersion: 1,
      agentInfo: { name: 'agent-plane-t3', title: harnessMeta.title, version: '0.2.0' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {}, fork: {} },
      },
      authMethods: [],
    };
  }
  if (!initialized) throw new ProtocolError('Initialize first', -32600);
  if (method === 'session/new') {
    const target = resolveTargetFromCwd(params.cwd, defaultTarget);
    let sessionCatalog;
    let authError = null;
    try {
      sessionCatalog = await refreshCatalog(target);
    } catch (err) {
      if (err instanceof ProtocolError && err.code === -32602) {
        authError = err.message;
        sessionCatalog = catalog;
      } else {
        throw err;
      }
    }
    const requestedModel = params.modelId ?? params.model ?? sessionCatalog.defaultModelId;
    const selectedEntry = sessionCatalog.models.find(m => m.modelId === requestedModel);
    const requestedThinking = params.thinkingLevel ?? params.thinking_level ?? selectedEntry?.defaultThinkingLevel;
    const validated = authError
      ? null
      : await validateSelection(requestedModel, requestedThinking, target);

    const resolvedTarget = {
      project: validated?.project ?? sessionCatalog.project ?? target.project,
      repository: target.repository,
      template: target.template,
      compartment: validated?.compartment ?? sessionCatalog.compartment,
      policyRevision: validated?.policyRevision ?? sessionCatalog.policyRevision,
    };
    const rawForkFrom = optionalNonEmptyString(
      params.forkFromSessionId ?? params.fork_from_session_id ?? params._meta?.forkFromSessionId,
    );
    if (rawForkFrom) validateId(rawForkFrom);
    const sessionId = randomBytes(16).toString('hex');
    sessions.set(sessionId, {
      dispatcherSessionId: sessionId,
      created: false,
      hasCompletedTurn: false,
      authError,
      harness,
      harnessId: null,
      sandboxId: null,
      sandboxEndpointId: null,
      forkFromSessionId: rawForkFrom ?? null,
      t3ThreadId: extractT3ThreadId(params),
      modelId: requestedModel,
      thinkingLevel: requestedThinking,
      explicitModel: Boolean(params.modelId ?? params.model),
      explicitThinking: Boolean(params.thinkingLevel ?? params.thinking_level),
      target: resolvedTarget,
      skills: Array.isArray(sessionCatalog.skills) ? sessionCatalog.skills : [],
      cursor: { lastSequence: 0 },
      t3McpProxy: T3McpProxy.fromAcpParams(params, process.env),
      titleEmitted: false,
    });
    return { ...buildSetup(sessionCatalog, requestedModel, requestedThinking), sessionId };
  }
  if (!method.startsWith('session/')) throw new ProtocolError('Method not found', -32601);
  if (method === 'session/list') {
    const listed = await listSessions(dispatcherConfig);
    const filterCwd = typeof params?.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : null;
    const filterTarget = filterCwd ? resolveTargetFromCwd(filterCwd, defaultTarget) : null;
    const items = [];
    for (const row of listed) {
      const sid = row.session_id ?? row.sessionId;
      if (typeof sid !== 'string' || !/^[a-f0-9]{32}$/.test(sid)) continue;
      if (row.harness && row.harness !== harness) continue;
      if (filterTarget?.project && row.project && row.project !== filterTarget.project) continue;
      items.push({
        sessionId: sid,
        cwd: filterCwd ?? defaultTarget?.cwd ?? process.cwd(),
        title: row.title ?? `${row.harness ?? harness} — ${row.project ?? 'scratch'}`,
        updatedAt: row.updated_at ?? row.created_at ?? null,
      });
    }
    return { sessions: items };
  }
  const { sessionId } = params;
  validateId(sessionId);
  if (method === 'session/resume' || method === 'session/load') {
    const existing = sessions.get(sessionId);
    const incomingThreadId = extractT3ThreadId(params);
    const registryEntry = !existing && incomingThreadId ? lookupThreadSession(threadRegistryPath, incomingThreadId) : null;
    const preResolvedHarness = existing?.harness ?? registryEntry?.harness ?? harness;
    const useRegistry = Boolean(
      registryEntry?.dispatcherSessionId &&
      (!registryEntry.harness || registryEntry.harness === preResolvedHarness),
    );
    const lookupSessionId = useRegistry ? registryEntry.dispatcherSessionId : sessionId;
    const remote = !existing && !useRegistry
      ? await getSession(dispatcherConfig, lookupSessionId).catch(() => null)
      : null;
    const sessionHarness = existing?.harness ?? (remote?.harness && Object.hasOwn(HARNESSES, remote.harness) ? remote.harness : preResolvedHarness);
    const baseTarget = existing?.target ?? resolveTargetFromCwd(params.cwd, defaultTarget);
    const target = remote
      ? {
          project: remote.project ?? baseTarget.project,
          repository: remote.repository ?? baseTarget.repository,
          template: remote.template ?? baseTarget.template,
          compartment: remote.compartment ?? baseTarget.compartment,
          policyRevision: remote.policy_revision ?? baseTarget.policyRevision,
        }
      : baseTarget;
    const sessionCatalog = await refreshCatalog(target, sessionHarness);
    if (!existing) {
      const resolvedDispatcherSessionId = lookupSessionId;
      const defaultEntry = sessionCatalog.models.find(m => m.modelId === sessionCatalog.defaultModelId) ?? sessionCatalog.models[0];
      const hydratedModelId = remote?.model_id ?? ((useRegistry && registryEntry.modelId) ? registryEntry.modelId : defaultEntry?.modelId);
      const resumedSession = {
        dispatcherSessionId: resolvedDispatcherSessionId,
        created: true,
        hasCompletedTurn: true,
        harness: sessionHarness,
        harnessId: remote?.harness_id ?? (useRegistry ? (registryEntry.harnessId ?? null) : null),
        sandboxId: remote?.sandbox_id ?? null,
        sandboxEndpointId: remote?.sandbox_endpoint_id ?? null,
        t3ThreadId: incomingThreadId,
        modelId: hydratedModelId,
        thinkingLevel: (useRegistry && registryEntry.thinkingLevel) ? registryEntry.thinkingLevel : defaultEntry?.defaultThinkingLevel,
        target: {
          project: remote?.project ?? sessionCatalog.project ?? target.project,
          repository: remote?.repository ?? target.repository,
          template: remote?.template ?? target.template,
          compartment: remote?.compartment ?? sessionCatalog.compartment ?? target.compartment,
          policyRevision: remote?.policy_revision ?? sessionCatalog.policyRevision ?? target.policyRevision,
        },
        skills: Array.isArray(sessionCatalog.skills) ? sessionCatalog.skills : [],
        cursor: { lastSequence: 0 },
        t3McpProxy: T3McpProxy.fromAcpParams(params, process.env),
        titleEmitted: true,
      };
      sessions.set(sessionId, resumedSession);
      if (incomingThreadId) {
        recordThreadSession(threadRegistryPath, incomingThreadId, {
          dispatcherSessionId: resolvedDispatcherSessionId,
          harness: sessionHarness,
          harnessId: resumedSession.harnessId,
          modelId: resumedSession.modelId,
          thinkingLevel: resumedSession.thinkingLevel,
          target: resumedSession.target,
        });
      }
    } else {
      if (!existing.t3McpProxy) {
        existing.t3McpProxy = T3McpProxy.fromAcpParams(params, process.env);
      }
      if (incomingThreadId && !existing.t3ThreadId) {
        existing.t3ThreadId = incomingThreadId;
        if (existing.created !== false) {
          recordThreadSession(threadRegistryPath, incomingThreadId, {
            dispatcherSessionId: existing.dispatcherSessionId ?? sessionId,
            harness: existing.harness ?? harness,
            harnessId: existing.harnessId ?? null,
            target: existing.target ?? target,
          });
        }
      }
    }
    const resumed = sessions.get(sessionId);
    if (method === 'session/load') {
      const entries = await getTranscript(dispatcherConfig, resumed.dispatcherSessionId ?? sessionId).catch(() => []);
      for (const entry of entries) {
        const text = typeof entry.content === 'string' ? entry.content : (typeof entry.text === 'string' ? entry.text : '');
        if (!text) continue;
        if (entry.role === 'user') {
          send('session/update', {
            sessionId,
            update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } },
          });
        } else if (entry.role === 'assistant') {
          send('session/update', {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          });
        }
      }
    }
    return buildSetup(sessionCatalog, resumed.modelId, resumed.thinkingLevel);
  }
  if (method === 'session/fork') {
    const source = sessions.get(sessionId);
    const sourceDispatcherSessionId = source?.dispatcherSessionId ?? sessionId;
    const target = source?.target ?? resolveTargetFromCwd(params.cwd, defaultTarget);
    const targetHarness = optionalNonEmptyString(params.harness) ?? source?.harness ?? harness;
    if (!Object.hasOwn(HARNESSES, targetHarness)) {
      throw new ProtocolError(`Unsupported harness '${targetHarness}'`, -32602);
    }
    const sessionCatalog = await refreshCatalog(target, targetHarness);
    const requestedModel =
      params.modelId ??
      params.model ??
      (targetHarness === source?.harness ? source?.modelId : undefined) ??
      sessionCatalog.defaultModelId;
    const selectedEntry = sessionCatalog.models.find(m => m.modelId === requestedModel);
    const requestedThinking =
      params.thinkingLevel ??
      params.thinking_level ??
      (targetHarness === source?.harness && requestedModel === source?.modelId ? source?.thinkingLevel : undefined) ??
      selectedEntry?.defaultThinkingLevel;
    const validated = await validateSelection(
      requestedModel,
      requestedThinking,
      target,
      targetHarness,
    );
    const resolvedTarget = {
      project: validated?.project ?? sessionCatalog.project ?? target.project,
      repository: target.repository,
      template: target.template,
      compartment: validated?.compartment ?? sessionCatalog.compartment ?? target.compartment,
      policyRevision: validated?.policyRevision ?? sessionCatalog.policyRevision ?? target.policyRevision,
    };
    const forked = await forkSession(dispatcherConfig, sourceDispatcherSessionId, {
      harness: targetHarness,
      model: requestedModel,
      thinkingLevel: requestedThinking,
      repository: resolvedTarget.repository,
      project: resolvedTarget.project,
      compartment: resolvedTarget.compartment,
      policyRevision: resolvedTarget.policyRevision,
      template: resolvedTarget.template,
    });
    validateId(forked.session_id);
    const forkedHarness = forked.harness ?? targetHarness;
    const forkedThreadId = extractT3ThreadId(params);
    sessions.set(forked.session_id, {
      dispatcherSessionId: forked.session_id,
      forkedFromSessionId: forked.forked_from_session_id ?? sourceDispatcherSessionId,
      created: true,
      hasCompletedTurn: false,
      authError: null,
      harness: forkedHarness,
      harnessId: forked.harness_id ?? null,
      sandboxId: null,
      sandboxEndpointId: forked.sandbox_endpoint_id ?? null,
      t3ThreadId: forkedThreadId,
      modelId: requestedModel,
      thinkingLevel: requestedThinking,
      target: resolvedTarget,
      skills: Array.isArray(sessionCatalog.skills) ? sessionCatalog.skills : [],
      cursor: { lastSequence: 0 },
      t3McpProxy: T3McpProxy.fromAcpParams(params, process.env),
      titleEmitted: false,
    });
    if (forkedThreadId) {
      recordThreadSession(threadRegistryPath, forkedThreadId, {
        dispatcherSessionId: forked.session_id,
        harness: forkedHarness,
        harnessId: forked.harness_id ?? null,
        target: resolvedTarget,
      });
    }
    return {
      ...buildSetup(sessionCatalog, requestedModel, requestedThinking),
      sessionId: forked.session_id,
      forkedFromSessionId: forked.forked_from_session_id ?? sourceDispatcherSessionId,
      harness: forkedHarness,
      harnessId: forked.harness_id ?? null,
      sandboxEndpointId: forked.sandbox_endpoint_id ?? null,
      seededEntries: forked.seeded_entries ?? 0,
    };
  }
  const session = sessions.get(sessionId);
  if (!session) throw new ProtocolError('Open the session first');
  switch (method) {
    case 'session/set_model': {
      const target = session.target ?? defaultTarget;
      const sessionHarness = session.harness ?? harness;
      const sessionCatalog = await refreshCatalog(target, sessionHarness);
      const nextModel = params.modelId;
      const entry = sessionCatalog.models.find(m => m.modelId === nextModel);
      let nextThinking = session.thinkingLevel;
      if (entry && entry.thinkingLevels.length > 0 && !entry.thinkingLevels.includes(nextThinking)) {
        nextThinking = entry.defaultThinkingLevel ?? entry.thinkingLevels[0];
      } else if (entry && entry.thinkingLevels.length === 0) {
        nextThinking = undefined;
      }
      await validateSelection(nextModel, nextThinking, target, sessionHarness);
      session.modelId = nextModel;
      session.thinkingLevel = nextThinking;
      session.explicitModel = true;
      if (session.t3ThreadId && session.dispatcherSessionId) {
        recordThreadSession(threadRegistryPath, session.t3ThreadId, {
          dispatcherSessionId: session.dispatcherSessionId,
          harness: session.harness ?? harness,
          harnessId: session.harnessId ?? null,
          modelId: session.modelId,
          thinkingLevel: session.thinkingLevel,
          target: session.target ?? defaultTarget,
        });
      }
      return {};
    }
    case 'session/set_config_option': {
      const target = session.target ?? defaultTarget;
      const sessionHarness = session.harness ?? harness;
      const sessionCatalog = await refreshCatalog(target, sessionHarness);
      if (params.configId === 'model') {
        const nextModel = params.value;
        const entry = sessionCatalog.models.find(m => m.modelId === nextModel);
        let nextThinking = session.thinkingLevel;
        if (entry && entry.thinkingLevels.length > 0 && !entry.thinkingLevels.includes(nextThinking)) {
          nextThinking = entry.defaultThinkingLevel ?? entry.thinkingLevels[0];
        } else if (entry && entry.thinkingLevels.length === 0) {
          nextThinking = undefined;
        }
        await validateSelection(nextModel, nextThinking, target, sessionHarness);
        session.modelId = nextModel;
        session.thinkingLevel = nextThinking;
        session.explicitModel = true;
        if (session.t3ThreadId && session.dispatcherSessionId) {
          recordThreadSession(threadRegistryPath, session.t3ThreadId, {
            dispatcherSessionId: session.dispatcherSessionId,
            harness: session.harness ?? harness,
            harnessId: session.harnessId ?? null,
            modelId: session.modelId,
            thinkingLevel: session.thinkingLevel,
            target: session.target ?? defaultTarget,
          });
        }
        return { configOptions: buildSetup(sessionCatalog, session.modelId, session.thinkingLevel).configOptions };
      }
      if (params.configId === 'thinking_level') {
        const nextThinking = params.value;
        if (typeof nextThinking !== 'string' || !nextThinking.trim()) {
          throw new ProtocolError('Unsupported option');
        }
        const effectiveModel = session.modelId ?? sessionCatalog.defaultModelId ?? sessionCatalog.models[0]?.modelId;
        await validateSelection(effectiveModel, nextThinking, target, sessionHarness);
        session.modelId = effectiveModel;
        session.thinkingLevel = nextThinking;
        session.explicitThinking = true;
        if (session.t3ThreadId && session.dispatcherSessionId) {
          recordThreadSession(threadRegistryPath, session.t3ThreadId, {
            dispatcherSessionId: session.dispatcherSessionId,
            harness: session.harness ?? harness,
            harnessId: session.harnessId ?? null,
            modelId: session.modelId,
            thinkingLevel: session.thinkingLevel,
            target: session.target ?? defaultTarget,
          });
        }
        return { configOptions: buildSetup(sessionCatalog, session.modelId, session.thinkingLevel).configOptions };
      }
      throw new ProtocolError('Unsupported option');
    }
    case 'session/handoff': {
      if (session.active) throw new ProtocolError('Session is busy');
      const targetHarness = optionalNonEmptyString(
        params.targetHarness ?? params.target_harness ?? params.harness,
      );
      if (!targetHarness || !Object.hasOwn(HARNESSES, targetHarness)) {
        throw new ProtocolError(`Unsupported target harness '${targetHarness ?? ''}'`, -32602);
      }
      const target = session.target ?? defaultTarget;
      const previousHarness = session.harness ?? harness;
      const nextCatalog = await refreshCatalog(target, targetHarness);
      const nextModel = params.modelId ?? params.model ?? nextCatalog.defaultModelId;
      const selectedEntry = nextCatalog.models.find(m => m.modelId === nextModel);
      const nextThinking = params.thinkingLevel ?? params.thinking_level ?? selectedEntry?.defaultThinkingLevel;
      await validateSelection(nextModel, nextThinking, target, targetHarness);

      if (session.created === false) {
        session.harness = targetHarness;
        session.modelId = nextModel;
        session.thinkingLevel = nextThinking;
        return {
          ...buildSetup(nextCatalog, session.modelId, session.thinkingLevel),
          sessionId,
          harness: targetHarness,
          previousHarness,
        };
      }

      const handedOff = await handoffSession(dispatcherConfig, session.dispatcherSessionId ?? sessionId, {
        targetHarness,
        model: nextModel,
        thinkingLevel: nextThinking,
        confirmBrokerClosure: params.confirmBrokerClosure ?? params.confirm_broker_closure,
        repository: target.repository,
        project: target.project,
        template: target.template,
      });
      session.dispatcherSessionId = handedOff.session_id ?? session.dispatcherSessionId ?? sessionId;
      session.harness = handedOff.harness ?? targetHarness;
      session.harnessId = handedOff.harness_id ?? session.harnessId;
      session.modelId = handedOff.model_id ?? nextModel;
      session.thinkingLevel = nextThinking;
      if (handedOff.sandbox_id !== undefined) session.sandboxId = handedOff.sandbox_id;
      if (handedOff.sandbox_endpoint_id !== undefined) session.sandboxEndpointId = handedOff.sandbox_endpoint_id;
      session.titleEmitted = true;

      if (session.t3ThreadId) {
        recordThreadSession(threadRegistryPath, session.t3ThreadId, {
          dispatcherSessionId: session.dispatcherSessionId,
          harness: session.harness,
          harnessId: session.harnessId,
          target,
        });
      }

      return {
        ...buildSetup(nextCatalog, session.modelId, session.thinkingLevel),
        sessionId,
        harness: session.harness,
        previousHarness: handedOff.previous_harness ?? previousHarness,
        harnessId: session.harnessId ?? null,
        sandboxId: session.sandboxId ?? null,
        sandboxEndpointId: session.sandboxEndpointId ?? null,
        transcriptEntries: handedOff.transcript_entries ?? 0,
      };
    }
    case 'session/cancel':
      if (session.active) {
        session.active.cancel.abort();
      } else if (session.created !== false) {
        await cancelActiveInvocations(dispatcherConfig, session.dispatcherSessionId ?? sessionId, {
          signal: disconnect.signal,
        }).catch(() => {});
      }
      return {};
    case 'session/close':
      if (session.active) {
        session.active.cancel.abort();
        await session.active.result.catch(() => {});
      }
      if (session.created !== false) {
        const target = session.target ?? defaultTarget;
        await deleteSession(dispatcherConfig, session.dispatcherSessionId ?? sessionId, {
          harnessId: session.harnessId,
          project: target.project,
          repository: target.repository,
          compartment: target.compartment,
          policyRevision: target.policyRevision,
        }).catch(() => {});
      }
      sessions.delete(sessionId);
      return {};
    case 'session/delete':
      if (session.active) throw new ProtocolError('Session is busy');
      if (session.created !== false) {
        const target = session.target ?? defaultTarget;
        await deleteSession(dispatcherConfig, session.dispatcherSessionId ?? sessionId, {
          harnessId: session.harnessId,
          project: target.project,
          repository: target.repository,
          compartment: target.compartment,
          policyRevision: target.policyRevision,
        });
      }
      if (session.t3ThreadId) {
        removeThreadSession(threadRegistryPath, session.t3ThreadId, session.dispatcherSessionId ?? sessionId);
      }
      sessions.delete(sessionId);
      return {};
    case 'session/prompt': {
      if (!interactive) throw new ProtocolError(`Only interactive T3 threads may prompt hosted ${harnessMeta.displayName}`);
      if (session.active) throw new ProtocolError('Prompt already in progress');
      const blocks = params.prompt;
      if (!Array.isArray(blocks)) throw new ProtocolError('Only text prompts are supported');
      const command = previewCommand(blocks);
      let result;
      const cancel = new AbortController();
      const update = event => send({ method: 'session/update', params: { sessionId, update: event } });
      if (command) {
        if (!blocks.every(part => part?.type === 'text' && typeof part.text === 'string')) {
          throw new ProtocolError('Only text prompts are supported');
        }
        const effectiveSessionId = session.dispatcherSessionId ?? sessionId;
        const previewConfig = { dispatcher: dispatcherConfig, previewOrigin };
        result = runPreview(previewConfig, effectiveSessionId, command, update, cancel.signal, disconnect.signal);
      } else {
        if (session.authError) {
          update({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: session.authError },
          });
          return { stopReason: 'refusal' };
        }
        const { message, attachments } = extractPromptAndAttachments(blocks);
        result = (async () => {
          const sessionHarness = session.harness ?? harness;
          const lifecycleActivity = createLifecycleActivity(update, { harness: sessionHarness });
          let effectiveSessionId = session.dispatcherSessionId ?? sessionId;
          let createdSession = null;
          let createdFreshSession = false;
          if (session.created === false) {
            const target = session.target ?? defaultTarget;
            const handoffInfo = parseContextHandoffPrompt(message);
            const registrySource = handoffInfo?.sourceThreadId
              ? lookupThreadSession(threadRegistryPath, handoffInfo.sourceThreadId)
              : null;
            const initialPhase = session.forkFromSessionId || (handoffInfo?.kind === 'fork' && registrySource?.dispatcherSessionId)
              ? { phase: 'forking_session', label: `Forking ${sessionHarness} session…` }
              : (handoffInfo?.kind === 'handoff' && registrySource?.dispatcherSessionId
                ? { phase: 'handing_off_session', label: `Handing off to ${sessionHarness}…` }
                : { phase: 'starting_session', label: `Launching ${sessionHarness}…` });
            lifecycleActivity.setBootPhase(initialPhase.phase, initialPhase.label);
            try {

            if (session.forkFromSessionId) {
              const forked = await forkSession(dispatcherConfig, session.forkFromSessionId, {
                harness: sessionHarness,
                model: session.modelId,
                thinkingLevel: session.thinkingLevel,
                repository: target.repository,
                project: target.project,
                compartment: target.compartment,
                policyRevision: target.policyRevision,
                template: target.template,
                signal: cancel.signal,
              });
              validateId(forked.session_id);
              effectiveSessionId = forked.session_id;
              session.dispatcherSessionId = effectiveSessionId;
              session.forkedFromSessionId = forked.forked_from_session_id ?? session.forkFromSessionId;
              session.harness = forked.harness ?? sessionHarness;
              session.harnessId = forked.harness_id ?? null;
              session.sandboxId = null;
              session.sandboxEndpointId = forked.sandbox_endpoint_id ?? null;
              createdSession = forked;
              createdFreshSession = true;
              session.created = true;
            } else if (handoffInfo?.kind === 'fork' && registrySource?.dispatcherSessionId) {
              if (!session.explicitModel && registrySource.harness === sessionHarness && registrySource.modelId) {
                session.modelId = registrySource.modelId;
              }
              if (!session.explicitThinking && registrySource.harness === sessionHarness && registrySource.thinkingLevel) {
                session.thinkingLevel = registrySource.thinkingLevel;
              }
              try {
                const forked = await forkSession(dispatcherConfig, registrySource.dispatcherSessionId, {
                  harness: sessionHarness,
                  model: session.modelId,
                  thinkingLevel: session.thinkingLevel,
                  repository: target.repository,
                  project: target.project,
                  compartment: target.compartment,
                  policyRevision: target.policyRevision,
                  template: target.template,
                  signal: cancel.signal,
                });
                validateId(forked.session_id);
                effectiveSessionId = forked.session_id;
                session.dispatcherSessionId = effectiveSessionId;
                session.forkedFromSessionId = forked.forked_from_session_id ?? registrySource.dispatcherSessionId;
                session.harness = forked.harness ?? sessionHarness;
                session.harnessId = forked.harness_id ?? null;
                session.sandboxId = null;
                session.sandboxEndpointId = forked.sandbox_endpoint_id ?? null;
                createdSession = forked;
                createdFreshSession = true;
                session.created = true;
              } catch (err) {
                if (!(err instanceof ProtocolError) || (err.statusCode !== 404 && err.statusCode !== 409)) {
                  throw err;
                }
              }
            } else if (handoffInfo?.kind === 'handoff' && registrySource?.dispatcherSessionId) {
              try {
                const handedOff = await handoffSession(dispatcherConfig, registrySource.dispatcherSessionId, {
                  targetHarness: sessionHarness,
                  model: session.modelId,
                  thinkingLevel: session.thinkingLevel,
                  repository: target.repository,
                  project: target.project,
                  template: target.template,
                  signal: cancel.signal,
                });
                validateId(handedOff.session_id);
                effectiveSessionId = handedOff.session_id;
                session.dispatcherSessionId = effectiveSessionId;
                session.harness = handedOff.harness ?? sessionHarness;
                session.harnessId = handedOff.harness_id ?? null;
                session.sandboxId = handedOff.sandbox_id ?? null;
                session.sandboxEndpointId = handedOff.sandbox_endpoint_id ?? null;
                session.t3ThreadId = session.t3ThreadId ?? handoffInfo.sourceThreadId;
                session.titleEmitted = true;
                createdSession = handedOff;
                session.created = true;
              } catch (err) {
                if (!(err instanceof ProtocolError) || (err.statusCode !== 404 && err.statusCode !== 409)) {
                  throw err;
                }
              }
            }

            if (session.created === false) {
              const created = await createSession(dispatcherConfig, {
                sessionId: effectiveSessionId,
                project: target.project,
                repository: target.repository,
                template: target.template,
                compartment: target.compartment,
                policyRevision: target.policyRevision,
                harness: sessionHarness,
                model: session.modelId,
                thinkingLevel: session.thinkingLevel,
                signal: cancel.signal,
              });
              validateId(created.session_id);
              effectiveSessionId = created.session_id;
              session.dispatcherSessionId = effectiveSessionId;
              createdSession = created;
              createdFreshSession = true;
              session.created = true;
              session.harnessId = created.harness_id;
            }

            if (session.t3ThreadId) {
              recordThreadSession(threadRegistryPath, session.t3ThreadId, {
                dispatcherSessionId: effectiveSessionId,
                harness: session.harness ?? sessionHarness,
                harnessId: session.harnessId ?? null,
                modelId: session.modelId,
                thinkingLevel: session.thinkingLevel,
                target,
              });
            }
            } catch (err) {
              lifecycleActivity.finish(false);
              throw err;
            }
          }
          let outcome;
          try {
            outcome = await promptDispatcher(
              dispatcherConfig,
              effectiveSessionId,
              {
                message,
                harness: session.harness ?? harness,
                model: session.modelId,
                thinkingLevel: session.thinkingLevel,
                attachments,
                cursor: session.cursor,
                target: session.target ?? defaultTarget,
                sessionState: session,
                createdSession,
                t3McpProxy: session.t3McpProxy,
                lifecycleActivity,
                onTitleEmitted: () => {
                  session.titleEmitted = true;
                },
              },
              update,
              cancel.signal,
              disconnect.signal,
            );
          } catch (err) {
            if (createdFreshSession && !session.hasCompletedTurn && !cancel.signal.aborted && !disconnect.signal.aborted) {
              const target = session.target ?? defaultTarget;
              await deleteSession(dispatcherConfig, effectiveSessionId, {
                harnessId: session.harnessId,
                project: target.project,
                repository: target.repository,
                compartment: target.compartment,
                policyRevision: target.policyRevision,
              }).catch(() => {});
              session.created = false;
              session.harnessId = null;
              session.dispatcherSessionId = randomBytes(16).toString('hex');
              session.cursor = { lastSequence: 0 };
            }
            throw err;
          }
          const isFirstCompletedTurn = !session.hasCompletedTurn;
          if (outcome?.stopReason !== 'cancelled') {
            session.hasCompletedTurn = true;
          }
          if (outcome?.stopReason !== 'cancelled' && isFirstCompletedTurn && !session.titleEmitted) {
            const derivedTitle = deriveThreadTitle(message);
            if (derivedTitle) {
              session.titleEmitted = true;
              update({ sessionUpdate: 'session_info_update', title: derivedTitle });
              if (session.t3McpProxy) {
                void session.t3McpProxy.call('t3_thread_update', { action: 'rename', title: derivedTitle }).catch(() => {});
              }
            }
          }
          return outcome;
        })();
      }
      session.active = { cancel, result };
      try {
        return await result;
      } finally {
        delete session.active;
      }
    }
    default:
      throw new ProtocolError('Method not found', -32601);
  }
}

async function dispatch(request) {
  const { id, method, params = {} } = request ?? {};
  const validId = typeof id === 'string' || Number.isSafeInteger(id);
  if (request?.jsonrpc !== '2.0' || typeof method !== 'string' || (id !== undefined && !validId)) {
    send({ id: null, error: { code: -32600, message: 'Invalid request' } });
    return;
  }
  if (!validId && method !== 'session/cancel') return;
  try {
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new ProtocolError('Invalid parameters');
    const result = await invoke(method, params);
    if (validId) send({ id, result });
    if (method === 'session/new' || method === 'session/resume' || method === 'session/fork') {
      const advertisedSessionId = method === 'session/resume' ? params?.sessionId : result?.sessionId;
      if (typeof advertisedSessionId === 'string' && advertisedSessionId.length > 0) {
        const sessionSkills = sessions.get(advertisedSessionId)?.skills ?? catalog.skills ?? [];
        const availableCommands = [
          {
            name: 'preview',
            description: 'Show or revoke a preview URL for a sandbox port',
            input: { hint: 'PORT (1024-65535) or revoke PREVIEW_ID' },
          },
          ...sessionSkills.map(skill => ({
            name: `$${skill.name}`,
            description: skill.description || `Invoke the ${skill.name} skill`,
          })),
        ];
        send({
          method: 'session/update',
          params: {
            sessionId: advertisedSessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands,
            },
          },
        });
      }
    }
  } catch (error) {
    const { code, message } = error instanceof ProtocolError ? error : new ProtocolError('Agent Plane operation failed', -32000);
    if (validId) send({ id, error: { code, message } });
  }
}

function shutdown() {
  disconnect.abort();
  process.stdin.destroy();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.stdout.on('error', shutdown);
try {
  for await (const request of records(process.stdin)) void dispatch(request);
} catch (error) {
  if (!disconnect.signal.aborted) {
    send({ id: null, error: { code: -32700, message: 'Invalid ACP input' } });
    process.exitCode = 1;
  }
} finally {
  shutdown();
}
