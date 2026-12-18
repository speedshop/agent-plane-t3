import http from 'node:http';
import https from 'node:https';
import { validateInlineHtml } from './html_sanitize.mjs';
import { ProtocolError } from './wire.mjs';

export const HTML_T3_TOOLS = new Set(['html_preview', 'html_render']);

export const ALLOWED_T3_TOOLS = new Set([
  'link_pull_request',
  'link_pull_requests',
  'unlink_pull_request',
  'unlink_pull_requests',
  'list_thread_pull_requests',
  'send_to_user',
  't3_thread_organize',
  't3_thread_update',
  't3_queue',
  ...HTML_T3_TOOLS,
]);

const ALLOWED_QUEUE_ACTIONS = new Set(['list', 'read']);
const STRIPPED_ARG_KEYS = new Set([
  'threadId',
  'thread_id',
  'threadIds',
  'thread_ids',
  'environmentId',
  'environment_id',
]);
const T3_SERVER_NAMES = new Set(['t3-code', 't3_code', 't3code']);
const MAX_MCP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MCP_TIMEOUT_MS = 15_000;

export class T3McpProxyError extends ProtocolError {
  constructor(message) {
    super(message, -32602);
  }
}

function extractFromHttpServer(server) {
  const endpoint = typeof server.url === 'string' ? server.url.trim() : '';
  const headers = Array.isArray(server.headers) ? server.headers : [];
  const authEntry = headers.find(
    hdr => hdr && typeof hdr === 'object' && String(hdr.name ?? '').toLowerCase() === 'authorization',
  );
  const authorization = typeof authEntry?.value === 'string' ? authEntry.value.trim() : '';
  return [endpoint || null, authorization || null];
}

function extractFromStdioBridgeServer(server) {
  const envEntries = Array.isArray(server.env) ? server.env : [];
  const envMap = {};
  for (const entry of envEntries) {
    if (entry && typeof entry === 'object' && typeof entry.name === 'string') {
      envMap[entry.name] = typeof entry.value === 'string' ? entry.value.trim() : '';
    }
  }
  return [envMap.T3_ACP_MCP_ENDPOINT || null, envMap.T3_ACP_MCP_AUTHORIZATION || null];
}

function extractFromServers(servers) {
  if (!Array.isArray(servers)) return [null, null];
  const server = servers.find(
    entry => entry && typeof entry === 'object' && T3_SERVER_NAMES.has(String(entry.name ?? '').toLowerCase()),
  );
  if (!server) return [null, null];
  if (server.type === 'http') return extractFromHttpServer(server);
  return extractFromStdioBridgeServer(server);
}

/**
 * Strictly allowlisted, single-thread proxy from Agent Plane to T3 Code's
 * local Streamable HTTP MCP endpoint.
 */
export class T3McpProxy {
  static fromAcpParams(params = {}, env = process.env) {
    let [endpoint, authorization] = extractFromServers(params?.mcpServers);
    if (!endpoint && typeof env?.T3_ACP_MCP_ENDPOINT === 'string') {
      endpoint = env.T3_ACP_MCP_ENDPOINT.trim() || null;
    }
    if (!authorization && typeof env?.T3_ACP_MCP_AUTHORIZATION === 'string') {
      authorization = env.T3_ACP_MCP_AUTHORIZATION.trim() || null;
    }
    if (!endpoint || !authorization) return null;
    return new T3McpProxy({ endpoint, authorization });
  }

  constructor({ endpoint, authorization, timeoutMs = MCP_TIMEOUT_MS }) {
    const parsed = URL.parse(String(endpoint));
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new T3McpProxyError('Invalid T3 MCP endpoint URL');
    }
    this.url = parsed;
    this.endpoint = parsed.toString();
    this.authorization = String(authorization);
    this.timeoutMs = timeoutMs;
    this.nextId = 0;
    this.initialized = false;
    this.mcpSessionId = null;
    this.queue = Promise.resolve();
  }

  sanitizeArguments(tool, rawArgs = {}) {
    const toolName = String(tool ?? '').trim();
    if (!ALLOWED_T3_TOOLS.has(toolName)) {
      throw new T3McpProxyError(`T3 tool '${toolName}' is not allowed`);
    }
    const args = rawArgs === null || rawArgs === undefined ? {} : rawArgs;
    if (typeof args !== 'object' || Array.isArray(args)) {
      throw new T3McpProxyError('T3 tool arguments must be an object');
    }

    const cleaned = {};
    for (const [key, value] of Object.entries(args)) {
      if (!STRIPPED_ARG_KEYS.has(key)) {
        cleaned[key] = value;
      }
    }

    if (toolName === 't3_queue') {
      const action = String(cleaned.action ?? '');
      if (!ALLOWED_QUEUE_ACTIONS.has(action)) {
        throw new T3McpProxyError(`t3_queue action '${action}' is not allowed (only list/read)`);
      }
    }

    if (HTML_T3_TOOLS.has(toolName)) {
      if (toolName === 'html_render' && typeof cleaned.height === 'string' && /^\s*\d+\s*$/.test(cleaned.height)) {
        cleaned.height = Number.parseInt(cleaned.height.trim(), 10);
      }
      if (toolName === 'html_preview' && typeof cleaned.width === 'string' && /^\s*\d+\s*$/.test(cleaned.width)) {
        cleaned.width = Number.parseInt(cleaned.width.trim(), 10);
      }
      validateInlineHtml(cleaned);
    }

    return cleaned;
  }

  sanitizeToolDefinition(rawTool) {
    if (!rawTool || typeof rawTool !== 'object') return null;
    const name = String(rawTool.name ?? '').trim();
    if (!ALLOWED_T3_TOOLS.has(name)) return null;

    const schema = rawTool.inputSchema && typeof rawTool.inputSchema === 'object'
      ? structuredClone(rawTool.inputSchema)
      : { type: 'object', properties: {} };

    if (schema.properties && typeof schema.properties === 'object') {
      for (const stripped of STRIPPED_ARG_KEYS) {
        delete schema.properties[stripped];
      }
      if (HTML_T3_TOOLS.has(name)) {
        for (const pathKey of ['path', 'file', 'filePath', 'file_path']) {
          delete schema.properties[pathKey];
        }
      }
      if (name === 't3_queue' && schema.properties.action && Array.isArray(schema.properties.action.enum)) {
        schema.properties.action.enum = schema.properties.action.enum.filter(v => ALLOWED_QUEUE_ACTIONS.has(String(v)));
      }
    }
    if (Array.isArray(schema.required)) {
      schema.required = schema.required.filter(k => !STRIPPED_ARG_KEYS.has(k));
    }

    return {
      ...rawTool,
      name,
      inputSchema: schema,
    };
  }

  listTools() {
    const run = async () => {
      await this.#ensureInitialized();
      const res = await this.#rpcCall('tools/list', {});
      const rawTools = Array.isArray(res?.tools) ? res.tools : [];
      return rawTools.map(t => this.sanitizeToolDefinition(t)).filter(Boolean);
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  call(tool, rawArgs = {}) {
    const sanitized = this.sanitizeArguments(tool, rawArgs);
    const run = async () => {
      await this.#ensureInitialized();
      return this.#rpcCall('tools/call', { name: String(tool), arguments: sanitized });
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async #ensureInitialized() {
    if (this.initialized) return;
    await this.#rpcCall('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'agent-plane-t3', version: '0.2.0' },
    });
    await this.#postMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, { expectResponse: false });
    this.initialized = true;
  }

  async #rpcCall(method, params) {
    this.nextId += 1;
    const payload = { jsonrpc: '2.0', id: this.nextId, method, params };
    const body = await this.#postMcp(payload, { expectResponse: true });
    if (body?.error) {
      throw new T3McpProxyError(String(body.error.message ?? 'T3 MCP error'));
    }
    return body?.result ?? {};
  }

  #postMcp(payload, { expectResponse }) {
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: this.authorization,
      'Content-Length': String(bodyBuf.length),
    };
    if (this.mcpSessionId) {
      headers['Mcp-Session-Id'] = this.mcpSessionId;
    }

    const mod = this.url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request(
        {
          hostname: this.url.hostname,
          port: this.url.port ? Number(this.url.port) : (this.url.protocol === 'https:' ? 443 : 80),
          path: `${this.url.pathname}${this.url.search}`,
          method: 'POST',
          headers,
        },
        res => {
          const sid = res.headers['mcp-session-id'];
          if (typeof sid === 'string' && sid.trim()) {
            this.mcpSessionId = sid.trim();
          }

          const chunks = [];
          let total = 0;
          res.on('data', chunk => {
            total += chunk.length;
            if (total > MAX_MCP_RESPONSE_BYTES) {
              req.destroy(new T3McpProxyError('T3 MCP response exceeded size limit'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            clearTimeout(timer);
            const text = Buffer.concat(chunks, total).toString('utf8');
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(new T3McpProxyError(`T3 MCP HTTP ${status}: ${text.slice(0, 200)}`));
              return;
            }
            if (!expectResponse || !text.trim()) {
              resolve({});
              return;
            }
            const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
            try {
              if (contentType.includes('text/event-stream')) {
                const dataLines = text
                  .split(/\r?\n/)
                  .filter(line => line.startsWith('data:'))
                  .map(line => line.slice(5).trim())
                  .filter(line => line.startsWith('{'));
                if (dataLines.length === 0) {
                  reject(new T3McpProxyError('Empty T3 MCP SSE response'));
                  return;
                }
                resolve(JSON.parse(dataLines.at(-1)));
              } else {
                resolve(JSON.parse(text));
              }
            } catch (err) {
              reject(new T3McpProxyError(`Invalid T3 MCP JSON response: ${err.message}`));
            }
          });
          res.on('error', err => {
            clearTimeout(timer);
            reject(new T3McpProxyError(`T3 MCP stream error: ${err.message}`));
          });
        },
      );

      const timer = setTimeout(() => {
        req.destroy(new T3McpProxyError('T3 MCP request timed out'));
      }, this.timeoutMs);

      req.on('error', err => {
        clearTimeout(timer);
        reject(err instanceof T3McpProxyError ? err : new T3McpProxyError(`T3 MCP request failed: ${err.message}`));
      });

      req.write(bodyBuf);
      req.end();
    });
  }
}
