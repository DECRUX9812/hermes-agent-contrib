// rune-core tests: durability, projection, capability denial, crash-resume, idempotency
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { EventLog } from '../src/log.mjs';
import { project, unfinished } from '../src/projection.mjs';
import { CapabilitySet } from '../src/caps.mjs';
import { RuneEngine } from '../src/engine.mjs';
import { ScriptedModel, parseDecision, DeltaAssembler } from '../src/model.mjs';
import { TOOLS } from '../src/tools.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'rune-'));

function fixture() {
  const dir = tmp();
  const file = join(dir, 'note.txt');
  writeFileSync(file, 'the answer is 42\n');
  return { dir, file, logPath: join(dir, 'rune.jsonl') };
}

test('the log is durable and re-reads identically', () => {
  const { logPath } = fixture();
  const a = new EventLog(logPath);
  a.append('t1', 'turn.requested', { prompt: 'hello' });
  a.append('t1', 'model.requested', {});
  const b = new EventLog(logPath);
  assert.equal(b.all().length, 2);
  assert.deepEqual(b.all().map((e) => e.type), ['turn.requested', 'model.requested']);
  assert.equal(b.all()[0].data.prompt, 'hello');
  assert.equal(b.seq, 2, 'sequence continues from the file, not from zero');
});

test('a full turn: model asks for the tool, then answers', async () => {
  const { dir, file, logPath } = fixture();
  const log = new EventLog(logPath);
  const model = new ScriptedModel([
    { kind: 'tool', tool: 'read_file', args: { path: file } },
    { kind: 'answer', text: 'it says 42' },
  ]);
  const engine = new RuneEngine({
    log, model,
    caps: new CapabilitySet([{ tool: 'read_file', pathPrefix: dir, maxCalls: 2 }]),
  });

  const turn = await engine.run('read the note');
  assert.equal(turn.state, 'done');
  assert.equal(turn.answer, 'it says 42');
  assert.deepEqual(turn.toolCalls.map((c) => c.state), ['completed']);
  assert.match(turn.toolCalls[0].output.text, /the answer is 42/);
  assert.deepEqual(
    log.of(turn.id).map((e) => e.type),
    ['turn.requested', 'model.requested', 'model.responded', 'tools.requested',
     'tool.completed', 'model.requested', 'model.responded', 'turn.completed'],
  );
});

test('no grant means no execution: the call is denied and the model is told', async () => {
  const { file, logPath } = fixture();
  const log = new EventLog(logPath);
  const model = new ScriptedModel([
    { kind: 'tool', tool: 'read_file', args: { path: file } },
    { kind: 'answer', text: 'I could not read it' },
  ]);
  const engine = new RuneEngine({ log, model, caps: new CapabilitySet([]) });

  const turn = await engine.run('read the note');
  assert.equal(turn.state, 'done');
  assert.deepEqual(turn.toolCalls.map((c) => c.state), ['denied']);
  const denial = log.of(turn.id).find((e) => e.type === 'tool.denied');
  assert.match(denial.data.error, /no live grant/);
});

test('an expired or out-of-scope grant is refused', () => {
  const dir = tmp();
  const caps = new CapabilitySet([
    { tool: 'read_file', pathPrefix: dir, maxCalls: 1, expiresAt: Date.now() - 1 },
  ]);
  assert.equal(caps.check('read_file', { path: join(dir, 'x') }).ok, false);

  const live = new CapabilitySet([{ tool: 'read_file', pathPrefix: dir, maxCalls: 1 }]);
  assert.equal(live.check('read_file', { path: join(dir, 'x') }).ok, true);
  assert.equal(live.check('read_file', { path: '/etc/passwd' }).ok, false, 'outside the scope');
  const grant = live.check('read_file', { path: join(dir, 'x') }).grant;
  live.consume(grant);
  assert.equal(live.check('read_file', { path: join(dir, 'x') }).ok, false, 'grant exhausted');
});

test('a crash mid-tool resumes and runs the call exactly once', async () => {
  const { dir, file, logPath } = fixture();
  const log = new EventLog(logPath);

  // hand-build the log of a process that died right after asking for the tool
  const turnId = randomUUID();
  const callId = randomUUID();
  log.append(turnId, 'turn.requested', { prompt: 'read the note' });
  log.append(turnId, 'model.requested', {});
  log.append(turnId, 'model.responded', { response: { kind: 'tool', tool: 'read_file', args: { path: file }, callId } });
  log.append(turnId, 'tool.requested', { callId, tool: 'read_file', args: { path: file } });

  let reads = 0;
  const spy = {
    read_file: {
      name: 'read_file', description: 'spy', schema: { path: { type: 'string' } }, idempotent: true,
      run: (a) => { reads += 1; return TOOLS.read_file.run(a); },
    },
  };
  const engine = new RuneEngine({
    log,
    model: new ScriptedModel([{ kind: 'answer', text: 'done after resume' }]),
    caps: new CapabilitySet([{ tool: 'read_file', pathPrefix: dir, maxCalls: 2 }]),
    tools: spy,
  });

  const resumed = await engine.resume(turnId);
  assert.equal(resumed.state, 'done');
  assert.equal(reads, 1, 'the interrupted tool ran once, not twice');
  assert.equal(log.of(turnId).filter((e) => e.type === 'tool.completed').length, 1);

  // resuming an already-finished turn must be a no-op
  const again = await engine.resume(turnId);
  assert.equal(again.state, 'done');
  assert.equal(reads, 1);
  assert.equal(log.of(turnId).filter((e) => e.type === 'tool.completed').length, 1);
});

test('resumeAll picks up every unfinished turn and leaves finished ones alone', async () => {
  const { dir, file, logPath } = fixture();
  const log = new EventLog(logPath);
  const done = randomUUID();
  log.append(done, 'turn.requested', { prompt: 'already done' });
  log.append(done, 'turn.completed', { answer: 'ok' });

  const stalled = randomUUID();
  log.append(stalled, 'turn.requested', { prompt: 'stalled' });

  const engine = new RuneEngine({
    log,
    model: new ScriptedModel([{ kind: 'answer', text: 'picked up' }]),
    caps: new CapabilitySet([{ tool: 'read_file', pathPrefix: dir, maxCalls: 1 }]),
  });
  const out = await engine.resumeAll();
  assert.equal(out.length, 1, 'only the stalled turn was driven');
  assert.equal(engine.state(stalled).answer, 'picked up');
  assert.equal(log.of(done).length, 2, 'the finished turn was not touched');
});

test('the projection is a pure function of the log', async () => {
  const { dir, file, logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({
    log,
    model: new ScriptedModel([
      { kind: 'tool', tool: 'read_file', args: { path: file } },
      { kind: 'answer', text: 'stable' },
    ]),
    caps: new CapabilitySet([{ tool: 'read_file', pathPrefix: dir, maxCalls: 1 }]),
  });
  const turn = await engine.run('read');
  const one = JSON.stringify(project(log.all()).turns.get(turn.id));
  const two = JSON.stringify(project(new EventLog(logPath).all()).turns.get(turn.id));
  assert.equal(one, two);
});

test('a model failure terminates the turn instead of hanging', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({ log, model: new ScriptedModel([]) });
  const turn = await engine.run('anything');
  assert.equal(turn.state, 'failed');
  assert.match(String(turn.error), /scripted model exhausted/);
});

test('parseDecision accepts fenced JSON and rejects prose', () => {
  assert.deepEqual(parseDecision('```json\n{"kind":"answer","text":"hi"}\n```'), { kind: 'answer', text: 'hi' });
  assert.deepEqual(parseDecision('{"tool":"read_file","args":{"path":"/x"}}').tool, 'read_file');
  assert.throws(() => parseDecision('I think the answer is 42'), /did not return JSON/);
});

test('the log survives a torn final line', () => {
  const { logPath } = fixture();
  const a = new EventLog(logPath);
  a.append('t', 'turn.requested', { prompt: 'x' });
  writeFileSync(logPath, readFileSync(logPath, 'utf8') + '{"seq":2,"type":"mode');
  const b = new EventLog(logPath);
  assert.equal(b.all().length, 1, 'the torn write is dropped, the good event survives');
  assert.equal(unfinished(b.all()).length, 1);
});

// ── parallel tool calls ─────────────────────────────────────────────────────────────────

/** A tool that records when each call starts, so concurrency can be proven, not assumed. */
function barrierTool(expected, { delays = {} } = {}) {
  const starts = [];
  let release;
  const allStarted = new Promise((r) => { release = r; });
  return {
    starts,
    tool: {
      name: 'probe', description: 'probe', schema: { id: { type: 'string' } }, idempotent: true,
      async run(args) {
        starts.push(args.id);
        if (starts.length >= expected) release();
        await Promise.race([allStarted, new Promise((_, rej) => setTimeout(() => rej(new Error('calls did not overlap')), 1000))]);
        const delay = delays[args.id] ?? 0;
        if (delay) await new Promise((r) => setTimeout(r, delay));
        return { id: args.id };
      },
    },
  };
}

test('a batch runs concurrently, not one after another', async () => {
  const { dir, logPath } = fixture();
  const log = new EventLog(logPath);
  const probe = barrierTool(3);

  const engine = new RuneEngine({
    log,
    model: new ScriptedModel([
      { kind: 'tools', calls: [
        { tool: 'probe', args: { id: 'a' } },
        { tool: 'probe', args: { id: 'b' } },
        { tool: 'probe', args: { id: 'c' } },
      ] },
      { kind: 'answer', text: 'all three done' },
    ]),
    caps: new CapabilitySet([{ tool: 'probe', maxCalls: 3 }]),
    tools: { probe: probe.tool },
  });

  const turn = await engine.run('probe everything');
  assert.equal(turn.state, 'done', String(turn.error));
  assert.deepEqual(probe.starts.sort(), ['a', 'b', 'c'], 'all three had started before any finished');
  assert.deepEqual(turn.toolCalls.map((c) => c.state), ['completed', 'completed', 'completed']);
  assert.equal(log.of(turn.id).filter((e) => e.type === 'tools.requested').length, 1, 'one event records the batch');
});

test('results are logged in decision order, whatever finishes first', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const probe = barrierTool(3, { delays: { a: 40, b: 20, c: 0 } });

  const engine = new RuneEngine({
    log,
    model: new ScriptedModel([
      { kind: 'tools', calls: [
        { tool: 'probe', args: { id: 'a' } },
        { tool: 'probe', args: { id: 'b' } },
        { tool: 'probe', args: { id: 'c' } },
      ] },
      { kind: 'answer', text: 'ok' },
    ]),
    caps: new CapabilitySet([{ tool: 'probe', maxCalls: 3 }]),
    tools: { probe: probe.tool },
  });

  const turn = await engine.run('probe');
  const completed = log.of(turn.id).filter((e) => e.type === 'tool.completed').map((e) => e.data.args.id);
  assert.deepEqual(completed, ['a', 'b', 'c'], 'slowest call first in the log, because the model asked for it first');
  assert.deepEqual(turn.toolCalls.map((c) => c.args.id), ['a', 'b', 'c']);
});

test('one denied call does not cancel its siblings', async () => {
  const { dir, file, logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({
    log,
    // the model asks for one legal read and one outside the grant
    model: new ScriptedModel([
      { kind: 'tools', calls: [
        { tool: 'read_file', args: { path: file } },
        { tool: 'read_file', args: { path: '/etc/passwd' } },
      ] },
      (call) => ({ kind: 'answer', text: `saw ${call} tool results` }),
    ]),
    caps: new CapabilitySet([{ tool: 'read_file', pathPrefix: dir, maxCalls: 2 }]),
  });

  const turn = await engine.run('read both');
  assert.equal(turn.state, 'done');
  assert.deepEqual(turn.toolCalls.map((c) => c.state), ['completed', 'denied']);
  assert.match(turn.toolCalls[0].output.text, /the answer is 42/);
});

test('a batch interrupted after one call resumes only the missing ones', async () => {
  const { dir, file, logPath } = fixture();
  const log = new EventLog(logPath);
  const turnId = randomUUID();
  const [c1, c2, c3] = [randomUUID(), randomUUID(), randomUUID()];

  log.append(turnId, 'turn.requested', { prompt: 'read three files' });
  log.append(turnId, 'model.requested', {});
  log.append(turnId, 'model.responded', { response: { kind: 'tools', calls: [
    { tool: 'read_file', args: { path: file }, callId: c1 },
    { tool: 'read_file', args: { path: file }, callId: c2 },
    { tool: 'read_file', args: { path: file }, callId: c3 },
  ] } });
  log.append(turnId, 'tools.requested', { calls: [
    { callId: c1, tool: 'read_file', args: { path: file } },
    { callId: c2, tool: 'read_file', args: { path: file } },
    { callId: c3, tool: 'read_file', args: { path: file } },
  ] });
  log.append(turnId, 'tool.completed', { callId: c1, tool: 'read_file', args: { path: file }, output: { text: 'cached' } });

  let runs = 0;
  const spy = { read_file: { name: 'read_file', description: 'spy', schema: {}, idempotent: true,
    run: (a) => { runs += 1; return TOOLS.read_file.run(a); } } };

  const engine = new RuneEngine({
    log,
    model: new ScriptedModel([{ kind: 'answer', text: 'resumed all three' }]),
    caps: new CapabilitySet([{ tool: 'read_file', pathPrefix: dir, maxCalls: 3 }]),
    tools: spy,
  });

  const turn = await engine.resume(turnId);
  assert.equal(turn.state, 'done');
  assert.equal(runs, 2, 'only the two calls without results were executed');
  assert.equal(log.of(turnId).filter((e) => e.type === 'tool.completed').length, 3);
  assert.equal(log.of(turnId).filter((e) => e.data?.callId === c1 && e.type === 'tool.completed').length, 1);
});

test('maxParallel bounds the fan-out', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  let live = 0;
  let peak = 0;
  const tool = { name: 'slow', description: 'slow', schema: {}, idempotent: true,
    async run(args) {
      live += 1; peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 15));
      live -= 1;
      return { id: args.id };
    } };

  const engine = new RuneEngine({
    log, maxParallel: 2,
    model: new ScriptedModel([
      { kind: 'tools', calls: [1, 2, 3, 4, 5].map((i) => ({ tool: 'slow', args: { id: String(i) } })) },
      { kind: 'answer', text: 'bounded' },
    ]),
    caps: new CapabilitySet([{ tool: 'slow', maxCalls: 5 }]),
    tools: { slow: tool },
  });

  const turn = await engine.run('fan out');
  assert.equal(turn.state, 'done');
  assert.equal(peak, 2, `expected at most 2 concurrent calls, saw ${peak}`);
  assert.equal(log.of(turn.id).filter((e) => e.type === 'tool.completed').length, 5);
});

test('parseDecision reads a batch, and a single call becomes a batch of one', () => {
  const batch = parseDecision('{"kind":"tools","calls":[{"tool":"read_file","args":{"path":"/a"}},{"tool":"read_file","args":{"path":"/b"}}]}');
  assert.equal(batch.kind, 'tools');
  assert.equal(batch.calls.length, 2);
  assert.equal(parseDecision('{"kind":"tool","tool":"read_file","args":{"path":"/a"}}').kind, 'tool');
  assert.throws(() => parseDecision('{"kind":"tools","calls":[]}'), /usable call/);
});

// ── streaming partials ──────────────────────────────────────────────────────────────────

/** Wraps an answer decision with streamed text, the way a live adapter would. */
const streamed = (text, stream) => ({ kind: 'answer', text, stream });

test('partials are recorded, fold into state, and never become transcript messages', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const model = new ScriptedModel([streamed('the answer', 'the answer')]);
  const engine = new RuneEngine({ log, model, deltaEveryMs: 0, stream: true });

  const turn = await engine.run('say something');
  const deltas = log.of(turn.id).filter((e) => e.type === 'model.delta');
  assert.ok(deltas.length > 1, 'the partial text arrived in several frames');
  assert.equal(turn.stream.assembled, 'the answer', 'the fold reproduces the full partial text');
  assert.equal(turn.streaming, false, 'streaming is finished once the reply is recorded');
  assert.equal(turn.answer, 'the answer');
  assert.equal(turn.messages.length, 1, 'one assistant message: partials are not messages');
  assert.equal(turn.messages[0].content, 'the answer');
});

test('partials are throttled but never lossy', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);

  // a cadence so slow that only the forced flush before the reply can fire
  const slow = new RuneEngine({ log, model: new ScriptedModel([streamed('abcdefghijkl', 'abcdefghijkl')]), deltaEveryMs: 60_000, deltaMinChars: 10_000, stream: true });
  const a = await slow.run('slow cadence');
  assert.equal(log.of(a.id).filter((e) => e.type === 'model.delta').length, 1, 'chunks coalesce into one event');
  assert.equal(a.stream.assembled, 'abcdefghijkl', 'and the text is still whole');

  const fast = new RuneEngine({ log, model: new ScriptedModel([streamed('abcdefghijkl', 'abcdefghijkl')]), deltaEveryMs: 0, stream: true });
  const b = await fast.run('fast cadence');
  assert.equal(log.of(b.id).filter((e) => e.type === 'model.delta').length, 3, '4-char chunks -> 3 frames');
  assert.equal(b.stream.assembled, 'abcdefghijkl');
});

test('empty partials are not recorded', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({
    log, deltaEveryMs: 0, stream: true,
    model: new ScriptedModel([(call, onDelta) => { onDelta(''); onDelta(null); onDelta('  '); return { kind: 'answer', text: 'quiet' }; }]),
  });
  const turn = await engine.run('quiet');
  assert.equal(log.of(turn.id).filter((e) => e.type === 'model.delta').length, 1, 'only the non-empty chunk is stored');
  assert.equal(turn.stream.assembled, '  ');
});

test('a crash mid-stream costs one model call and keeps the interrupted text', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const turnId = randomUUID();

  log.append(turnId, 'turn.requested', { prompt: 'stream then die' });
  log.append(turnId, 'model.requested', { messages: 0 });
  log.append(turnId, 'model.delta', { index: 0, chunk: 'half an ans' });

  const unfinishedState = project(log.all()).turns.get(turnId);
  assert.equal(unfinishedState.streaming, true, 'the fold reports a stream in progress');
  assert.equal(unfinished(unfinished(log.all())).length, 1);

  const engine = new RuneEngine({ log, deltaEveryMs: 0, stream: true, model: new ScriptedModel([streamed('whole answer', 'whole answer')]) });
  const turn = await engine.resume(turnId);

  assert.equal(turn.state, 'done');
  assert.equal(turn.stream.assembled, 'whole answer', 'the retry owns the live stream');
  assert.equal(turn.previousStream, 'half an ans', 'the interrupted attempt is preserved, not silently overwritten');
  assert.equal(log.of(turnId).filter((e) => e.type === 'model.requested').length, 2);
});

test('a partial is never parsed as a decision', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({
    log, deltaEveryMs: 0, stream: true,
    // streams JSON that *looks* complete, then fails before returning a decision
    model: new ScriptedModel([(call, onDelta) => {
      for (const piece of '{"kind":"answer","text":"too early"}'.match(/.{1,4}/g)) onDelta(piece);
      throw new Error('stream cut');
    }]),
  });

  const turn = await engine.run('stream only');
  assert.equal(turn.state, 'failed', 'a stream without a decision is a failure, not an answer');
  assert.equal(turn.answer, null);
  assert.match(String(turn.error), /stream cut/);
  assert.ok(turn.stream.assembled.includes('too early'), 'the text is still visible to a reader');
});

test('observers see partials arrive before the turn completes', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({ log, deltaEveryMs: 0, stream: true, model: new ScriptedModel([streamed('done now', 'done now')]) });

  const seen = [];
  const off = engine.onEvent((e) => seen.push(e.type));
  await engine.run('listen');
  off();

  assert.ok(seen.includes('model.delta'), 'the listener saw partials');
  assert.ok(seen.indexOf('model.delta') < seen.indexOf('turn.completed'), 'and saw them before the turn ended');
  assert.deepEqual(seen, log.all().map((e) => e.type), 'the listener sees exactly what the log recorded');
});

test('the delta assembler tolerates duplicates and gaps', () => {
  const a = new DeltaAssembler();
  a.push({ offset: 0, text: 'hello' });
  assert.equal(a.push({ offset: 0, text: 'hello' }).kind, 'duplicate', 'a replayed frame adds nothing');
  assert.equal(a.text, 'hello');
  assert.equal(a.push({ offset: 2, text: 'llo world' }).chunk, ' world', 'an overlapping frame contributes only the new tail');
  assert.equal(a.text, 'hello world');
  const g = new DeltaAssembler();
  g.push({ offset: 0, text: 'abc' });
  assert.equal(g.push({ offset: 9, text: 'xyz' }).kind, 'gap-resync', 'a missing frame is reported, not dropped');
  assert.equal(g.text, 'abcxyz');
  const n = new DeltaAssembler();
  n.push({ text: 'no offsets here' });
  assert.equal(n.text, 'no offsets here');
});

// ── acceptance checks AC1–AC8 (streaming partials, log-formatting slice) ───────────────

/** An adapter that streams text and reports the same shape a real adapter reports. */
function streamingAdapter({ emitted, complete, answer, report }) {
  return {
    calls: 0,
    async decide({ onDelta }) {
      this.calls += 1;
      for (const piece of emitted.match(/[\s\S]{1,4}/g) || []) onDelta(piece);
      const decision = { kind: 'answer', text: answer };
      if (report) decision.streamReport = report;
      else {
        const a = new DeltaAssembler();
        for (const piece of emitted.match(/[\s\S]{1,4}/g) || []) a.push({ offset: null, text: piece });
        decision.streamReport = a.report(complete);
      }
      return decision;
    },
  };
}

test('AC1 cumulative frames assemble without prefix duplication', () => {
  const a = new DeltaAssembler();
  a.push({ text: 'One' });
  a.push({ text: 'One Two' });
  const last = a.push({ text: 'One Two Three' });
  assert.equal(a.text, 'One Two Three', 'no "OneOne TwoOne Two Three"');
  assert.equal(last.chunk, ' Three', 'only the new tail is contributed');
  assert.equal(a.mode, 'cumulative');
  assert.equal(a.authoritative, true);
});

test('AC1b cumulative frames that also carry a constant offset assemble once', () => {
  const a = new DeltaAssembler();
  a.push({ offset: 0, text: 'One' });
  const second = a.push({ offset: 0, text: 'One Two' });
  assert.equal(second.chunk, ' Two');
  assert.equal(a.text, 'One Two');
});

test('AC2 the same frame set replayed twice contributes nothing the second time', () => {
  const frames = [{ offset: 0, text: 'alpha ' }, { offset: 6, text: 'beta' }];
  const a = new DeltaAssembler();
  for (const f of frames) a.push(f);
  assert.equal(a.text, 'alpha beta');
  const replay = frames.map((f) => a.push(f));
  assert.deepEqual(replay.map((r) => r.chunk), ['', ''], 'every replayed frame is inert');
  assert.equal(a.text, 'alpha beta');

  const c = new DeltaAssembler();
  for (const t of ['One', 'One Two', 'One Two Three']) c.push({ text: t });
  const cReplay = ['One', 'One Two', 'One Two Three'].map((t) => c.push({ text: t }));
  assert.deepEqual(cReplay.map((r) => r.chunk), ['', '', ''], 'cumulative replays are inert too');
  assert.equal(c.text, 'One Two Three');
});

test('AC3 a dropped frame is counted, marked non-authoritative, and never enters the transcript', async () => {
  const a = new DeltaAssembler();
  a.push({ offset: 0, text: 'the quick ' });
  a.push({ offset: 20, text: 'fox jumps' });        // frames 10..19 were lost
  const report = a.report('the quick brown fox jumps');

  assert.equal(report.gapCount, 1, 'the loss is counted');
  assert.equal(report.authoritative, false, 'and the assembled text is not presented as continuous');
  assert.equal(report.assembledMatchesComplete, false);

  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({
    log, deltaEveryMs: 0, stream: true,
    model: streamingAdapter({ emitted: 'the quick fox jumps', complete: 'the quick brown fox jumps', answer: 'the quick brown fox jumps', report }),
  });
  const turn = await engine.run('read it');
  assert.equal(turn.answer, 'the quick brown fox jumps', 'the transcript uses the authoritative text');
  assert.deepEqual(turn.messages.map((m) => m.content), ['the quick brown fox jumps']);
  assert.equal(turn.stream.authoritative, false);
  assert.ok(turn.stream.gapCount >= 1);
});

test('AC4 the last partial is logged before the reply even when it lands inside the throttle window', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({
    log, stream: true, deltaEveryMs: 60_000, deltaMinChars: 10_000,
    model: streamingAdapter({ emitted: 'tail chunk', complete: 'tail chunk', answer: 'tail chunk' }),
  });
  const turn = await engine.run('flush');
  const events = log.of(turn.id);
  const lastDelta = [...events].reverse().find((e) => e.type === 'model.delta');
  const responded = events.find((e) => e.type === 'model.responded');
  assert.ok(lastDelta, 'the forced flush recorded the tail');
  assert.ok(lastDelta.seq < responded.seq, `delta seq ${lastDelta.seq} must precede responded seq ${responded.seq}`);
  assert.equal(turn.stream.assembled, 'tail chunk', 'and nothing was lost in the flush');
});

test('AC5 observer parity: the subscriber sees exactly the logged events, deltas before the end', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({
    log, deltaEveryMs: 0,
    model: streamingAdapter({ emitted: 'watched text', complete: 'watched text', answer: 'watched text' }),
  });

  const seen = [];
  engine.onEvent((e) => seen.push({ seq: e.seq, type: e.type }));
  const turn = await engine.run('watch');
  const logged = log.of(turn.id).map((e) => ({ seq: e.seq, type: e.type }));

  assert.deepEqual(seen, logged, 'observer sequence deep-equals the log');
  const lastDelta = seen.filter((e) => e.type === 'model.delta').pop();
  const done = seen.find((e) => e.type === 'turn.completed');
  assert.ok(lastDelta.seq < done.seq, 'every partial was delivered before turn.completed');
});

test('AC6 a stream that never resolves fails, keeps previousStream, and resume asks again', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  let calls = 0;
  const engine = new RuneEngine({
    log, deltaEveryMs: 0, stream: true,
    model: {
      async decide({ onDelta }) {
        calls += 1;
        if (calls === 1) { onDelta('partial half'); throw new Error('cut before decision'); }
        onDelta('second half');
        return { kind: 'answer', text: 'second attempt' };
      },
    },
  });

  const failed = await engine.run('stream only');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.answer, null);

  const resumed = await engine.resume(failed.id);
  assert.equal(resumed.state, 'done');
  assert.equal(resumed.answer, 'second attempt');
  assert.equal(resumed.stream.assembled, 'second half', 'the retry owns the live stream');
  assert.equal(resumed.previousStream, 'partial half', 'the cut attempt is preserved');
  assert.equal(log.of(failed.id).filter((e) => e.type === 'model.requested').length, 2, 'resume asked again');
});

test('AC7 transcript purity: nothing delta-derived reaches the transcript', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  // the partials are raw protocol text; the transcript must carry only the decision's text
  const engine = new RuneEngine({
    log, deltaEveryMs: 0, stream: true,
    model: streamingAdapter({ emitted: '{"kind":"answer","text":"clean"}', complete: '{"kind":"answer","text":"clean"}', answer: 'clean' }),
  });
  const turn = await engine.run('purity');

  assert.equal(turn.answer, 'clean');
  assert.equal(turn.messages.length, 1);
  for (const m of turn.messages) {
    assert.ok(!m.content.includes('{"kind"'), 'no protocol text leaked into a message');
    assert.equal(m.content, 'clean');
  }
  assert.ok(turn.stream.assembled.includes('{"kind"'), 'the partials themselves are the raw text');
});

test('AC8 with no --stream and no subscriber a turn logs no partials at all', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({
    log,
    model: streamingAdapter({ emitted: 'should not be recorded', complete: 'should not be recorded', answer: 'quiet turn' }),
  });
  const turn = await engine.run('quiet');
  assert.equal(log.of(turn.id).filter((e) => e.type === 'model.delta').length, 0, 'no partials, no cost');
  assert.deepEqual(log.of(turn.id).map((e) => e.type),
    ['turn.requested', 'model.requested', 'model.responded', 'turn.completed'],
    'the event sequence is the pre-feature one');
  assert.equal(turn.stream.assembled, '', 'nothing was assembled');
});

test('the turn record carries the full stream shape', async () => {
  const { logPath } = fixture();
  const log = new EventLog(logPath);
  const engine = new RuneEngine({
    log, deltaEveryMs: 0, stream: true,
    model: streamingAdapter({ emitted: 'shaped text', complete: 'shaped text', answer: 'shaped text' }),
  });
  const turn = await engine.run('shape');
  for (const key of ['assembled', 'authoritative', 'mode', 'frameCount', 'gapCount']) {
    assert.ok(key in turn.stream, `turn.stream.${key} is present`);
  }
  assert.equal(turn.stream.mode, 'unknown', 'the scripted adapter sends no offsets: unknown semantics');
  assert.equal(turn.stream.authoritative, false, 'unknown semantics are never authoritative');
});
