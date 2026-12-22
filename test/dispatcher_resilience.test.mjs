import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { promptDispatcher, requestJson } from '../lib/dispatcher.mjs';
import { ProtocolError } from '../lib/wire.mjs';

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
  });
  return { server, url: `http://127.0.0.1:${port}`, port };
}

test('requestJson rides through 502/503/504 before succeeding for GET and POST', { timeout: 10000 }, async t => {
  for (const method of ['GET', 'POST']) {
    let attempts = 0;
    const { url } = await startServer(t, (req, res) => {
      attempts += 1;
      if (attempts === 1) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad gateway' }));
        return;
      }
      if (attempts === 2) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'restarting' }));
        return;
      }
      if (attempts === 3) {
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'gateway timeout' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method, attempts }));
    });

    const res = await requestJson(
      { dispatcherUrl: url, retryWindowMs: 5_000 },
      method,
      '/v1/test',
      method === 'POST' ? { hello: 'world' } : undefined,
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(attempts, 4);
  }
});

test('requestJson rides through ECONNREFUSED when dispatcher restarts on the same port', { timeout: 10000 }, async t => {
  const probe = http.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));

  const url = `http://127.0.0.1:${port}`;
  let restartedServer = null;
  let handled = 0;

  const restartTimer = setTimeout(() => {
    restartedServer = http.createServer((req, res) => {
      handled += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ recovered: true }));
    });
    restartedServer.listen(port, '127.0.0.1');
  }, 300);

  t.after(async () => {
    clearTimeout(restartTimer);
    if (restartedServer) {
      await new Promise(resolve => restartedServer.close(resolve));
    }
  });

  const res = await requestJson(
    { dispatcherUrl: url, retryWindowMs: 5_000 },
    'POST',
    '/v1/sessions',
    { harness: 'pi' },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.recovered, true);
  assert.equal(handled, 1);
});

test('requestJson retries mid-flight socket hang up on GET but not on POST', { timeout: 10000 }, async t => {
  let getAttempts = 0;
  const getServer = await startServer(t, (req, res) => {
    getAttempts += 1;
    if (getAttempts === 1) {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  const getRes = await requestJson({ dispatcherUrl: getServer.url, retryWindowMs: 5_000 }, 'GET', '/v1/models');
  assert.equal(getRes.status, 200);
  assert.equal(getAttempts, 2);

  let postAttempts = 0;
  const postServer = await startServer(t, (req, res) => {
    postAttempts += 1;
    req.socket.destroy();
  });

  await assert.rejects(
    requestJson({ dispatcherUrl: postServer.url, retryWindowMs: 5_000 }, 'POST', '/v1/sessions', { harness: 'pi' }),
  );
  assert.equal(postAttempts, 1);
});

test('requestJson does not retry non-transient 401, 422, or 500 statuses', { timeout: 10000 }, async t => {
  for (const status of [401, 422, 500]) {
    let attempts = 0;
    const { url } = await startServer(t, (req, res) => {
      attempts += 1;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `status-${status}` }));
    });

    const res = await requestJson({ dispatcherUrl: url, retryWindowMs: 5_000 }, 'POST', '/v1/models/validate', {});
    assert.equal(res.status, status);
    assert.equal(attempts, 1, `HTTP ${status} must not be retried`);
  }
});

test('requestJson respects signal abort immediately during retry backoff', { timeout: 10000 }, async t => {
  let attempts = 0;
  const { url } = await startServer(t, (req, res) => {
    attempts += 1;
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unavailable' }));
  });

  const controller = new AbortController();
  const startedAt = Date.now();
  setTimeout(() => controller.abort(new Error('cancelled by caller')), 80);

  await assert.rejects(
    requestJson({ dispatcherUrl: url, retryWindowMs: 30_000 }, 'GET', '/v1/models', undefined, {
      signal: controller.signal,
    }),
    /cancelled by caller/,
  );
  assert.ok(Date.now() - startedAt < 1_000, 'should abort promptly without waiting for retry window');
  assert.equal(attempts, 1);
});

test('promptDispatcher survives a mid-turn dispatcher drop and 503s, resuming from after=2 with zero duplicate or lost events', { timeout: 10000 }, async t => {
  const streamQueries = [];
  const lastEventIds = [];
  let streamAttempt = 0;

  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess1/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_1' }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess1/events') {
      streamAttempt += 1;
      streamQueries.push(parsed.searchParams.get('after'));
      lastEventIds.push(req.headers['last-event-id'] ?? null);

      if (streamAttempt === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ sequence: 1, type: 'text_delta', delta: 'Hello ' })}\n\n`);
        res.write(`data: ${JSON.stringify({ sequence: 2, type: 'text_delta', delta: 'world' })}\n\n`);
        res.end();
        return;
      }

      if (streamAttempt === 2 || streamAttempt === 3) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'dispatcher restarting' }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ sequence: 2, type: 'text_delta', delta: 'world' })}\n\n`);
      res.write(`data: ${JSON.stringify({ sequence: 3, type: 'text_delta', delta: '!' })}\n\n`);
      res.write(`data: ${JSON.stringify({ sequence: 4, type: 'invocation_complete', stop_reason: 'end_turn' })}\n\n`);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const updates = [];
  const cursor = { lastSequence: 0 };
  const cancel = new AbortController();
  const disconnect = new AbortController();

  const result = await promptDispatcher(
    { dispatcherUrl: url, retryWindowMs: 5_000, streamReconnectWindowMs: 10_000 },
    'sess1',
    { message: 'hi', model: 'pi-sonnet', cursor },
    update => updates.push(update),
    cancel.signal,
    disconnect.signal,
  );

  assert.deepEqual(result, { stopReason: 'end_turn' });
  assert.equal(streamAttempt, 4);
  assert.deepEqual(streamQueries, [null, '2', '2', '2']);
  assert.deepEqual(lastEventIds, [null, '2', '2', '2']);
  assert.equal(cursor.lastSequence, 4);
  assert.deepEqual(
    updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text),
    ['Hello ', 'world', '!'],
  );
});

test('promptDispatcher survives an abrupt socket reset mid-stream without failing open tool calls', { timeout: 10000 }, async t => {
  let streamAttempt = 0;

  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess2/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_2' }));
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess2/events') {
      streamAttempt += 1;
      if (streamAttempt === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ sequence: 1, type: 'tool_call', tool_call_id: 'tc_1', tool_name: 'read', input: { path: 'a.txt' } })}\n\n`,
          () => {
            setTimeout(() => req.socket.destroy(), 30);
          },
        );
        return;
      }

      if (streamAttempt === 2) {
        assert.equal(parsed.searchParams.get('after'), '1');
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad gateway' }));
        return;
      }

      assert.equal(parsed.searchParams.get('after'), '1');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ sequence: 2, type: 'tool_result', tool_call_id: 'tc_1', output: 'ok' })}\n\n`);
      res.write(`data: ${JSON.stringify({ sequence: 3, type: 'invocation_complete', stop_reason: 'end_turn' })}\n\n`);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const updates = [];
  const cancel = new AbortController();
  const disconnect = new AbortController();

  const result = await promptDispatcher(
    { dispatcherUrl: url, retryWindowMs: 5_000, streamReconnectWindowMs: 10_000 },
    'sess2',
    { message: 'run tool', model: 'pi-sonnet' },
    update => updates.push(update),
    cancel.signal,
    disconnect.signal,
  );

  assert.deepEqual(result, { stopReason: 'end_turn' });
  assert.equal(streamAttempt, 3);
  const toolUpdates = updates.filter(u => u.sessionUpdate === 'tool_call_update');
  assert.equal(toolUpdates.length, 1);
  assert.equal(toolUpdates[0].status, 'completed');
});

test('promptDispatcher fails cleanly when consecutive disconnect budget is exceeded', { timeout: 10000 }, async t => {
  let streamAttempts = 0;

  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess3/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_3' }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess3/events') {
      streamAttempts += 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'still down' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const cancel = new AbortController();
  const disconnect = new AbortController();

  await assert.rejects(
    promptDispatcher(
      { dispatcherUrl: url, retryWindowMs: 5_000, streamReconnectWindowMs: 600 },
      'sess3',
      { message: 'hi', model: 'pi-sonnet' },
      () => {},
      cancel.signal,
      disconnect.signal,
    ),
    err => err instanceof ProtocolError && /HTTP 503/.test(err.message),
  );
  assert.ok(streamAttempts >= 2, `expected retries before budget exhaustion, got ${streamAttempts}`);
});

test('promptDispatcher exits immediately on cancel during reconnect backoff', { timeout: 10000 }, async t => {
  let streamAttempts = 0;

  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess4/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_4' }));
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess4/invocations/inv_4/cancel') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess4/events') {
      streamAttempts += 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'restarting' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const cancel = new AbortController();
  const disconnect = new AbortController();
  const startedAt = Date.now();
  setTimeout(() => cancel.abort(), 100);

  const result = await promptDispatcher(
    { dispatcherUrl: url, retryWindowMs: 5_000, streamReconnectWindowMs: 30_000 },
    'sess4',
    { message: 'hi', model: 'pi-sonnet' },
    () => {},
    cancel.signal,
    disconnect.signal,
  );

  assert.deepEqual(result, { stopReason: 'cancelled' });
  assert.ok(Date.now() - startedAt < 1_000, 'should exit promptly on cancel during reconnect backoff');
  assert.equal(streamAttempts, 1);
});

test('promptDispatcher resets inactivity watchdog on SSE activity so long active turns do not time out', { timeout: 10000 }, async t => {
  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess5/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_5' }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess5/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      res.write(`data: ${JSON.stringify({ sequence: 1, type: 'text_delta', delta: 'part1 ' })}\n\n`);
      setTimeout(() => {
        if (!res.destroyed) res.write(': keepalive\n\n');
      }, 120);
      setTimeout(() => {
        if (!res.destroyed) res.write(`data: ${JSON.stringify({ sequence: 2, type: 'text_delta', delta: 'part2' })}\n\n`);
      }, 240);
      setTimeout(() => {
        if (!res.destroyed) {
          res.write(`data: ${JSON.stringify({ sequence: 3, type: 'invocation_complete', stop_reason: 'end_turn' })}\n\n`);
          res.end();
        }
      }, 360);
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess5/usage') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const chunks = [];
  const cancel = new AbortController();
  const disconnect = new AbortController();
  const result = await promptDispatcher(
    { dispatcherUrl: url, retryWindowMs: 2_000, streamIdleTimeoutMs: 220 },
    'sess5',
    { message: 'long task', model: 'pi-sonnet' },
    update => {
      if (update.sessionUpdate === 'agent_message_chunk') chunks.push(update.content.text);
    },
    cancel.signal,
    disconnect.signal,
  );

  assert.deepEqual(result, { stopReason: 'end_turn' });
  assert.equal(chunks.join(''), 'part1 part2');
});

test('promptDispatcher cancels backend invocation when inactivity watchdog fires on a silent stream', { timeout: 10000 }, async t => {
  let cancelCount = 0;
  let openRes = null;

  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess6/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_6' }));
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess6/invocations/inv_6/cancel') {
      cancelCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess6/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      openRes = res;
      return;
    }
    res.writeHead(404);
    res.end();
  });

  t.after(() => {
    openRes?.destroy();
  });

  const cancel = new AbortController();
  const disconnect = new AbortController();
  const startedAt = Date.now();

  await assert.rejects(
    promptDispatcher(
      { dispatcherUrl: url, retryWindowMs: 2_000, streamIdleTimeoutMs: 200 },
      'sess6',
      { message: 'silent task', model: 'pi-sonnet' },
      () => {},
      cancel.signal,
      disconnect.signal,
    ),
    err => err instanceof ProtocolError && /timed out/i.test(err.message),
  );

  assert.ok(Date.now() - startedAt < 2_000, 'should abort promptly after streamIdleTimeoutMs');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(cancelCount, 1, 'expected backend invocation to be cancelled instead of orphaned');
});

test('promptDispatcher survives quiet snapshot SSE polls behind nginx when X-Accel-Buffering is stripped (R5-001)', { timeout: 10000 }, async t => {
  const startedAt = Date.now();
  let polls = 0;

  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess7/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_7' }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess7/events') {
      polls += 1;
      const after = Number(parsed.searchParams.get('after') ?? '0');
      let body = '';
      if (after < 1) {
        body = `id: 1\nevent: state_change\ndata: ${JSON.stringify({ sequence: 1, type: 'state_change', state: 'running' })}\n\n`;
      } else if (Date.now() - startedAt >= 650) {
        body = [
          `id: 2\nevent: text_delta\ndata: ${JSON.stringify({ sequence: 2, type: 'text_delta', delta: 'SURVIVED_QUIET_POLL' })}\n\n`,
          `id: 3\nevent: invocation_complete\ndata: ${JSON.stringify({ sequence: 3, type: 'invocation_complete', stop_reason: 'end_turn' })}\n\n`,
        ].join('');
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess7/usage') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const chunks = [];
  const cancel = new AbortController();
  const disconnect = new AbortController();
  const result = await promptDispatcher(
    { dispatcherUrl: url, retryWindowMs: 2_000, streamReconnectWindowMs: 350, streamIdleTimeoutMs: 5_000 },
    'sess7',
    { message: 'long step behind nginx', model: 'gemini-4-neon' },
    update => {
      if (update.sessionUpdate === 'agent_message_chunk') chunks.push(update.content.text);
    },
    cancel.signal,
    disconnect.signal,
  );

  assert.deepEqual(result, { stopReason: 'end_turn' });
  assert.equal(chunks.join(''), 'SURVIVED_QUIET_POLL');
  assert.ok(polls >= 3, `expected multiple snapshot polls across quiet period, got ${polls}`);
});

test('promptDispatcher exits promptly when state_change reports session ended mid-invocation (R8-002 / R9-003)', { timeout: 5000 }, async t => {
  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess8/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_8' }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess8/events') {
      const after = Number(parsed.searchParams.get('after') ?? '0');
      let body = '';
      if (after < 1) {
        body = [
          `id: 1\nevent: state_change\ndata: ${JSON.stringify({ sequence: 1, type: 'state_change', state: 'running' })}\n\n`,
          `id: 2\nevent: state_change\ndata: ${JSON.stringify({ sequence: 2, type: 'state_change', state: 'ended', reason: 'session_ended' })}\n\n`,
        ].join('');
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const cancel = new AbortController();
  const disconnect = new AbortController();
  const watchdog = setTimeout(() => disconnect.abort(), 1200);
  try {
    await assert.rejects(
      promptDispatcher(
        { dispatcherUrl: url, retryWindowMs: 2_000, streamReconnectWindowMs: 2_000, streamIdleTimeoutMs: 5_000 },
        'sess8',
        { message: 'sleep 130', model: 'claude-haiku-5-5' },
        () => {},
        cancel.signal,
        disconnect.signal,
      ),
      /session ended/i,
    );
  } finally {
    clearTimeout(watchdog);
  }
});

test('promptDispatcher keeps inactivity watchdog alive during long-running tool call with empty snapshot polls while backend invocation is running (#52)', { timeout: 10000 }, async t => {
  const startedAt = Date.now();
  let polls = 0;
  let livenessChecks = 0;
  let cancelCount = 0;

  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess9/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_9' }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess9/invocations') {
      livenessChecks += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        session_id: 'sess9',
        invocations: [{ invocation_id: 'inv_9', status: 'running' }],
      }));
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess9/invocations/inv_9/cancel') {
      cancelCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess9/events') {
      polls += 1;
      const after = Number(parsed.searchParams.get('after') ?? '0');
      let body = '';
      if (after < 1) {
        body = `id: 1\nevent: tool_call\ndata: ${JSON.stringify({ sequence: 1, type: 'tool_call', tool_call_id: 'tc_long', tool_name: 'bash', input: { command: 'bundle exec rake test' } })}\n\n`;
      } else if (Date.now() - startedAt >= 550) {
        body = [
          `id: 2\nevent: tool_result\ndata: ${JSON.stringify({ sequence: 2, type: 'tool_result', tool_call_id: 'tc_long', output: 'all tests passed' })}\n\n`,
          `id: 3\nevent: text_delta\ndata: ${JSON.stringify({ sequence: 3, type: 'text_delta', delta: 'Tests finished green.' })}\n\n`,
          `id: 4\nevent: invocation_complete\ndata: ${JSON.stringify({ sequence: 4, type: 'invocation_complete', stop_reason: 'end_turn' })}\n\n`,
        ].join('');
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess9/usage') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const updates = [];
  const cancel = new AbortController();
  const disconnect = new AbortController();

  const result = await promptDispatcher(
    { dispatcherUrl: url, retryWindowMs: 2_000, streamIdleTimeoutMs: 180 },
    'sess9',
    { message: 'run full test suite', model: 'claude-sonnet-4-6' },
    update => updates.push(update),
    cancel.signal,
    disconnect.signal,
  );

  assert.deepEqual(result, { stopReason: 'end_turn' });
  assert.equal(cancelCount, 0, 'must not cancel a live running tool call');
  assert.ok(livenessChecks >= 2, `expected repeated backend liveness checks across idle windows, got ${livenessChecks}`);
  assert.ok(polls >= 4, `expected multiple empty snapshot polls while tool ran, got ${polls}`);
  const toolUpdate = updates.find(u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_long');
  assert.equal(toolUpdate?.status, 'completed');
  const text = updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join('');
  assert.equal(text, 'Tests finished green.');
});

test('promptDispatcher still times out when an open tool call has a dead backend invocation (#52)', { timeout: 10000 }, async t => {
  let livenessChecks = 0;

  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess10/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_10' }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess10/invocations') {
      livenessChecks += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        session_id: 'sess10',
        invocations: [{ invocation_id: 'inv_10', status: 'failed' }],
      }));
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess10/invocations/inv_10/cancel') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess10/events') {
      const after = Number(parsed.searchParams.get('after') ?? '0');
      const body = after < 1
        ? `id: 1\nevent: tool_call\ndata: ${JSON.stringify({ sequence: 1, type: 'tool_call', tool_call_id: 'tc_dead', tool_name: 'bash', input: { command: 'sleep 999' } })}\n\n`
        : '';
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const cancel = new AbortController();
  const disconnect = new AbortController();

  await assert.rejects(
    promptDispatcher(
      { dispatcherUrl: url, retryWindowMs: 2_000, streamIdleTimeoutMs: 180 },
      'sess10',
      { message: 'dead tool', model: 'claude-sonnet-4-6' },
      () => {},
      cancel.signal,
      disconnect.signal,
    ),
    err => err instanceof ProtocolError && /timed out/i.test(err.message),
  );
  assert.ok(livenessChecks >= 1, 'expected liveness check before timing out');
});

test('promptDispatcher keeps inactivity watchdog alive while backend invocation awaits approval (#52)', { timeout: 10000 }, async t => {
  const startedAt = Date.now();
  let cancelCount = 0;

  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess11/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_11' }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess11/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        session_id: 'sess11',
        invocations: [{ invocation_id: 'inv_11', status: 'needs_approval' }],
      }));
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess11/invocations/inv_11/cancel') {
      cancelCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess11/events') {
      const after = Number(parsed.searchParams.get('after') ?? '0');
      let body = '';
      if (after < 1) {
        body = `id: 1\nevent: state_change\ndata: ${JSON.stringify({ sequence: 1, type: 'state_change', state: 'needs_approval', approval_url: 'https://approve.test/req/1' })}\n\n`;
      } else if (Date.now() - startedAt >= 420) {
        body = `id: 2\nevent: invocation_complete\ndata: ${JSON.stringify({ sequence: 2, type: 'invocation_complete', stop_reason: 'end_turn' })}\n\n`;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess11/usage') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const cancel = new AbortController();
  const disconnect = new AbortController();
  const result = await promptDispatcher(
    { dispatcherUrl: url, retryWindowMs: 2_000, streamIdleTimeoutMs: 180 },
    'sess11',
    { message: 'needs passkey', model: 'claude-sonnet-4-6' },
    () => {},
    cancel.signal,
    disconnect.signal,
  );

  assert.deepEqual(result, { stopReason: 'end_turn' });
  assert.equal(cancelCount, 0);
});

test('promptDispatcher still cancels a genuinely silent stream with no open tool call even if backend status is running (#52)', { timeout: 10000 }, async t => {
  let cancelCount = 0;

  const { url } = await startServer(t, (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess12/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ invocation_id: 'inv_12' }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess12/invocations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        session_id: 'sess12',
        invocations: [{ invocation_id: 'inv_12', status: 'running' }],
      }));
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/v1/sessions/sess12/invocations/inv_12/cancel') {
      cancelCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cancelled: true }));
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/v1/sessions/sess12/events') {
      const after = Number(parsed.searchParams.get('after') ?? '0');
      const body = after < 1
        ? `id: 1\nevent: state_change\ndata: ${JSON.stringify({ sequence: 1, type: 'state_change', state: 'running' })}\n\n`
        : '';
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const cancel = new AbortController();
  const disconnect = new AbortController();

  await assert.rejects(
    promptDispatcher(
      { dispatcherUrl: url, retryWindowMs: 2_000, streamIdleTimeoutMs: 180 },
      'sess12',
      { message: 'hung harness', model: 'claude-sonnet-4-6' },
      () => {},
      cancel.signal,
      disconnect.signal,
    ),
    err => err instanceof ProtocolError && /timed out/i.test(err.message),
  );
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(cancelCount, 1);
});
