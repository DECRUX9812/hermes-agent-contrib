// the engine: every step is one durable event, so a crash is a pause, never a loss
//
// A decision may ask for several tools at once. The batch is recorded as one event, the
// calls run concurrently (bounded), and results are appended in *decision order* — never
// completion order — so replaying the log produces the same state every time.
import { randomUUID } from 'node:crypto';
import { EventLog, executedToolCallIds } from './log.mjs';
import { project } from './projection.mjs';
import { CapabilitySet } from './caps.mjs';
import { TOOLS, describeTools } from './tools.mjs';

const RESULT_TYPES = new Set(['tool.completed', 'tool.failed', 'tool.denied']);

export class RuneEngine {
  /**
   * @param {{log: EventLog, model: any, caps?: CapabilitySet, tools?: Record<string, any>,
   *          maxSteps?: number, maxParallel?: number, deltaEveryMs?: number, deltaMinChars?: number,
   *          stream?: boolean}} opts
   */
  constructor({ log, model, caps, tools = TOOLS, maxSteps = 8, maxParallel = 4,
                deltaEveryMs = 200, deltaMinChars = 256, stream = false, maxModelRetries = 2 }) {
    this.log = log;
    this.model = model;
    this.caps = caps || new CapabilitySet([]);
    this.tools = tools;
    this.maxSteps = maxSteps;
    this.maxParallel = Math.max(1, maxParallel);
    // partials are throttled: one event per interval or per deltaMinChars, whichever comes
    // first, then flushed before the reply is recorded. 0 = record every chunk (tests).
    this.deltaEveryMs = deltaEveryMs;
    this.deltaMinChars = Math.max(1, deltaMinChars);
    // partials are only recorded when someone is reading them: --stream, or a subscriber.
    // A turn with no reader logs exactly what it logged before this feature existed.
    this.streamEnabled = !!stream;
    this.maxModelRetries = Math.max(0, maxModelRetries);
    this.listeners = new Set();
  }

  /** Observe events as they are appended (a UI renders partials from here). */
  onEvent(fn) {
    this.listeners.add(fn);
    this.streamEnabled = true;              // a subscriber means the partials are wanted
    return () => this.listeners.delete(fn);
  }

  _append(turnId, type, data) {
    const event = this.log.append(turnId, type, data);
    for (const fn of this.listeners) { try { fn(event); } catch { /* an observer must not break the turn */ } }
    return event;
  }

  state(turnId) { return project(this.log.all()).turns.get(turnId) || null; }

  /** Start a turn and drive it to a terminal state. */
  async run(prompt, { turnId = randomUUID() } = {}) {
    if (!this.log.of(turnId).length) this._append(turnId, 'turn.requested', { prompt });
    return this.drive(turnId);
  }

  /**
   * Continue whatever was interrupted. Also retries a turn that died because the *model*
   * failed — a stream that never resolved is a retryable failure, a doomed turn is not.
   */
  async resume(turnId) {
    const s = this.state(turnId);
    if (!s) throw new Error(`no such turn: ${turnId}`);
    if (s.state === 'done') return s;
    if (s.state === 'failed') {
      const retryable = s.failedBy === 'model' && s.attempts <= this.maxModelRetries;
      if (!retryable) return s;
      this._append(turnId, 'turn.retried', { after: s.attempts, error: s.error });
      return this.drive(turnId);
    }
    return this.drive(turnId);
  }

  async resumeAll() {
    const { turns, order } = project(this.log.all());
    const out = [];
    for (const id of order) {
      const t = turns.get(id);
      if (t.state !== 'done' && t.state !== 'failed') out.push(await this.drive(id));
    }
    return out;
  }

  async drive(turnId) {
    for (let step = 0; step < this.maxSteps; step++) {
      const before = this.state(turnId);
      if (!before || before.state === 'done' || before.state === 'failed') return before;
      const advanced = await this.step(turnId);
      if (!advanced) break;
    }
    const after = this.state(turnId);
    if (after && after.state !== 'done' && after.state !== 'failed') {
      this._append(turnId, 'turn.failed', { error: `step budget exhausted (${this.maxSteps})` });
      return this.state(turnId);
    }
    return after;
  }

  /** One durable step: finish any outstanding calls first, then think. */
  async step(turnId) {
    const t = this.state(turnId);
    if (!t || t.state === 'done' || t.state === 'failed') return false;

    const pending = this.pendingCalls(turnId);
    if (pending.length) { await this._executeBatch(turnId, pending); return true; }

    const events = this.log.of(turnId);
    const last = events[events.length - 1];
    if (last.type === 'model.responded') { await this._apply(turnId, last.data.response); return true; }

    await this._askModel(turnId);
    return true;
  }

  /**
   * Calls that were requested but never got a result — after a crash, or because the batch
   * is larger than one step. Recovered from the log, never from in-memory state.
   */
  pendingCalls(turnId) {
    const events = this.log.of(turnId);
    const answered = new Set(events.filter((e) => RESULT_TYPES.has(e.type)).map((e) => e.data.callId));
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.type === 'tools.requested') {
        return (e.data.calls || []).filter((c) => !answered.has(c.callId));
      }
      if (e.type === 'tool.requested') {
        return answered.has(e.data.callId) ? [] : [{ callId: e.data.callId, tool: e.data.tool, args: e.data.args }];
      }
      if (e.type === 'model.requested' || e.type === 'turn.requested') return [];
    }
    return [];
  }

  async _askModel(turnId) {
    const t = this.state(turnId);
    this._append(turnId, 'model.requested', { messages: t.messages.length });

    // partials: buffered, flushed on a cadence, and always flushed before the reply
    const buffer = { text: '', index: 0, lastFlush: Date.now() };
    const flush = () => {
      if (!buffer.text) return;
      this._append(turnId, 'model.delta', { index: buffer.index++, chunk: buffer.text });
      buffer.text = '';
      buffer.lastFlush = Date.now();
    };
    const onDelta = (chunk) => {
      if (!chunk || !this.streamEnabled) return;
      buffer.text += chunk;
      const elapsed = Date.now() - buffer.lastFlush;
      if (buffer.text.length >= this.deltaMinChars || (this.deltaEveryMs >= 0 && elapsed >= this.deltaEveryMs)) flush();
    };

    try {
      const decision = await this.model.decide({
        prompt: t.prompt,
        messages: t.messages,
        tools: describeTools(),
        onDelta,
      });
      flush();                                    // the tail is in the log before the reply
      // no streaming reader and no adapter report -> the event is exactly the pre-feature one
      const payload = { response: decision };
      if (decision && decision.streamReport) payload.stream = decision.streamReport;
      this._append(turnId, 'model.responded', payload);
    } catch (err) {
      flush();                                   // keep what did arrive, so the UI can show it
      this._append(turnId, 'model.failed', { error: String(err?.message || err) });
    }
  }

  async _apply(turnId, decision) {
    if (!decision) { this._append(turnId, 'turn.failed', { error: 'empty decision' }); return; }

    if (decision.kind === 'answer') {
      this._append(turnId, 'turn.completed', { answer: decision.text });
      return;
    }

    const calls = decision.kind === 'tools' ? (decision.calls || []) : [decision];
    const batch = calls
      .map((c) => ({ callId: c.callId || randomUUID(), tool: c.tool, args: c.args || {} }))
      .filter((c) => c.tool);

    if (!batch.length) {
      this._append(turnId, 'turn.failed', { error: 'decision contained no tool calls' });
      return;
    }

    // one event for the whole batch: what the model asked for is recorded atomically
    this._append(turnId, 'tools.requested', { calls: batch });
    await this._executeBatch(turnId, batch);
  }

  async _executeBatch(turnId, calls) {
    const done = executedToolCallIds(this.log.all());
    const todo = calls.filter((c) => !done.has(c.callId));   // exactly-once across resumes

    const results = new Array(todo.length);
    await this._limited(todo, this.maxParallel, async (call, i) => {
      results[i] = await this._runOne(turnId, call);
    });

    // append in decision order, not completion order: replay must be deterministic
    for (const r of results) if (r) this._append(turnId, r.type, r.data);
  }

  async _runOne(turnId, { callId, tool, args }) {
    const gate = this.caps.check(tool, args);
    if (!gate.ok) return { type: 'tool.denied', data: { callId, tool, args, error: gate.reason } };

    const impl = this.tools[tool];
    if (!impl) return { type: 'tool.failed', data: { callId, tool, args, error: `unknown tool: ${tool}` } };

    try {
      this.caps.consume(gate.grant);
      const output = await impl.run(args);
      return { type: 'tool.completed', data: { callId, tool, args, output } };
    } catch (err) {
      return { type: 'tool.failed', data: { callId, tool, args, error: String(err?.message || err) } };
    }
  }

  /** Bounded concurrency: enough to overlap I/O, never an unbounded fan-out. */
  async _limited(items, limit, fn) {
    const queue = items.map((item, index) => ({ item, index }));
    const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
      for (;;) {
        const next = queue.shift();
        if (!next) return;
        await fn(next.item, next.index);
      }
    });
    await Promise.all(workers);
  }
}
