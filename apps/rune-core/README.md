# rune-core — the event-sourced turn engine

The core the rest of the product can hang off. Not a rewrite of Hermes; a new engine with
four properties the current runtime does not have, proven end to end with one tool and one
model.

```
node --test                 # 10 tests, no dependencies
node src/cli.mjs --model gateway --prompt "Read /tmp/rune-demo/secret.txt and reply with the passphrase only." \
  --allow /tmp/rune-demo --log /tmp/rune-demo/rune.jsonl
```

## The four properties

**1. Event-sourced turns.** A turn is an append-only log; state is a fold over it. Every
event is fsync'd before the caller sees it, and a torn final line is treated as a crash
point rather than corruption. The record of a real turn:

```
 1 turn.requested       3 model.responded       5 tool.completed     7 model.responded
 2 model.requested      4 tool.requested        6 model.requested    8 turn.completed
```

Kill the process at any point and `resume(turnId)` continues from exactly where it stopped.
`resumeAll()` picks up every unfinished turn and leaves finished ones untouched.

**2. Capability tokens, not tool allowlists.** A tool call executes only if a grant matches
it: tool name, path prefix, expiry, call budget. No grant → `tool.denied` in the log and the
model is told why. Consumed grants cannot be reused, and a path outside the prefix is
refused even when the grant is live.

**3. Exactly-once tool execution.** `tool.completed`/`failed`/`denied` ids are collected
before every execution, so a resume cannot run an effect twice — the test proves the
interrupted tool runs once, not twice, across repeated resumes.

**4. The model is an adapter.** `ScriptedModel` for deterministic tests; `GatewayModel`
drives a throwaway Hermes session over the gateway's own JSON-RPC (`session.create` +
`prompt.submit` with a `submission_id`, polling the transcript). No provider credentials in
this package, no vendor SDK, and the tokens are billed to whatever the gateway runs.

## Layout

| File | Role |
|---|---|
| `src/log.mjs` | `EventLog`: append + fsync, re-read, sequence continuation |
| `src/projection.mjs` | `project()` fold, `unfinished()`, tool-output serialisation |
| `src/engine.mjs` | `RuneEngine`: `run`, `resume`, `resumeAll`, one durable step at a time |
| `src/caps.mjs` | `CapabilitySet`: scope, expiry, budget, consumption |
| `src/tools.mjs` | `read_file` — real, idempotent, size-capped |
| `src/model.mjs` | `ScriptedModel`, `GatewayModel`, `parseDecision` |
| `src/cli.mjs` | one turn from the shell, with `--resume` |

## What the tests cover

Durability and re-read; a full tool→answer turn; denial without a grant; expired,
out-of-scope and exhausted grants; crash mid-tool resuming exactly once; `resumeAll`
skipping finished turns; the projection being a pure function of the log; a model failure
terminating instead of hanging; `parseDecision` accepting fenced JSON and rejecting prose;
and a torn final line being dropped while the good events survive.

## Proven live

Against the real gateway with `deepseek-v4.1-flash`, one tool call, no retries:

```
{"turn":"4e8f4a15","state":"done","steps":8,"tools":["read_file:completed"],"answer":"RUNE-OK-7"}
```

`RUNE-OK-7` is the passphrase inside the file — the loop read it for real.

## Deliberately not built yet

Multi-tool turns in parallel, streaming partials, retry/backoff policy per provider,
compaction of long transcripts, and the protocol bridge that lets the blob shell and cron
speak this engine instead of the gateway's session RPC. Those are the next slices; this one
had to be correct first.
