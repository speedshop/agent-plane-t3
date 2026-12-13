#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const sessionId = '0123456789abcdef0123456789abcdef';
const [flag, home, ...args] = process.argv.slice(2);
if (flag !== '--home') process.exit(1);
const log = line => appendFileSync(home + '/calls', line + '\n');
const emit = event => console.log(JSON.stringify(event));
log(args.join(' '));
if (args[0] === 'new') {
  emit({ session_id: sessionId, model_id: 'example', harness: 'pi', interface: 'rpc' });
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
      text(message);
      emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: message }] } });
      settled(false);
    } else if (type === 'abort') {
      settled(false);
    }
  }
} else if (args[0] !== 'discard') {
  process.exit(1);
}
