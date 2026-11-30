# rune-core — the event-sourced turn engine

The core the rest of the product can hang off. Not a rewrite of Hermes; a new engine with
six properties the current runtime does not have, proven end to end with one tool, one
model, and now parallel calls.

```
cd apps/rune-core && node --test    # 23 tests, no dependencies
# from the repo root use a glob: node --test 'apps/rune-core/test/*.test.mjs'
# (node 22 resolves a bare directory argument as a module path and fails)
node src/cli.mjs --model gateway --prompt "Read /tmp/rune-demo/secret.txt and reply with the passphrase only." \
  --allow /tmp/rune-demo --log /tmp/rune-demo/rune.jsonl
```

## The six properties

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

**3. Parallel tool calls.** A decision can ask for several tools at once
(`{"kind":"tools","calls":[...]}`). The batch is one `tools.requested` event, the calls run
concurrently with a bounded fan-out (`maxParallel`, default 4), and results are appended in
**decision order, not completion order** — so replaying the log yields the same state every
time. One denial or failure inside a batch never cancels its siblings; a batch interrupted
after two of five calls resumes only the three without results.

Live, real model, one batch:

```
 1 turn.requested     4 tools.requested   read_file + read_file (batch of 2)
 2 model.requested    5 tool.completed    8 model.responded
 3 model.responded    6 tool.completed    9 turn.completed
                      7 model.requested
```

Both codes read in parallel, answered in one line: `KITE-11 OTTER-22`.

**4. Streaming partials.** Text is recorded as it arrives (`model.delta`), throttled to one
event per 200 ms or 256 chars and always force-flushed before the reply is recorded, so a
long generation is visible instead of looking like a hang. Observers get events live via
`engine.onEvent(fn)` — what a UI renders — while the log stays the source of truth.

Partials are **advisory**: they never become transcript messages and are never parsed as a
decision. A turn that dies mid-stream is still unfinished, so `resume()` asks again and the
interrupted text is kept in `previousStream` rather than silently overwritten. The real
stream of a live turn:

```
 1 turn.requested      2 model.requested     3-8 model.delta (6 frames)   9 model.responded
10 tools.requested    11 tool.completed     12 model.requested    13-15 model.delta   16 model.responded
17 turn.completed
```

The deltas concatenate exactly to the JSON that became `model.responded`.

**5. Exactly-once tool execution.** `tool.completed`/`failed`/`denied` ids are collected
before every execution, so a resume cannot run an effect twice — the test proves the
interrupted tool runs once, not twice, across repeated resumes.

**6. The model is an adapter.** `ScriptedModel` for deterministic tests; `GatewayModel`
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
a torn final line being dropped while good events survive.

Parallel specifically: **concurrency proven, not assumed** (a barrier tool that fails the
test unless every call has started before any finishes), decision-order logging when the
slowest call is first in the batch, one denial not cancelling siblings, a partially
completed batch resuming only its missing calls, `maxParallel` capping the fan-out (peak
concurrency measured), and batch parsing including a single call normalised to a batch of
one.

## Proven live

Against the real gateway with `deepseek-v4.1-flash`, one tool call, no retries:

```
{"turn":"4e8f4a15","state":"done","steps":8,"tools":["read_file:completed"],"answer":"RUNE-OK-7"}
```

`RUNE-OK-7` is the passphrase inside the file — the loop read it for real. Parallel batch:
`KITE-11 OTTER-22`, both files read concurrently. Streaming: `LANTERN-9`, with both model
replies arriving as `message.delta` frames from the gateway and printed live.

## Deliberately not built yet

Per-provider retry/backoff, compaction of long transcripts, and the protocol bridge that
lets the blob shell and cron speak this engine instead of the gateway's session RPC. Those
are the next slices; this one had to be correct first.
