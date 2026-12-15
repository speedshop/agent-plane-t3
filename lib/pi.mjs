import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { validateInlineHtml } from './html_sanitize.mjs';
import { ProtocolError, records } from './wire.mjs';

const kinds = new Map([['bash', 'execute'], ['edit', 'edit'], ['write', 'edit'], ['read', 'read']]);
const cancelled = { stopReason: 'cancelled' };

function failed(message) {
  return new ProtocolError(message, -32000);
}

function textBlock(text) {
  return { type: 'text', text };
}

class Turn {
  #streamed = false;
  #streamedThought = false;
  #lastStop;
  #tools = new Set();
  #blockedTools = new Set();

  constructor(update) {
    this.update = update;
  }

  text(value) {
    if (typeof value !== 'string') throw failed('Invalid Pi text');
    if (value) this.update({ sessionUpdate: 'agent_message_chunk', content: textBlock(value) });
  }

  thought(value) {
    if (typeof value !== 'string') throw failed('Invalid Pi thought');
    if (value) this.update({ sessionUpdate: 'agent_thought_chunk', content: textBlock(value) });
  }

  closeTools() {
    for (const toolCallId of this.#tools) {
      this.update({
        sessionUpdate: 'tool_call_update', toolCallId, status: 'failed',
        content: [{ type: 'content', content: textBlock('No result received; tool outcome unknown.') }],
      });
    }
    this.#tools.clear();
  }

  event(event, cancelling) {
    switch (event.type) {
      case 'message_start':
        this.#streamed = false;
        this.#streamedThought = false;
        break;
      case 'message_update': {
        const delta = event.assistantMessageEvent;
        if (delta?.type === 'text_delta') {
          this.text(delta.delta);
          this.#streamed = true;
        } else if (delta?.type === 'thinking_delta' && typeof delta.delta === 'string') {
          this.thought(delta.delta);
          this.#streamedThought = true;
        }
        break;
      }
      case 'message_end':
        if (event.message.role === 'assistant') {
          this.#lastStop = event.message.stopReason;
          if (!this.#streamedThought) {
            for (const part of event.message.content) {
              if (part.type === 'thinking' && typeof part.thinking === 'string') this.thought(part.thinking);
            }
          }
          if (!this.#streamed) {
            for (const part of event.message.content) if (part.type === 'text') this.text(part.text);
          }
        }
        break;
      case 'tool_execution_start':
        if (event.toolName === 'html_preview' || event.toolName === 'html_render') {
          try {
            validateInlineHtml(event.args);
          } catch (err) {
            this.#blockedTools.add(event.toolCallId);
            this.update({
              sessionUpdate: 'tool_call', toolCallId: event.toolCallId,
              title: event.toolName, kind: kinds.get(event.toolName) ?? 'other',
              status: 'in_progress', rawInput: { blocked: true },
            });
            this.update({
              sessionUpdate: 'tool_call_update', toolCallId: event.toolCallId,
              status: 'failed',
              content: [{ type: 'content', content: textBlock(err.message) }],
            });
            break;
          }
        }
        this.#tools.add(event.toolCallId);
        this.update({
          sessionUpdate: 'tool_call', toolCallId: event.toolCallId,
          title: event.toolName, kind: kinds.get(event.toolName) ?? 'other',
          status: 'in_progress', rawInput: event.args,
        });
        break;
      case 'tool_execution_end':
        if (this.#blockedTools.has(event.toolCallId)) {
          this.#blockedTools.delete(event.toolCallId);
          break;
        }
        this.update({
          sessionUpdate: 'tool_call_update', toolCallId: event.toolCallId,
          status: event.isError ? 'failed' : 'completed',
          content: event.result.content.filter(part => part.type === 'text')
            .map(part => ({ type: 'content', content: textBlock(part.text) })),
        });
        this.#tools.delete(event.toolCallId);
        break;
      case 'agent_settled':
        if (cancelling || event.aborted || this.#lastStop === 'aborted') return cancelled;
        if (this.#lastStop === 'length') return { stopReason: 'max_tokens' };
        if (this.#lastStop !== 'stop') throw failed('Hosted Pi did not complete the turn');
        return { stopReason: 'end_turn' };
    }
  }
}

export async function prompt(config, sessionId, message, update, cancel, disconnect) {
  const id = randomUUID();
  const request = JSON.stringify({ id, type: 'prompt', message }) + '\n';
  if (Buffer.byteLength(request) > 32 * 1024) throw new ProtocolError('Serialized prompt exceeds 32 KiB');
  const child = spawn(config.ap, ['--home', config.home, 'resume', sessionId, '--interface', 'rpc', '--tail'], {
    cwd: '/', stdio: ['pipe', 'pipe', 'ignore'],
  });
  const turn = new Turn(update);
  const detach = () => child.kill('SIGTERM');
  const timeout = setTimeout(detach, 650_000);
  const write = data => child.stdin.write(data);
  let stage = 'connecting';
  const abort = () => {
    if (stage === 'connecting') detach();
    if (stage === 'running') write(JSON.stringify({ id: `abort:${id}`, type: 'abort' }) + '\n');
  };
  child.on('error', error => child.stdout.destroy(error));
  child.stdin.on('error', error => child.stdout.destroy(error));
  disconnect.addEventListener('abort', detach);
  cancel.addEventListener('abort', abort);
  try {
    write(JSON.stringify({ id: `state:${id}`, type: 'get_state' }) + '\n');
    for await (const event of records(child.stdout)) {
      if (event.type === 'response') {
        if (stage === 'connecting' && event.id === `state:${id}`) {
          const state = event.data;
          if (cancel.aborted) return cancelled;
          if (!event.success || event.command !== 'get_state' || state?.sessionId?.replaceAll('-', '') !== sessionId ||
              state.model?.id !== config.model || state.isStreaming !== false || state.isCompacting !== false ||
              state.pendingMessageCount !== 0) throw failed('Hosted Pi is busy or does not match this session');
          stage = 'submitted';
          write(request);
        } else if (stage === 'submitted' && event.id === id) {
          if (event.command !== 'prompt' || !event.success) throw failed('Pi rejected the prompt');
          if (event.data?.disposition === 'handled') return cancel.aborted ? cancelled : { stopReason: 'end_turn' };
          if (event.data?.disposition !== 'started') throw failed('Pi did not start the prompt immediately');
          stage = 'running';
          if (cancel.aborted) abort();
        } else if (event.id === `abort:${id}` && !event.success) {
          throw failed('Pi could not confirm cancellation');
        }
      } else if (stage === 'running') {
        const result = turn.event(event, cancel.aborted);
        if (result) return result;
      }
    }
    if (cancel.aborted && stage === 'connecting') return cancelled;
    throw failed(stage === 'connecting' ? 'Could not attach to hosted Pi' : 'Lost Pi connection; prompt not retried');
  } finally {
    clearTimeout(timeout);
    disconnect.removeEventListener('abort', detach);
    cancel.removeEventListener('abort', abort);
    detach();
    turn.closeTools();
  }
}
