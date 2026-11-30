#!/usr/bin/env node
// rune-core CLI — one turn, one log, resumable
import { EventLog } from './log.mjs';
import { RuneEngine } from './engine.mjs';
import { CapabilitySet } from './caps.mjs';
import { ScriptedModel, GatewayModel } from './model.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : (args[i + 1] ?? true);
};

const logPath = flag('log', '.rune/rune.jsonl');
const prompt = flag('prompt', null);
const resumeTurn = flag('resume', null);
const allowPath = flag('allow', process.cwd());
const modelName = flag('model', 'gateway');
const log = new EventLog(logPath);

const model = modelName === 'scripted'
  ? new ScriptedModel(JSON.parse(flag('script', '[{"kind":"answer","text":"ok"}]')))
  : new GatewayModel({ model: flag('model-id', 'deepseek-v4.1-flash') });

const engine = new RuneEngine({
  log,
  model,
  caps: new CapabilitySet([{ tool: 'read_file', pathPrefix: allowPath, maxCalls: 4 }]),
  deltaEveryMs: flag('delta-every', 200) === '0' ? 0 : Number(flag('delta-every', 200)),
});

// --stream prints the model's partials as they arrive, before the turn finishes
if (flag('stream', false)) {
  engine.onEvent((e) => {
    if (e.type === 'model.delta') process.stderr.write(e.data.chunk);
    if (e.type === 'tools.requested') process.stderr.write(`\n[tools] ${e.data.calls.map((c) => c.tool).join(', ')}\n`);
    if (e.type === 'turn.completed') process.stderr.write('\n');
  });
}

const print = (turn) => {
  console.log(JSON.stringify({
    turn: turn.id.slice(0, 8),
    state: turn.state,
    steps: log.of(turn.id).length,
    tools: turn.toolCalls.map((c) => `${c.tool}:${c.state}`),
    stream: turn.stream.assembled
      ? { chars: turn.stream.assembled.length, authoritative: turn.stream.authoritative,
          mode: turn.stream.mode, frames: turn.stream.frameCount, gaps: turn.stream.gapCount }
      : 'none',
    answer: turn.answer,
    error: turn.error,
  }, null, 2));
};

if (resumeTurn) {
  print(await engine.resume(resumeTurn));
} else if (prompt) {
  print(await engine.run(String(prompt)));
} else {
  console.error('usage: cli.mjs --prompt "..." [--log path] [--allow dir] [--model gateway|scripted]');
  process.exit(2);
}
process.exit(0);
