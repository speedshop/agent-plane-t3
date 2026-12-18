import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, test } from 'node:test';
import { deriveThreadTitle, presentBackendError } from '../lib/errors.mjs';
import { ALLOWED_T3_TOOLS, T3McpProxy, T3McpProxyError } from '../lib/t3_mcp_proxy.mjs';

const PNG_DATA_URI = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('T3McpProxy', () => {
  test('extracts config from HTTP mcpServers, stdio-bridge mcpServers, and env fallback', () => {
    const httpProxy = T3McpProxy.fromAcpParams({
      mcpServers: [{
        name: 't3-code',
        type: 'http',
        url: 'http://127.0.0.1:4100/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer tok-http' }],
      }],
    }, {});
    assert.ok(httpProxy);
    assert.equal(httpProxy.endpoint, 'http://127.0.0.1:4100/mcp');

    const stdioProxy = T3McpProxy.fromAcpParams({
      mcpServers: [{
        name: 't3_code',
        type: 'stdio',
        env: [
          { name: 'T3_ACP_MCP_ENDPOINT', value: 'http://127.0.0.1:4101/mcp' },
          { name: 'T3_ACP_MCP_AUTHORIZATION', value: 'Bearer tok-stdio' },
        ],
      }],
    }, {});
    assert.ok(stdioProxy);
    assert.equal(stdioProxy.endpoint, 'http://127.0.0.1:4101/mcp');

    const envProxy = T3McpProxy.fromAcpParams({}, {
      T3_ACP_MCP_ENDPOINT: 'http://127.0.0.1:4102/mcp',
      T3_ACP_MCP_AUTHORIZATION: 'Bearer tok-env',
    });
    assert.ok(envProxy);
    assert.equal(envProxy.endpoint, 'http://127.0.0.1:4102/mcp');

    assert.equal(T3McpProxy.fromAcpParams({}, {}), null);
  });

  test('enforces strict tool allowlist, strips cross-thread keys, and restricts t3_queue to list/read', () => {
    const proxy = new T3McpProxy({ endpoint: 'http://127.0.0.1:1/mcp', authorization: 'Bearer tok' });

    for (const tool of [
      'link_pull_request',
      'unlink_pull_request',
      'list_thread_pull_requests',
      'send_to_user',
      't3_thread_organize',
      't3_thread_update',
      't3_queue',
      'html_preview',
      'html_render',
    ]) {
      assert.ok(ALLOWED_T3_TOOLS.has(tool), `expected ${tool} in allowlist`);
    }

    const cleaned = proxy.sanitizeArguments('send_to_user', {
      message: 'hello',
      threadId: 'evil-thread',
      thread_id: 'evil-thread-2',
      environmentId: 'evil-env',
      environment_id: 'evil-env-2',
    });
    assert.deepEqual(cleaned, { message: 'hello' });

    assert.deepEqual(proxy.sanitizeArguments('t3_queue', { action: 'list' }), { action: 'list' });
    assert.deepEqual(proxy.sanitizeArguments('t3_queue', { action: 'read' }), { action: 'read' });
    assert.throws(() => proxy.sanitizeArguments('t3_queue', { action: 'enqueue' }), T3McpProxyError);
    assert.throws(() => proxy.sanitizeArguments('t3_queue', { action: 'clear' }), T3McpProxyError);
    assert.throws(() => proxy.sanitizeArguments('t3_thread_create', {}), T3McpProxyError);

    assert.deepEqual(
      proxy.sanitizeArguments('html_render', { html: `<img src="${PNG_DATA_URI}">`, title: 'ok' }),
      { html: `<img src="${PNG_DATA_URI}">`, title: 'ok' },
    );
    assert.throws(() => proxy.sanitizeArguments('html_preview', { html: '<img src="https://evil.test/x.png">' }));
    assert.throws(() => proxy.sanitizeArguments('html_render', { path: '/etc/passwd' }));
  });

  test('listTools filters disallowed tools and strips cross-thread/path keys from schemas', async () => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
          return;
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'tools/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'delegate_task',
                  description: 'Disallowed orchestration tool',
                  inputSchema: { type: 'object', properties: {} },
                },
                {
                  name: 't3_queue',
                  description: 'Queue tool',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      threadId: { type: 'string' },
                      action: { type: 'string', enum: ['list', 'read', 'enqueue', 'clear'] },
                    },
                    required: ['threadId', 'action'],
                  },
                },
                {
                  name: 'html_render',
                  description: 'Render HTML',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      html: { type: 'string' },
                      path: { type: 'string' },
                      environmentId: { type: 'string' },
                    },
                    required: ['html'],
                  },
                },
              ],
            },
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const proxy = new T3McpProxy({ endpoint: `http://127.0.0.1:${port}/mcp`, authorization: 'Bearer tok' });
      const tools = await proxy.listTools();
      assert.deepEqual(tools.map(t => t.name), ['t3_queue', 'html_render']);
      const queue = tools.find(t => t.name === 't3_queue');
      assert.equal(queue.inputSchema.properties.threadId, undefined);
      assert.deepEqual(queue.inputSchema.properties.action.enum, ['list', 'read']);
      assert.deepEqual(queue.inputSchema.required, ['action']);
      const render = tools.find(t => t.name === 'html_render');
      assert.equal(render.inputSchema.properties.path, undefined);
      assert.equal(render.inputSchema.properties.environmentId, undefined);
    } finally {
      server.close();
    }
  });

  test('parses SSE MCP responses and forwards Mcp-Session-Id', async () => {
    const seenSessionIds = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        seenSessionIds.push(req.headers['mcp-session-id'] ?? null);
        if (body.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-sse-1' });
          res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } })}\n\n`);
          return;
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } })}\n\n`);
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address();
      const proxy = new T3McpProxy({ endpoint: `http://127.0.0.1:${port}/mcp`, authorization: 'Bearer tok' });
      const res = await proxy.call('list_thread_pull_requests', {});
      assert.deepEqual(res, { ok: true });
      assert.deepEqual(seenSessionIds, [null, 'sess-sse-1', 'sess-sse-1']);
    } finally {
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
    }
  });
});

describe('presentBackendError and deriveThreadTitle', () => {
  test('maps raw backend error codes and strips internal UUIDs / Ruby exception names', () => {
    assert.match(
      presentBackendError('repository_not_allowed', { repository: 'org/secret' }),
      /Repository 'org\/secret' is not authorized/i,
    );
    assert.equal(presentBackendError('BrokerClient::Unconfirmed').includes('BrokerClient'), false);
    assert.match(presentBackendError('BrokerClient::Unconfirmed'), /broker/i);
    assert.equal(
      presentBackendError('Failed to open provider-session:provider-instance:ap_claude:thread:1234:5678').includes('provider-session:'),
      false,
    );
  });

  test('derives concise thread titles without boilerplate', () => {
    const wrapped = '## T3 Code interaction mode: Default\n\nTreat this mode as active until T3 Code supplies a different interaction-mode instruction.\n\nPlease fix the race condition in session resume.';
    assert.equal(deriveThreadTitle(wrapped), 'Fix the race condition in session resume');
    assert.equal(deriveThreadTitle('[Attached image]'), null);
  });

  test('SWARM2-003: deriveThreadTitle strips /btw Context handoff and side-chat wrapper to use the user message', () => {
    const btwPrompt = [
      '## T3 Code interaction mode: Default',
      '',
      'Prefer making reasonable assumptions and carrying out the user\'s request. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.',
      '',
      'Context handoff (full_thread_summary):',
      'Provider context handoff. Thread: 18b1d0e5-c183-4556-ac50-cd31015e22bd. Covered app runs: 1-4.',
      '',
      '[Historical user; user_message; thread=18b1d0e5-c183-4556-ac50-cd31015e22bd]',
      'Earlier prompt that should not become the side-chat title',
      '',
      'You are in a side chat beside the main thread. The main thread may still be running in the same worktree.',
      '',
      'Use t3_thread_read on thread 18b1d0e5-c183-4556-ac50-cd31015e22bd to see the main thread\'s live state.',
      '',
      'User message:',
      '[QA] Reply with BTW_OK_AG',
    ].join('\n');
    assert.equal(deriveThreadTitle(btwPrompt), '[QA] Reply with BTW_OK_AG');

    assert.equal(
      deriveThreadTitle('Context handoff (full_thread_summary):\nProvider context handoff. Thread: abc'),
      null,
    );

    const crossHarnessHandoff = [
      '## T3 Code interaction mode: Default',
      '',
      'Treat this mode as active until T3 Code supplies a different interaction-mode instruction.',
      '',
      'Context handoff (full_thread_summary):',
      'Provider context handoff. Thread: ba71b321-3d1d-480d-9db4-990a381d13cc. Covered app runs: 1-1.',
      '',
      'User message:',
      '[QA] Read qa_pi.txt and reply ONLY with its content plus _SWITCHED.',
    ].join('\n');
    assert.equal(deriveThreadTitle(crossHarnessHandoff), null);
  });

  test('SWARM4-011: deriveThreadTitle strips [File: ...; ref=...] chips and attached file blocks', () => {
    const attachedPrompt = [
      '## T3 Code interaction mode: Default',
      '',
      'Prefer making reasonable assumptions and carrying out the user\'s request. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.',
      '',
      '[File: qa_unsupported.exe; ref=file_87c7a995] [File: qa_sample.py; ref=file_306332e3] [File: qa_sample.pdf; ref=file_50d75831] [QA] Read the two attached files (qa_sample.py and qa_sample.pdf). Report the exact integer.',
      '',
      '<t3_context version="1">',
      '<context kind="file" id="file_306332e3">',
      'name: qa_sample.py',
      '</context>',
      '</t3_context>',
      '',
      '<attached_file name="qa_sample.py" encoding="utf-8">',
      '<content>def magic_number(): return 424242</content>',
      '</attached_file>',
    ].join('\n');
    const title = deriveThreadTitle(attachedPrompt);
    assert.ok(title && !title.includes('[File:'), `expected clean title without [File: prefix, got ${JSON.stringify(title)}`);
    assert.match(title, /^\[QA\] Read the two attached files/);
  });

  test('P3-BUG-008: T3McpProxy coerces stringified integer height on html_render and width on html_preview', () => {
    const proxy = new T3McpProxy({ endpoint: 'http://127.0.0.1:9999/mcp', token: 'tok' });
    const renderArgs = proxy.sanitizeArguments('html_render', {
      title: 'Chart',
      html: '<h1>Hi</h1>',
      height: '150',
    });
    assert.equal(renderArgs.height, 150);
    assert.equal(typeof renderArgs.height, 'number');

    const previewArgs = proxy.sanitizeArguments('html_preview', {
      html: '<h1>Hi</h1>',
      width: '640',
    });
    assert.equal(previewArgs.width, 640);
    assert.equal(typeof previewArgs.width, 'number');
  });
});
