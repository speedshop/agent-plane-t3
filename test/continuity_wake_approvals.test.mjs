import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promptDispatcher } from '../lib/dispatcher.mjs';

function makeOperatorKey() {
  const { privateKey } = generateKeyPairSync('ed25519');
  return privateKey;
}

test('promptDispatcher switches live tui session to rpc, emits wake status transitions, and surfaces approval_url', async () => {
  const sessionId = 'a'.repeat(32);
  const harnessId = 'b'.repeat(32);
  const nextHarnessId = 'c'.repeat(32);
  const invocationId = 'd'.repeat(32);
  const approvalUrl = 'https://broker.tail6cc978.ts.net/approvals/req_12345';

  let suspendedCalled = false;
  let receivedResumeLaunch = false;
  let sessionState = 'running';
  let sessionInterface = 'tui';

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};

      if (req.method === 'GET' && req.url === `/v1/sessions/${sessionId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          session_id: sessionId,
          harness_id: harnessId,
          harness: 'pi',
          interface: sessionInterface,
          model_id: 'openai/gpt-5',
          project: 'agent-plane',
          repository: 'speedshop/agent-plane',
          compartment: 'prod',
          policy_revision: 'rev-1',
          status: sessionState,
        }));
        return;
      }

      if (req.method === 'POST' && req.url === `/v1/sessions/${sessionId}/suspend`) {
        suspendedCalled = true;
        sessionState = 'suspended';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ session_id: sessionId, harness_id: harnessId, status: 'suspended' }));
        return;
      }

      if (req.method === 'POST' && req.url === `/v1/sessions/${sessionId}/invocations`) {
        receivedResumeLaunch = Boolean(body.resume_launch);
        sessionInterface = 'rpc';
        sessionState = 'running';
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          invocation_id: invocationId,
          harness_id: nextHarnessId,
          status: 'running',
        }));
        return;
      }

      if (req.method === 'GET' && req.url.startsWith(`/v1/sessions/${sessionId}/events`)) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });
        const events = [
          {
            id: 1,
            event: 'state_change',
            data: { invocation_id: invocationId, state: 'waking', phase: 'waking_sandbox', message: 'Waking sandbox…' },
          },
          {
            id: 2,
            event: 'state_change',
            data: {
              invocation_id: invocationId,
              state: 'needs_approval',
              request_id: 'req_12345',
              approval_url: approvalUrl,
              capability: 'mcp',
              tool_name: 'merge_pull_request',
            },
          },
          {
            id: 3,
            event: 'text_delta',
            data: { invocation_id: invocationId, text: 'PR merged!' },
          },
          {
            id: 4,
            event: 'invocation_complete',
            data: { invocation_id: invocationId, status: 'finished' },
          },
        ];
        for (const ev of events) {
          res.write(`id: ${ev.id}\nevent: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
        }
        res.end();
        return;
      }

      if (req.method === 'GET' && req.url === `/v1/sessions/${sessionId}/usage`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 10, output_tokens: 5 }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const updates = [];
  const ac = new AbortController();

  try {
    const config = {
      dispatcherUrl: `http://127.0.0.1:${port}`,
      token: 'test-token',
      brokerId: 'lab-broker',
      operatorKey: makeOperatorKey(),
      project: 'agent-plane',
      repository: 'speedshop/agent-plane',
      compartment: 'prod',
      policyRevision: 'rev-1',
    };
    const result = await promptDispatcher(
      config,
      sessionId,
      {
        message: 'Merge PR #42',
        harness: 'pi',
        model: 'openai/gpt-5',
        cursor: { lastSequence: 0 },
        target: { project: 'agent-plane', repository: 'speedshop/agent-plane', compartment: 'prod', policyRevision: 'rev-1' },
        sessionState: {},
      },
      update => updates.push(update),
      ac.signal,
      ac.signal,
    );

    assert.equal(result.stopReason, 'end_turn');
    assert.equal(suspendedCalled, true, 'must suspend live tui session before rpc invocation');
    assert.equal(receivedResumeLaunch, true, 'must attach signed resume_launch after suspending tui');

    const thoughts = updates
      .filter(u => u.sessionUpdate === 'agent_thought_chunk')
      .map(u => u.content?.text ?? '')
      .join('');
    assert.equal(thoughts, '', 'infrastructure wake phases must not masquerade as model thinking');

    const activityTitles = updates
      .filter(u => u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update')
      .map(u => u.title ?? '')
      .filter(Boolean);
    assert.ok(activityTitles.some(t => /Switching session from terminal to T3/.test(t)), 'must render TUI handoff as visible activity');
    assert.ok(activityTitles.some(t => /Waking sandbox/.test(t)), 'must render sandbox wake as visible activity');

    const sandboxStart = updates.find(u => u.sessionUpdate === 'tool_call' && /Waking sandbox/.test(u.title ?? ''));
    assert.ok(sandboxStart, 'must open sandbox activity row');
    const sandboxEnd = updates.find(
      u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === sandboxStart.toolCallId && u.status === 'completed',
    );
    assert.ok(sandboxEnd, 'must cleanly complete sandbox activity row before turn ends');

    const messages = updates
      .filter(u => u.sessionUpdate === 'agent_message_chunk')
      .map(u => u.content?.text ?? '')
      .join('');
    assert.match(messages, /merge_pull_request/);
    assert.ok(messages.includes(approvalUrl), 'must surface approval URL in T3 message');
    assert.match(messages, /PR merged!/);
  } finally {
    server.close();
  }
});

test('promptDispatcher renders harness boot and on-demand sandbox boot as visible activity rows without fake thinking', async () => {
  const sessionId = '1'.repeat(32);
  const harnessId = '2'.repeat(32);
  const invocationId = '3'.repeat(32);

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === `/v1/sessions/${sessionId}/invocations`) {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ invocation_id: invocationId, harness_id: harnessId, status: 'running' }));
        return;
      }

      if (req.method === 'GET' && req.url.startsWith(`/v1/sessions/${sessionId}/events`)) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const events = [
          {
            id: 1,
            event: 'state_change',
            data: { invocation_id: invocationId, state: 'starting', phase: 'starting_harness', message: 'Starting agy harness…' },
          },
          {
            id: 2,
            event: 'state_change',
            data: { invocation_id: invocationId, state: 'running', phase: 'harness_ready', message: 'Waiting for gemini-4-neon…' },
          },
          {
            id: 3,
            event: 'tool_call',
            data: { invocation_id: invocationId, call_id: 'tc_ruby', tool: 'bash', args: { command: 'ruby -v' } },
          },
          {
            id: 4,
            event: 'state_change',
            data: { invocation_id: invocationId, state: 'waking', phase: 'starting_sandbox', message: 'Booting sandbox…' },
          },
          {
            id: 5,
            event: 'state_change',
            data: { invocation_id: invocationId, state: 'running', phase: 'sandbox_ready', message: 'Sandbox ready', sandbox_id: '4'.repeat(32) },
          },
          {
            id: 6,
            event: 'tool_result',
            data: { invocation_id: invocationId, call_id: 'tc_ruby', tool: 'bash', output: 'ruby 3.1.2p20', is_error: false },
          },
          {
            id: 7,
            event: 'text_delta',
            data: { invocation_id: invocationId, text: 'Ruby 3.1.2p20' },
          },
          {
            id: 8,
            event: 'invocation_complete',
            data: { invocation_id: invocationId, status: 'finished' },
          },
        ];
        for (const ev of events) {
          res.write(`id: ${ev.id}\nevent: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
        }
        res.end();
        return;
      }

      if (req.method === 'GET' && req.url === `/v1/sessions/${sessionId}/usage`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 10, output_tokens: 5 }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const updates = [];
  const ac = new AbortController();

  try {
    const config = {
      dispatcherUrl: `http://127.0.0.1:${port}`,
      token: 'test-token',
    };
    const result = await promptDispatcher(
      config,
      sessionId,
      {
        message: 'What ruby version do you have?',
        harness: 'agy',
        model: 'gemini-4-neon',
        cursor: { lastSequence: 0 },
        sessionState: {},
        createdSession: { session_id: sessionId, harness_id: harnessId, status: 'starting' },
      },
      update => updates.push(update),
      ac.signal,
      ac.signal,
    );

    assert.equal(result.stopReason, 'end_turn');
    assert.equal(
      updates.filter(u => u.sessionUpdate === 'agent_thought_chunk').length,
      0,
      'must not emit fake agent_thought_chunk for boot or sandbox phases',
    );

    const bootCall = updates.find(u => u.sessionUpdate === 'tool_call' && u.toolCallId.startsWith('ap:boot:'));
    assert.ok(bootCall, 'must open a boot activity row');
    assert.match(bootCall.title, /Starting agy harness/);

    const waitingUpdate = updates.find(
      u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === bootCall.toolCallId && /Waiting for gemini-4-neon/.test(u.title ?? ''),
    );
    assert.ok(waitingUpdate, 'must update boot activity row when harness is ready and waiting for model');

    const bootDone = updates.find(
      u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === bootCall.toolCallId && u.status === 'completed',
    );
    assert.ok(bootDone, 'must complete boot activity row once model emits its first event');

    const sandboxCall = updates.find(u => u.sessionUpdate === 'tool_call' && u.toolCallId.startsWith('ap:sandbox:'));
    assert.ok(sandboxCall, 'must open a sandbox activity row on starting_sandbox');
    assert.match(sandboxCall.title, /Booting sandbox/);

    const sandboxDone = updates.find(
      u => u.sessionUpdate === 'tool_call_update' && u.toolCallId === sandboxCall.toolCallId && u.status === 'completed',
    );
    assert.ok(sandboxDone, 'must complete sandbox activity row on sandbox_ready');
    assert.match(sandboxDone.title ?? '', /Sandbox ready/);
  } finally {
    server.close();
  }
});
