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
    ['turn.requested', 'model.requested', 'model.responded', 'tool.requested',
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
