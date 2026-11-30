# hermes-blob — a blob shell for Hermes, wired to the real gateway

Every surface is a signed-distance blob: panels merge when they belong together, stretch
a neck when peeled, and pinch off into a floating surface.

```
node server.mjs          # from this directory
open http://127.0.0.1:9131/shell/desktop.html
```

`server.mjs` serves this tree and proxies `/api/*` plus the `/api/ws` upgrade to the
gateway on `:9120`, minting the one-use socket ticket per dial. No dependencies.

## What is live (verified against the running gateway, 2026-11-29)

| Surface | State |
|---|---|
| Sessions list | live — `GET /api/sessions`, 30 real sessions rendered |
| Transcript | live — `GET /api/sessions/<id>/messages` |
| Send | live — `prompt.submit` over `/api/ws`; proven end to end: pressed ＋, typed, real reply |
| New session | live — `session.create {source:'gui', model, provider}` |
| Bot mood | live — `aura.js`, drawn as a face in the window header |
| Preview badge | gone — the menu bar reports the actual socket state instead |

Wire details that cost time, recorded so they never cost it again:

- `/api/ws` refuses a bare session cookie with **403**. It needs a one-use ticket:
  `POST /api/webapp/socket-ticket?socket=gateway` → `{ticket}`, then `?ticket=<t>` on the
  dial, with **no** `Origin` header. A non-matching `Origin` makes the mint itself 403
  ("Cookie-authenticated writes must come from the Webapp's own origin") — which is why the
  proxy strips `Origin` for loopback.
- `prompt.submit` answers **4001 invalid_params** unless `submission_id` is present: it is
  the durable admission identity, not an optional idempotency key.
- `session.archive` is not served by this backend, so the throwaway sessions created while
  proving the write path cannot be archived from the shell (delete is destructive — the
  user's call).

## Aura — bots that have a state, not just a prompt

`blobkit/aura.js`. Five traits seeded deterministically from the bot's name, four needs
that decay with time (curiosity, rest, recognition, autonomy), a mood derived from those,
and a rolling log of what actually happened in this client. Persisted per bot in
`localStorage`; nothing is invented.

Mood rides to the model on `prompt.submit`'s **`api_text`**, so the transcript keeps the
user's words while the model is told how the bot feels. Verified: with the brief attached
the reply was *"I feel even-keeled and warm, but a little under-worked — like a good tool
sitting on a bench with nothing hard to cut yet. Give me something new and thorny to sink
into"*, and the stored user row carried no state note.

## Hermes World — a window in the desktop

`blobkit/world.js`, opened from the dock (◍). Eight real bots from `/api/profiles`, one
sculpture each, in a raymarched garden:

- Five form families — fused blob, twisted terrace, winding shell, tilted ring, crossed
  crystal. Each bot blends **two** of them over time, so the sculpture visibly transforms
  rather than just spinning.
- Colour is the bot's aura: hue fixed per bot and warmed by valence, brightness from
  energy, wander from arousal. A tired bot sits still and dull; a restless one drifts.
- Clicking a form retargets the chat window to that bot, with that bot's own aura
  (`coder feels content · energy 77% · curiosity 63%…`).
- Shading: GGX specular, analytic studio key/fill, AO, and a valid distance bound per
  bot that keeps the march affordable — 8 forms at 96 steps.

**Known flaw, measured:** the framing is too tight at the default window size — only
about three forms sit fully on screen and the rest are cropped or overlapping, so the
"garden" reads as a close-up. The fix is a camera pass driven by projected bounds (fit
the arc to the viewport) rather than hand-tuned constants, which is what the current
numbers are.

`world/index.html` is the standalone version of the same shader, kept for shader work
without the window manager in the way.


## Pieces

- `blobkit/blobkit.js` — the goo engine (filter-based, ~0.3 ms a frame) plus the SDF maths.
- `blobkit/desktop.js` — window manager: tile, drag, snap-merge, minimise, dock.
- `blobkit/gateway.js` — the client: REST reads, JSON-RPC over `/api/ws`, honest state.
- `blobkit/chat.js` — the Hermes window; `blobkit/aura.js` — bot state.
- `shell/desktop.html` — menu bar, shelf, dock, windows. `shell/index.html` — the first
  single-surface layout, kept as the engine demo.
- `docs/merge-plan.md` — how this fits the Rust monorepo (`crates/desktop` is Iced, so the
  options are: shell-as-product, first-party webview, or port blobkit to an Iced canvas).

## Prior art

Brooklyn! (@imbabybrooklyn), Nous Research — she led Hermes Agent Desktop design and
described her gooey agent UI publicly: merges and stretches, implemented as **2D SDF smooth
unions**. Her project is unreleased and her public repo `outthislife/open-duet` does not
contain it, so this is a from-scratch implementation of the same technique.
