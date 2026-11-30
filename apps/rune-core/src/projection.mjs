// projection: state is a fold over the log, never a mutable record of its own
export const TURN_STATES = ['requested', 'thinking', 'tool', 'done', 'failed'];

/**
 * Fold events into turn views.
 * @param {Array} events
 * @returns {{turns: Map<string, any>, order: string[]}}
 */
export function project(events) {
  const turns = new Map();
  const order = [];
  const touch = (id, prompt) => {
    if (!turns.has(id)) {
      turns.set(id, { id, prompt: prompt ?? '', state: 'requested', messages: [], toolCalls: [], answer: null, error: null, attempts: 0,
        stream: blankStream(), streaming: false, chunks: 0, previousStream: '', failedBy: null });
      order.push(id);
    }
    return turns.get(id);
  };

  for (const e of events) {
    const t = touch(e.turnId, e.data?.prompt);
    switch (e.type) {
      case 'turn.requested':
        t.prompt = e.data.prompt;
        t.state = 'requested';
        break;
      case 'model.requested':
        t.state = 'thinking';
        t.attempts += 1;
        if (t.stream.assembled) t.previousStream = t.stream.assembled;   // the interrupted attempt is kept
        t.stream = blankStream();
        t.streaming = false;
        t.chunks = 0;
        break;
      case 'model.delta':
        // partials are for the reader: they never become transcript messages and are never
        // parsed as a decision, so a crash mid-stream simply costs one more model call
        t.stream.assembled += String(e.data.chunk ?? '');
        t.streaming = true;
        t.chunks += 1;
        break;
      case 'model.responded': {
        const r = e.data.response || {};
        t.streaming = false;
        // the adapter's own report wins on mode / frameCount / gapCount, because only it sees
        // the provider's frames; the assembled text still comes from the delta events
        if (e.data.stream) t.stream = { ...t.stream, ...e.data.stream, assembled: t.stream.assembled };
        t.messages.push({ role: 'assistant', content: r.text ?? '', at: e.ts });
        t.state = 'thinking';
        break;
      }
      case 'model.failed':
        t.streaming = false;
        t.state = 'failed';
        t.error = e.data.error;
        t.failedBy = 'model';        // a model error is retryable; the turn itself is not doomed
        break;
      case 'turn.retried':
        // a retry is an event, not a mutation: the log stays the only source of truth
        t.state = 'requested';
        t.error = null;
        t.failedBy = null;
        break;
      case 'tool.requested':
        t.state = 'tool';
        t.toolCalls.push({ callId: e.data.callId, tool: e.data.tool, args: e.data.args, state: 'requested' });
        break;
      case 'tools.requested':
        t.state = 'tool';
        for (const c of e.data.calls || []) {
          t.toolCalls.push({ callId: c.callId, tool: c.tool, args: c.args, state: 'requested' });
        }
        break;
      case 'tool.completed':
      case 'tool.failed':
      case 'tool.denied': {
        const call = t.toolCalls.find((c) => c.callId === e.data.callId);
        if (call) {
          call.state = e.type.split('.')[1];
          call.output = e.data.output ?? null;
          call.error = e.data.error ?? null;
        }
        t.messages.push({
          role: 'tool',
          name: e.data.tool,
          content: e.type === 'tool.completed' ? serialiseOutput(e.data.output) : `ERROR: ${e.data.error ?? e.type}`,
          at: e.ts,
        });
        t.state = 'thinking';
        break;
      }
      case 'turn.completed':
        t.state = 'done';
        t.answer = e.data.answer ?? '';
        break;
      case 'turn.failed':
        t.state = 'failed';
        t.error = e.data.error;
        t.failedBy = 'engine';
        break;
      default:
        break;
    }
  }
  return { turns, order };
}

/** The partial-stream record carried on every turn. Advisory by construction. */
export function blankStream() {
  return { assembled: '', authoritative: false, mode: 'unknown', frameCount: 0, gapCount: 0 };
}

/** Tool output reaches the model as text, never as "[object Object]". */
export function serialiseOutput(output) {
  if (output == null) return '';
  if (typeof output === 'string') return output;
  if (typeof output === 'object' && typeof output.text === 'string') return output.text;
  try { return JSON.stringify(output); } catch { return String(output); }
}

/** A turn is resumable when it stopped between an action and its result. */
export function unfinished(events) {
  const { turns, order } = project(events);
  return order.map((id) => turns.get(id)).filter((t) => t.state !== 'done' && t.state !== 'failed');
}
