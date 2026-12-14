import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { validateImageDataUri, validateInlineHtml } from './html_sanitize.mjs';
import { ProtocolError } from './wire.mjs';

const TOOL_KINDS = new Map([
  ['bash', 'execute'],
  ['shell', 'execute'],
  ['exec', 'execute'],
  ['edit', 'edit'],
  ['write', 'edit'],
  ['patch', 'edit'],
  ['read', 'read'],
  ['grep', 'search'],
  ['glob', 'search'],
  ['search', 'search'],
  ['html_preview', 'other'],
  ['html_render', 'other'],
]);

const REQUEST_TIMEOUT_MS = 15_000;
const STREAM_TIMEOUT_MS = 650_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const CANCELLED = { stopReason: 'cancelled' };

function failed(message) {
  return new ProtocolError(message, -32000);
}

function textBlock(text) {
  return { type: 'text', text };
}

export function readOperatorToken(home) {
  if (!home) return undefined;
  const tokenPath = join(home, 'operator.token');
  if (!existsSync(tokenPath)) return undefined;
  const token = readFileSync(tokenPath, 'utf8').trim();
  return token || undefined;
}

export function parseDispatcherUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const value = rawUrl.trim();
  if (value.startsWith('unix://')) {
    const socketPath = value.slice('unix://'.length);
    if (!socketPath.startsWith('/')) throw new ProtocolError('Invalid unix:// dispatcher_url');
    return { transport: 'unix', socketPath, basePath: '' };
  }
  if (value.startsWith('unix:')) {
    const socketPath = value.slice('unix:'.length);
    if (!socketPath.startsWith('/')) throw new ProtocolError('Invalid unix: dispatcher_url');
    return { transport: 'unix', socketPath, basePath: '' };
  }
  const parsed = URL.parse(value);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new ProtocolError('dispatcher_url must use unix://, http://, or https://');
  }
  return {
    transport: parsed.protocol === 'https:' ? 'https' : 'http',
    hostname: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
    basePath: parsed.pathname.replace(/\/+$/, ''),
  };
}

function requestOptions(target, method, path, headers) {
  const fullPath = `${target.basePath}${path}`;
  if (target.transport === 'unix') {
    return { socketPath: target.socketPath, method, path: fullPath, headers };
  }
  return {
    hostname: target.hostname,
    port: target.port,
    method,
    path: fullPath,
    headers,
  };
}

function httpModule(target) {
  return target.transport === 'https' ? https : http;
}

export function requestJson(config, method, path, body, { signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const target = parseDispatcherUrl(config.dispatcherUrl);
  if (!target) return Promise.reject(failed('Dispatcher URL is not configured'));

  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
  const headers = { Accept: 'application/json' };
  if (config.token) headers.Authorization = `Bearer ${config.token}`;
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(payload.length);
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? failed('Request aborted'));
    const req = httpModule(target).request(requestOptions(target, method, path, headers), res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_JSON_BYTES) {
          req.destroy(failed('Dispatcher response exceeded size limit'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const text = Buffer.concat(chunks, total).toString('utf8');
        let json = null;
        if (text.trim()) {
          try {
            json = JSON.parse(text);
          } catch {
            json = { raw: text };
          }
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: json });
      });
      res.on('error', err => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
    });

    const onAbort = () => {
      req.destroy(signal.reason ?? failed('Request aborted'));
    };
    const timer = setTimeout(() => {
      req.destroy(failed('Dispatcher request timed out'));
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', err => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function normalizeModelEntry(entry) {
  if (typeof entry === 'string' && entry.trim()) {
    const modelId = entry.trim();
    return { modelId, name: modelId, thinkingLevels: [], defaultThinkingLevel: undefined };
  }
  if (!entry || typeof entry !== 'object') return null;
  const modelId = entry.id ?? entry.model_id ?? entry.modelId;
  if (typeof modelId !== 'string' || !modelId.trim()) return null;
  const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : modelId.trim();
  const rawLevels = entry.thinking_levels ?? entry.thinkingLevels ?? [];
  const thinkingLevels = Array.isArray(rawLevels)
    ? rawLevels.filter(level => typeof level === 'string' && level.trim()).map(level => level.trim())
    : [];
  const rawDefault = entry.default_thinking_level ?? entry.defaultThinkingLevel;
  const defaultThinkingLevel = typeof rawDefault === 'string' && thinkingLevels.includes(rawDefault)
    ? rawDefault
    : thinkingLevels[0];
  return { modelId: modelId.trim(), name, thinkingLevels, defaultThinkingLevel };
}

export async function discoverModels(config, harness, { project, template, signal } = {}) {
  const params = new URLSearchParams({ harness });
  if (project) params.set('project', project);
  if (template) params.set('template', template);
  const res = await requestJson(config, 'GET', `/v1/models?${params.toString()}`, undefined, {
    signal,
    timeoutMs: 5_000,
  });
  if (res.status < 200 || res.status >= 300) {
    throw failed(`Dispatcher model discovery failed (HTTP ${res.status})`);
  }
  const list = Array.isArray(res.body) ? res.body : (Array.isArray(res.body?.models) ? res.body.models : []);
  const models = list.map(normalizeModelEntry).filter(Boolean);
  const requestedDefault = res.body?.default_model ?? res.body?.defaultModel;
  const defaultModelId = models.some(m => m.modelId === requestedDefault)
    ? requestedDefault
    : models[0]?.modelId;
  return { models, defaultModelId };
}

export async function validateModelSelection(config, { harness, model, thinkingLevel, repository, project, signal }) {
  const payload = { harness, model };
  if (thinkingLevel !== undefined && thinkingLevel !== null && thinkingLevel !== '') {
    payload.thinking_level = thinkingLevel;
  }
  if (repository) payload.repository = repository;
  if (project) payload.project = project;

  const res = await requestJson(config, 'POST', '/v1/models/validate', payload, { signal });
  if (res.status >= 200 && res.status < 300 && res.body?.valid !== false) {
    return { valid: true, model: res.body?.model ?? model, thinkingLevel: res.body?.thinking_level ?? thinkingLevel };
  }
  const reason = res.body?.error ?? res.body?.reason ?? res.body?.message ??
    `Invalid selection: harness=${harness}, model=${model}${thinkingLevel ? `, thinking_level=${thinkingLevel}` : ''}`;
  throw new ProtocolError(String(reason), -32602);
}

export async function createSession(config, { repository, harness, model, thinkingLevel, signal }) {
  const payload = { repository, harness, model_id: model, interface: 'gui' };
  if (thinkingLevel) payload.thinking_level = thinkingLevel;
  const res = await requestJson(config, 'POST', '/v1/sessions', payload, { signal });
  if (res.status < 200 || res.status >= 300 || !res.body?.session_id) {
    const reason = res.body?.error ?? res.body?.message ?? `Failed to create session (HTTP ${res.status})`;
    throw new ProtocolError(String(reason), res.status === 400 || res.status === 422 ? -32602 : -32000);
  }
  return res.body;
}

export async function deleteSession(config, sessionId, { signal } = {}) {
  const res = await requestJson(config, 'DELETE', `/v1/sessions/${sessionId}`, undefined, { signal });
  if (res.status < 200 || res.status >= 300 && res.status !== 404) {
    throw failed(`Failed to delete session (HTTP ${res.status})`);
  }
  return res.body ?? {};
}

export async function uploadAttachment(config, sessionId, dataUri, filename, { signal } = {}) {
  const validated = validateImageDataUri(dataUri);
  const payload = {
    data_uri: validated.dataUri,
    media_type: validated.mediaType,
  };
  if (filename) payload.filename = filename;
  const res = await requestJson(config, 'POST', `/v1/sessions/${sessionId}/attachments`, payload, { signal });
  if (res.status < 200 || res.status >= 300) {
    const reason = res.body?.error ?? res.body?.message ?? `Attachment upload failed (HTTP ${res.status})`;
    throw new ProtocolError(String(reason), res.status === 400 || res.status === 422 ? -32602 : -32000);
  }
  const attachmentId = res.body?.attachment_id ?? res.body?.id;
  if (typeof attachmentId !== 'string' || !attachmentId) {
    throw failed('Dispatcher did not return an attachment_id');
  }
  return { attachmentId, mediaType: validated.mediaType };
}

export async function getUsage(config, sessionId, { signal } = {}) {
  const res = await requestJson(config, 'GET', `/v1/sessions/${sessionId}/usage`, undefined, { signal });
  if (res.status < 200 || res.status >= 300) {
    throw failed(`Failed to fetch session usage (HTTP ${res.status})`);
  }
  return res.body ?? {};
}

export async function cancelInvocation(config, sessionId, invocationId) {
  try {
    await requestJson(config, 'POST', `/v1/sessions/${sessionId}/invocations/${encodeURIComponent(invocationId)}/cancel`, {});
  } catch {
    // Best-effort cancel; stream termination will settle the turn.
  }
}

async function* readEventStream(res) {
  const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
  const decoder = new TextDecoder('utf-8', { fatal: false });

  if (contentType.includes('application/json') && !contentType.includes('ndjson')) {
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const events = Array.isArray(body) ? body : (Array.isArray(body?.events) ? body.events : [body]);
    for (const event of events) yield event;
    return;
  }

  let buffer = '';
  let sseEventName = null;
  let sseDataLines = [];
  const isSse = contentType.includes('text/event-stream');

  for await (const chunk of res) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);

      if (isSse) {
        if (line === '') {
          if (sseDataLines.length > 0) {
            const rawData = sseDataLines.join('\n');
            sseDataLines = [];
            const eventType = sseEventName;
            sseEventName = null;
            if (rawData === '[DONE]') continue;
            const parsed = JSON.parse(rawData);
            if (eventType && typeof parsed === 'object' && parsed && !parsed.type) {
              parsed.type = eventType;
            }
            yield parsed;
          } else {
            sseEventName = null;
          }
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          sseEventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          sseDataLines.push(line.slice(5).trimStart());
        }
      } else {
        const trimmed = line.trim();
        if (!trimmed) continue;
        yield JSON.parse(trimmed);
      }
    }
  }

  buffer += decoder.decode();
  if (isSse && sseDataLines.length > 0) {
    const rawData = sseDataLines.join('\n');
    if (rawData !== '[DONE]') {
      const parsed = JSON.parse(rawData);
      if (sseEventName && typeof parsed === 'object' && parsed && !parsed.type) {
        parsed.type = sseEventName;
      }
      yield parsed;
    }
  } else if (!isSse && buffer.trim()) {
    yield JSON.parse(buffer.trim());
  }
}

function openEventStream(config, sessionId, invocationId, signal) {
  const target = parseDispatcherUrl(config.dispatcherUrl);
  if (!target) return Promise.reject(failed('Dispatcher URL is not configured'));

  const path = `/v1/sessions/${sessionId}/events?invocation_id=${encodeURIComponent(invocationId)}`;
  const headers = { Accept: 'text/event-stream, application/x-ndjson, application/json' };
  if (config.token) headers.Authorization = `Bearer ${config.token}`;

  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? failed('Stream aborted'));
    const req = httpModule(target).request(requestOptions(target, 'GET', path, headers), res => {
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        res.resume();
        reject(failed(`Dispatcher event stream failed (HTTP ${res.statusCode})`));
        return;
      }
      resolve({ req, res });
    });
    const onAbort = () => req.destroy(signal.reason ?? failed('Stream aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', err => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.end();
  });
}

function normalizeToolResultContent(event) {
  if (Array.isArray(event.content)) {
    return event.content
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => ({ type: 'content', content: textBlock(part.text) }));
  }
  const text = event.output ?? event.text ?? event.result;
  if (typeof text === 'string') {
    return [{ type: 'content', content: textBlock(text) }];
  }
  if (text && typeof text === 'object' && Array.isArray(text.content)) {
    return text.content
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => ({ type: 'content', content: textBlock(part.text) }));
  }
  return [];
}

export async function promptDispatcher(config, sessionId, options, update, cancel, disconnect) {
  const { message, harness, model, thinkingLevel, attachments = [] } = options;

  // 1. Validate & upload all image attachments up front before starting the invocation
  const uploadedIds = [];
  for (const attachment of attachments) {
    if (cancel.aborted || disconnect.aborted) return CANCELLED;
    const uploaded = await uploadAttachment(config, sessionId, attachment.dataUri, attachment.filename, {
      signal: AbortSignal.any([cancel, disconnect]),
    });
    uploadedIds.push(uploaded.attachmentId);
  }

  if (cancel.aborted || disconnect.aborted) return CANCELLED;

  // 2. Start invocation
  const invokeBody = {
    prompt: message,
    harness,
    model,
  };
  if (thinkingLevel) invokeBody.thinking_level = thinkingLevel;
  if (uploadedIds.length > 0) invokeBody.attachments = uploadedIds;

  const invokeRes = await requestJson(
    config,
    'POST',
    `/v1/sessions/${sessionId}/invocations`,
    invokeBody,
    { signal: AbortSignal.any([cancel, disconnect]) },
  );
  if (invokeRes.status < 200 || invokeRes.status >= 300) {
    const reason = invokeRes.body?.error ?? invokeRes.body?.message ?? `Invocation rejected (HTTP ${invokeRes.status})`;
    throw new ProtocolError(String(reason), invokeRes.status === 400 || invokeRes.status === 422 ? -32602 : -32000);
  }
  const invocationId = invokeRes.body?.invocation_id ?? invokeRes.body?.id;
  if (typeof invocationId !== 'string' || !invocationId) {
    throw failed('Dispatcher did not return an invocation_id');
  }

  // 3. Stream normalized events & handle mid-flight cancellation
  const streamAbort = new AbortController();
  const openTools = new Map(); // toolCallId -> toolName
  const blockedTools = new Set();
  let cancelSent = false;
  let cancelGraceTimer = null;
  let activeReq = null;

  const onDisconnect = () => {
    streamAbort.abort(new Error('Client disconnected'));
    activeReq?.destroy();
  };
  const onCancel = () => {
    if (cancelSent) return;
    cancelSent = true;
    void cancelInvocation(config, sessionId, invocationId);
    cancelGraceTimer = setTimeout(() => {
      streamAbort.abort(new Error('Cancel grace timeout'));
      activeReq?.destroy();
    }, 3_000);
  };

  disconnect.addEventListener('abort', onDisconnect, { once: true });
  cancel.addEventListener('abort', onCancel, { once: true });
  const overallTimer = setTimeout(() => {
    streamAbort.abort(failed('Invocation timed out'));
    activeReq?.destroy();
  }, STREAM_TIMEOUT_MS);

  if (cancel.aborted) onCancel();

  try {
    const { req, res } = await openEventStream(config, sessionId, invocationId, streamAbort.signal);
    activeReq = req;

    for await (const event of readEventStream(res)) {
      if (!event || typeof event !== 'object') continue;
      const type = event.type;

      switch (type) {
        case 'text_delta':
        case 'message_delta':
        case 'agent_message_chunk': {
          const text = event.delta ?? event.text ?? event.content?.text;
          if (typeof text === 'string' && text.length > 0) {
            update({ sessionUpdate: 'agent_message_chunk', content: textBlock(text) });
          }
          break;
        }
        case 'thinking_delta':
        case 'thought_delta':
        case 'agent_thought_chunk': {
          const text = event.delta ?? event.text ?? event.content?.text;
          if (typeof text === 'string' && text.length > 0) {
            update({ sessionUpdate: 'agent_thought_chunk', content: textBlock(text) });
          }
          break;
        }
        case 'tool_call':
        case 'tool_execution_start': {
          const toolCallId = String(event.tool_call_id ?? event.toolCallId ?? event.id ?? randomUUID());
          const title = String(event.tool_name ?? event.toolName ?? event.name ?? event.title ?? 'tool');
          const kind = event.kind ?? TOOL_KINDS.get(title) ?? 'other';
          const rawInput = event.input ?? event.args ?? event.rawInput ?? {};

          if (title === 'html_preview' || title === 'html_render') {
            try {
              validateInlineHtml(rawInput);
            } catch (err) {
              blockedTools.add(toolCallId);
              update({
                sessionUpdate: 'tool_call',
                toolCallId,
                title,
                kind,
                status: 'in_progress',
                rawInput: { blocked: true },
              });
              update({
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: 'failed',
                content: [{ type: 'content', content: textBlock(err.message) }],
              });
              break;
            }
          }

          openTools.set(toolCallId, title);
          update({
            sessionUpdate: 'tool_call',
            toolCallId,
            title,
            kind,
            status: 'in_progress',
            rawInput,
          });
          break;
        }
        case 'tool_result':
        case 'tool_execution_end': {
          const toolCallId = String(event.tool_call_id ?? event.toolCallId ?? event.id ?? '');
          if (blockedTools.has(toolCallId)) {
            blockedTools.delete(toolCallId);
            break;
          }
          const toolName = openTools.get(toolCallId) ?? event.tool_name ?? event.toolName;
          if (toolName === 'html_preview' || toolName === 'html_render') {
            const candidateHtml = event.html ?? (typeof event.output === 'object' ? event.output : undefined);
            if (candidateHtml !== undefined) {
              try {
                validateInlineHtml(candidateHtml);
              } catch (err) {
                openTools.delete(toolCallId);
                update({
                  sessionUpdate: 'tool_call_update',
                  toolCallId,
                  status: 'failed',
                  content: [{ type: 'content', content: textBlock(err.message) }],
                });
                break;
              }
            }
          }

          const isError = Boolean(event.is_error ?? event.isError ?? event.error);
          update({
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: isError ? 'failed' : 'completed',
            content: normalizeToolResultContent(event),
          });
          openTools.delete(toolCallId);
          break;
        }
        case 'diff': {
          const path = String(event.path ?? '');
          const oldText = typeof (event.old_text ?? event.oldText) === 'string' ? (event.old_text ?? event.oldText) : '';
          const newText = typeof (event.new_text ?? event.newText) === 'string' ? (event.new_text ?? event.newText) : '';
          const toolCallId = String(event.tool_call_id ?? event.toolCallId ?? `diff:${randomUUID()}`);
          if (!openTools.has(toolCallId)) {
            update({
              sessionUpdate: 'tool_call',
              toolCallId,
              title: path || 'diff',
              kind: 'edit',
              status: 'in_progress',
              rawInput: { path },
            });
          }
          update({
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: 'completed',
            content: [{ type: 'diff', path, oldText, newText }],
          });
          openTools.delete(toolCallId);
          break;
        }
        case 'html_preview':
        case 'html_render': {
          const toolCallId = String(event.tool_call_id ?? event.toolCallId ?? event.id ?? `${type}:${randomUUID()}`);
          try {
            const { html } = validateInlineHtml(event);
            update({
              sessionUpdate: 'tool_call',
              toolCallId,
              title: type,
              kind: 'other',
              status: 'in_progress',
              rawInput: { html },
            });
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: 'completed',
              content: [{ type: 'content', content: textBlock(html) }],
            });
          } catch (err) {
            update({
              sessionUpdate: 'tool_call',
              toolCallId,
              title: type,
              kind: 'other',
              status: 'in_progress',
              rawInput: { blocked: true },
            });
            update({
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: 'failed',
              content: [{ type: 'content', content: textBlock(err.message) }],
            });
          }
          break;
        }
        case 'session_info_update':
        case 'title_update': {
          if (typeof event.title === 'string' && event.title.trim()) {
            update({ sessionUpdate: 'session_info_update', title: event.title.trim() });
          }
          break;
        }
        case 'cancelled':
          return CANCELLED;
        case 'error':
          throw failed(String(event.message ?? event.error ?? 'Dispatcher invocation failed'));
        case 'invocation_end':
        case 'done':
        case 'completed': {
          if (cancel.aborted || event.aborted || event.status === 'cancelled' || event.stop_reason === 'cancelled') {
            return CANCELLED;
          }
          const stopReason = event.stop_reason ?? event.stopReason ?? 'end_turn';
          if (stopReason === 'max_tokens' || stopReason === 'length') return { stopReason: 'max_tokens' };
          return { stopReason: 'end_turn' };
        }
      }
    }

    if (cancel.aborted || disconnect.aborted) return CANCELLED;
    throw failed('Lost Dispatcher event stream before invocation completed');
  } catch (err) {
    if (cancel.aborted || disconnect.aborted) return CANCELLED;
    if (err instanceof ProtocolError) throw err;
    throw failed(err?.message || 'Dispatcher invocation failed');
  } finally {
    clearTimeout(overallTimer);
    if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
    disconnect.removeEventListener('abort', onDisconnect);
    cancel.removeEventListener('abort', onCancel);
    activeReq?.destroy();
    for (const toolCallId of openTools.keys()) {
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'failed',
        content: [{ type: 'content', content: textBlock('No result received; tool outcome unknown.') }],
      });
    }
    openTools.clear();
  }
}
