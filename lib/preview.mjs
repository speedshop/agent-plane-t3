import { isIP } from 'node:net';
import { requestJson } from './dispatcher.mjs';
import { ProtocolError } from './wire.mjs';

const timeoutMs = 35_000;
const maxPreviews = 8;
const maxWorkspacePages = 50;
const hexId = /^[0-9a-f]{32}$/;
const workspaceStatuses = new Set(['starting', 'running', 'exited', 'expired', 'suspended', 'archived']);
const cancelled = { stopReason: 'cancelled' };

export function previewCommand(blocks) {
  if (!blocks.some(block => block?.type === 'text' && typeof block.text === 'string' &&
    /^\s*\/preview(?=\s|$)/.test(block.text))) return;
  if (blocks.length === 1) {
    const { text } = blocks[0];
    const lookup = /^\/preview ([1-9][0-9]{3,4})$/.exec(text);
    if (lookup && validPort(lookup[1])) return { port: lookup[1] };
    const revoke = /^\/preview revoke ([0-9a-f]{32})$/.exec(text);
    if (revoke) return { revokeId: revoke[1] };
  }
  throw new ProtocolError('Use /preview PORT (1024-65535) or /preview revoke PREVIEW_ID as the only text in the prompt.');
}

function validPort(port) {
  return Number(port) >= 1024 && Number(port) <= 65535;
}

function failed(message) {
  return new ProtocolError(message, -32603);
}

function previewOrigin(value) {
  const origin = typeof value === 'string' ? URL.parse(value) : null;
  if (!origin || value !== origin.origin || origin.port === '0') return;
  const { protocol, hostname, port } = origin;
  if (protocol === 'http:' && hostname === 'localhost' && port) return origin;
  if (protocol === 'https:' && !isIP(hostname) && hostname.includes('.') && !hostname.endsWith('.localhost') &&
      hostname.length <= 220 && hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return origin;
  }
}

function revokeInstructions(sessionId, id) {
  return `To revoke in your operator terminal: \`ap preview revoke ${sessionId} ${id}\``;
}

async function runningSandboxFromDispatcher(dispatcher, sessionId, signal) {
  const matches = [];
  let after = 0;
  for (let page = 0; page < maxWorkspacePages; page += 1) {
    let res;
    try {
      res = await requestJson(dispatcher, 'GET', `/v1/workspaces?after=${after}`, undefined, { signal, timeoutMs });
    } catch (err) {
      if (signal.aborted) throw err;
      throw failed('Could not list Agent Plane workspaces.');
    }
    if (res.status < 200 || res.status >= 300) {
      throw failed('Could not list Agent Plane workspaces.');
    }
    const workspaces = res.body?.workspaces;
    if (!Array.isArray(workspaces)) {
      throw failed('Invalid Agent Plane workspace list.');
    }
    for (const row of workspaces) {
      if (!row || typeof row !== 'object' ||
          typeof row.session_id !== 'string' || !hexId.test(row.session_id) ||
          typeof row.sandbox_id !== 'string' || !hexId.test(row.sandbox_id) ||
          typeof row.status !== 'string' || !workspaceStatuses.has(row.status)) {
        throw failed('Invalid Agent Plane workspace list.');
      }
      if (row.session_id === sessionId && row.status === 'running') {
        matches.push(row.sandbox_id);
      }
    }
    const nextAfter = res.body?.next_after;
    if (nextAfter === null || nextAfter === undefined) {
      if (!matches.length) throw failed('No running Agent Plane workspace for this thread. Nothing was started or woken.');
      if (matches.length !== 1) throw failed('Multiple running Agent Plane workspaces for this thread. No preview list was requested.');
      return matches[0];
    }
    if (!Number.isSafeInteger(nextAfter) || nextAfter <= after) {
      throw failed('Invalid Agent Plane workspace list.');
    }
    after = nextAfter;
  }
  throw failed('Invalid Agent Plane workspace list.');
}

async function recordedPreviewsFromDispatcher(dispatcher, sessionId, sandbox, origin, signal) {
  let res;
  try {
    res = await requestJson(dispatcher, 'GET', `/v1/workspaces/${sessionId}/${sandbox}/previews`, undefined, { signal, timeoutMs });
  } catch (err) {
    if (signal.aborted) throw err;
    throw failed('Could not list Agent Plane previews.');
  }
  if (res.status < 200 || res.status >= 300) {
    throw failed('Could not list Agent Plane previews.');
  }
  const invalid = () => failed('Invalid Agent Plane preview list.');
  const body = res.body;
  if (!body || typeof body !== 'object' ||
      body.session_id !== sessionId || body.sandbox_id !== sandbox ||
      !Array.isArray(body.previews) || body.previews.length > maxPreviews) {
    throw invalid();
  }
  const ids = new Set();
  return body.previews.map(entry => {
    if (!entry || typeof entry !== 'object') throw invalid();
    const { preview_id: id, port, expires_at: expiresAt } = entry;
    if (typeof id !== 'string' || !hexId.test(id) || ids.has(id) ||
        !Number.isSafeInteger(port) || !validPort(port) ||
        !Number.isSafeInteger(expiresAt) || expiresAt < 0) {
      throw invalid();
    }
    ids.add(id);
    const url = `${origin.protocol}//${id}.${origin.host}/`;
    return { port: String(port), expiresAt, url, id };
  });
}

export async function runPreview(config, sessionId, command, update, cancel, disconnect) {
  const signal = AbortSignal.any([cancel, disconnect]);
  try {
    let text;
    if (command.revokeId) {
      text = `Preview ${command.revokeId} was not revoked.\n\n${revokeInstructions(sessionId, command.revokeId)}`;
    } else {
      const origin = previewOrigin(config.previewOrigin);
      if (!origin) throw failed('Set a valid preview_origin in the operator client.json and restart the adapter.');
      if (!config.dispatcher) {
        throw failed('Dispatcher configuration is required for hosted previews.');
      }
      const sandbox = await runningSandboxFromDispatcher(config.dispatcher, sessionId, signal);
      const previews = await recordedPreviewsFromDispatcher(config.dispatcher, sessionId, sandbox, origin, signal);
      const now = Date.now() / 1000;
      const matches = previews.filter(preview => preview.port === command.port && preview.expiresAt > now);
      text = matches.length
        ? `Recorded unexpired previews for port ${command.port} (reachability not checked):\n\n` +
          matches.map(({ url, id }) => {
            const address = origin.protocol === 'https:' ? `\`${url}\`` : url;
            return `${address}\n\n${revokeInstructions(sessionId, id)}`;
          }).join('\n\n')
        : `No recorded unexpired preview for port ${command.port}. If an earlier start was unconfirmed, revoke its ID or wait for expiry before retrying. To start one, run this in your operator terminal:\n\n` +
          `\`ap preview start ${sessionId} ${sandbox} ${command.port}\`\n\nThen send \`/preview ${command.port}\` again.`;
    }
    if (signal.aborted) return cancelled;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    return { stopReason: 'end_turn' };
  } catch (error) {
    if (signal.aborted) return cancelled;
    throw error;
  }
}
