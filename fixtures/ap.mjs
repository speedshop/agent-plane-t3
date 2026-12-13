#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const sessionId = '0123456789abcdef0123456789abcdef';
const [flag, home, ...args] = process.argv.slice(2);
if (flag !== '--home') process.exit(1);
const log = line => appendFileSync(home + '/calls', line + '\n');
const emit = event => console.log(JSON.stringify(event));
log(args.join(' '));
if (args[0] === 'new') {
  emit({ session_id: sessionId, model_id: 'example', harness: 'pi', interface: 'rpc' });
} else if (['workspace list', 'preview start', 'preview revoke'].includes(args.slice(0, 2).join(' '))) {
  const fixtures = JSON.parse(readFileSync(home + '/preview-fixture.json', 'utf8'));
  const { stdout = '', stderr = '', status = 0, wait = false } = fixtures[args.slice(0, 2).join(' ')];
  if (wait) {
    writeFileSync(home + '/waiting-pid', String(process.pid));
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 60_000);
  }
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = status;
} else if (args[0] === 'resume') {
  const text = value => emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: value } });
  const settled = aborted => emit({ type: 'agent_settled', aborted });
  text('old response');
  settled(false);
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, type, message } = JSON.parse(line);
    log(type);
    const reply = data => emit({ type: 'response', command: type, id, success: true, data });
    if (type === 'get_state') {
      reply({ sessionId, model: { id: 'example' }, isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
    } else if (type === 'prompt') {
      if (message === 'drop') process.exit(1);
      reply({ disposition: 'started' });
      emit({ type: 'tool_execution_start', toolName: 'read', toolCallId: 'a', args: { path: 'README' } });
      if (message === 'lost-tool') process.exit(1);
      if (message === 'wait') continue;
      emit({ type: 'tool_execution_end', toolCallId: 'a', isError: false, result: { content: [{ type: 'text', text: 'result' }] } });
      const response = message === 'show a preview example' ? '/preview 3000' : message;
      text(response);
      emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: response }] } });
      settled(false);
    } else if (type === 'abort') {
      settled(false);
    }
  }
} else if (args[0] !== 'discard') {
  process.exit(1);
}
