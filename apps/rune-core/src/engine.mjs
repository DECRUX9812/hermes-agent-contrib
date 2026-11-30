// the engine: every step is one durable event, so a crash is a pause, never a loss
import { randomUUID } from 'node:crypto';
import { EventLog, executedToolCallIds } from './log.mjs';
import { project } from './projection.mjs';
import { CapabilitySet } from './caps.mjs';
import { TOOLS, describeTools } from './tools.mjs';

export class RuneEngine {
  /**
   * @param {{log: EventLog, model: any, caps?: CapabilitySet, tools?: Record<string, any>, maxSteps?: number}} opts
   */
  constructor({ log, model, caps, tools = TOOLS, maxSteps = 8 }) {
    this.log = log;
    this.model = model;
    this.caps = caps || new CapabilitySet([]);
    this.tools = tools;
    this.maxSteps = maxSteps;
  }

  state(turnId) { return project(this.log.all()).turns.get(turnId) || null; }

  /** Start a turn and drive it to a terminal state. */
  async run(prompt, { turnId = randomUUID() } = {}) {
    const existing = this.log.of(turnId);
    if (!existing.length) this.log.append(turnId, 'turn.requested', { prompt });
    return this.drive(turnId);
  }

  /** Continue whatever was interrupted. Safe to call on a clean log (it does nothing). */
  async resume(turnId) {
    const s = this.state(turnId);
    if (!s) throw new Error(`no such turn: ${turnId}`);
    if (s.state === 'done' || s.state === 'failed') return s;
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
      this.log.append(turnId, 'turn.failed', { error: `step budget exhausted (${this.maxSteps})` });
      return this.state(turnId);
    }
    return after;
  }

  /** One durable step. Returns false when there is nothing left to do. */
  async step(turnId) {
    const events = this.log.of(turnId);
    const last = events[events.length - 1];
    const t = this.state(turnId);
    if (!t || t.state === 'done' || t.state === 'failed') return false;

    if (last.type === 'tool.requested') {          // interrupted mid-tool: finish that call
      await this._execute(turnId, last.data);
      return true;
    }
    if (last.type === 'model.responded') {         // decision is in hand: apply it
      await this._apply(turnId, last.data.response);
      return true;
    }
    await this._askModel(turnId);                  // everything else means: think next
    return true;
  }

  async _askModel(turnId) {
    const t = this.state(turnId);
    this.log.append(turnId, 'model.requested', { messages: t.messages.length });
    try {
      const decision = await this.model.decide({
        prompt: t.prompt,
        messages: t.messages,
        tools: describeTools(),
      });
      this.log.append(turnId, 'model.responded', { response: decision });
    } catch (err) {
      this.log.append(turnId, 'model.failed', { error: String(err?.message || err) });
    }
  }

  async _apply(turnId, decision) {
    if (!decision) { this.log.append(turnId, 'turn.failed', { error: 'empty decision' }); return; }
    if (decision.kind === 'answer') {
      this.log.append(turnId, 'turn.completed', { answer: decision.text });
      return;
    }
    if (decision.kind === 'tool') {
      const callId = decision.callId || randomUUID();
      this.log.append(turnId, 'tool.requested', { callId, tool: decision.tool, args: decision.args || {} });
      await this._execute(turnId, { callId, tool: decision.tool, args: decision.args || {} });
      return;
    }
    this.log.append(turnId, 'turn.failed', { error: `unknown decision kind: ${decision.kind}` });
  }

  async _execute(turnId, { callId, tool, args }) {
    // a call that already has a result must not run twice, whatever the process did
    if (executedToolCallIds(this.log.all()).has(callId)) return;

    const gate = this.caps.check(tool, args);
    if (!gate.ok) {
      this.log.append(turnId, 'tool.denied', { callId, tool, args, error: gate.reason });
      return;
    }
    const impl = this.tools[tool];
    if (!impl) {
      this.log.append(turnId, 'tool.failed', { callId, tool, args, error: `unknown tool: ${tool}` });
      return;
    }
    try {
      this.caps.consume(gate.grant);
      const output = await impl.run(args);
      this.log.append(turnId, 'tool.completed', { callId, tool, args, output });
    } catch (err) {
      this.log.append(turnId, 'tool.failed', { callId, tool, args, error: String(err?.message || err) });
    }
  }
}
