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
import { ScriptedModel, parseDecision } from '../src/model.mjs';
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
