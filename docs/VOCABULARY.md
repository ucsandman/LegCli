# Vocabulary

One page of the words Leg uses for state, events and actions, pulled
straight from the source (not invented). Each table lists the exact
identifiers the code uses; UI copy is allowed to be more readable ("Hand off
now" for `handoff_now`) but must not use a different word for the same thing.
Regenerate this by re-running the greps in each section header if the source
changes.

## Session statuses

One interactive terminal under `leg claude|codex|agy`. Source:
`src/session-lifecycle.mjs` `SESSION_STATES` (re-exported as `SESSION_STATUSES`
from `src/sessions.mjs`); board labels from `SESSION_STATE_LABELS`, mirrored
by `STATUS` in `src/board/sessions.js`. The moves between them are the edge
table in [cli-contracts.md](cli-contracts.md#the-terminal-lifecycle).

| status | board label | active? | meaning |
|--------|-------------|---------|---------|
| `starting` | starting | yes | the runner registered the session; the agent has not reported in yet |
| `running` | running | yes | the agent is up and taking turns |
| `warning` | near limit | yes | a usage window crossed `LEG_WARN_PCT` (default 85) |
| `limit` | limit hit | yes | the agent reported its usage limit; the account is walled |
| `handing_off` | handing off | yes | the bundle is being saved and the next option chosen |
| `waiting` | waiting for reset, or waiting on you | yes | every option is walled and the terminal counts down to the first reset, or a step outside has no confirmed result and it waits for you to say what is there (`session.waiting.type`: `reset` or `outside`); then the next agent starts from the bundle |
| `handed_off` | handed off | no | legacy: never written by this version and has no way in or out; kept so an older record still reads |
| `ended` | ended | no | the agent exited, or End was pressed |
| `lost` | lost | no | the runner process that owned the terminal is gone; never shown as live |

The six active statuses are what the board counts as a live session for
overlap flags and for the accounts strip's live dot.

## Session event types

Source: the `appendEvent`/`updateSession` call sites in `src/attach.mjs`,
`src/sessions.mjs`, `src/taps/claude.mjs` and `src/server.mjs`; written to
`$LEG_HOME/sessions/<id>/events.jsonl`.

| type | meaning |
|------|---------|
| `started` | the session was created: agent, account and directory |
| `leg` | one agent is starting in this terminal, noting whether it starts from a handoff bundle |
| `agent_ready` | the agent reported its own session id (claude's `SessionStart` hook, codex's rollout `session_meta`) |
| `turn` | a human prompt was submitted; carries the turn number and the first 120 characters |
| `turn_done` | the agent's reply for that turn, first 160 characters |
| `warning` | a usage window crossed the warning threshold; names the window, the percentage and the next option |
| `limit` | a usage limit was detected; carries the agent's own wording, `(simulated)` when `leg sessions simulate-limit` produced it |
| `handoff_requested` | someone pressed Hand off now, ran `leg sessions handoff`, or (on a shared board) asked for or approved a hand-off; `by` names the human (a dismissed request logs as `status` instead) |
| `handoff` | the switch happened: from, to, reason, bundle id |
| `waiting` | a claude `Notification` said a human is being waited on: the type (`permission_prompt`, `idle_prompt`, `agent_needs_input`) and the question verbatim; the next prompt or the end of the turn clears it |
| `all_out` | every option is walled; the resets are printed and the terminal waits for the first one (`ended` with "quit while waiting" if Ctrl-C or End cuts the wait short, exit 3) |
| `agent_exit` | the agent process exited, with its code |
| `continued` | the session was started by `leg history continue` on a conversation the agent's own store holds; `session.json` carries `continued_from: { id, provider, native_id }` |
| `ended` | the session ended |
| `lost` | the runner pid is gone; the session was marked `lost` |
| `transition_refused` | a status write the lifecycle refused (`from`, `to`), recorded in place of the writer's own event with its text: a StopFailure from a child that is handing off, a reap that lost the race to `ended` |
| `error` | a spawn error, a tap error, a failed bundle checkpoint, or an error the agent reported |
| `status` | a note that does not fit another type |
| `harness` | the portable harness was prepared for the leg starting now: the destination's state (`synced`, `partial`, `stale`, `attention`, `unsupported`, `source`, `error`) with what was dropped in the body |
| `harness_blocked` | the strict harness policy refused the chosen destination; the next option is tried |
| `worktree` | another live session was in the checkout, so this one got its own worktree: path, branch, base |
| `land_requested` | Land was pressed: the branch and its base |
| `land_warning` | the landing ran without a test command |
| `landed` | the base was fast-forwarded to the branch: sha range, files, who pressed Land |
| `bounced` | the landing stopped with a [bounce reason](#bounce-reasons-land-station); the full detail is in `body` |
| `land_noop` | Land found nothing on the branch beyond its base |

## Routing and capacity words

The words the ladder, the usage record and the board top use. Source:
`src/preferences.mjs` (`RUNG_COSTS`, `WHEN_RE`, `defaultLadder`),
`src/usage.mjs` (`binding`, `burn`, `emptyRecord`), `src/buckets.mjs`
(`bucketFromWall`) and `src/board/sessions.js`.

| word | meaning |
|------|---------|
| rung | one destination on the ladder: `{agent, account, model, when, cost}`. `leg ladder` writes `claude/default/opus`; a rung with `model: null` means "whatever that CLI's default is", never a guess |
| ladder | the ordered list of rungs a terminal falls down, `preferences.handoff_ladder`. `handoff_order` is its older, narrower form and is derived from it, so both stay true |
| `when` | when a rung may be taken: `always`, `below:N` (only while that login's binding percent is under N), or `walled-only` (only when every rung above it is walled, never when they are merely slow) |
| `cost` | what a rung spends: `free`, `plan`, `credits` or `metered`. Computed at the moment of choosing, never trusted from disk, because `credits` depends on whether the login has extra usage enabled right now |
| `may_spend` | off by default. While it is off, an automatic hand-off skips any `credits` or `metered` rung and says so in the ledger. A hand-off a human presses is not automatic and is not gated |
| `reserve` | a per-login floor, `{agent: percent}`. An automatic hand-off skips a rung past the floor so a background card cannot eat what you kept for yourself; a human pick still takes it and the picker says `past your N% reserve` |
| `climb_back` | `next-handoff` (the default: the ladder is walked from rung 1 every time, so a reset model is picked up at the next hand-off) or `never` (stay put until **Back to fable**). Leg never interrupts a running turn to climb |
| bucket | one measured window in a usage record's `buckets[]`: `kind` (`session`, `weekly_all`, `weekly_scoped`), `model` (set only on `weekly_scoped`), `percent`, `resets_at`, `is_active`. A percentage, always measured, never inferred from wording |
| binding bucket | the bucket that will stop this login first, what `binding(u, model)` returns. The strip, the verdict and the row all print this one rather than whichever window happened to be stored |
| wall scope | how far a wall reaches, from `bucketFromWall`. `model` walls one model family and writes `walls[model]`, leaving the login open; `account` walls the whole login through `limited_until`. Wording Leg cannot parse is `account`, and the row prints the evidence it failed on |
| capacity | the phrase a row prints for its own binding bucket: `63% of the fable week`, or nothing when there is no reading. Computed per request, never persisted |
| forecast | a time figure from `burn()`, and only ever with its sample count: `about 2h 40m of Fable left, from 9 samples over 4h`. Under three samples spanning ten minutes, or on a flat or falling line, or across a reset, it prints nothing at all |
| waiting on you | a row's status word when `session.waiting` is set by a claude `Notification` hook. It sorts the row first, counts in the Terminals head and puts `(N) Leg` with a dotted favicon in the browser tab. Only claude publishes this signal; other agents say `quiet Nm` and never claim to be waiting |
| Background | the panel of live cards directly under Terminals. Liveness decides the surface, not kind: `backlog`, `queued`, `running`, `handing_off`, `needs_approval`, `waiting_human` and `paused` are rows here, and `done`, `failed` and `killed` collapse into one ledger line |
| end as a card | the second verb on a terminal's End confirm row (`POST /api/sessions/:id/end-as-card`): writes the bundle, hands the terminal's own worktree to a card starting at the terminal's current rung, and records the terminal as its `lineage.from` |
| take over | the reverse, in a card's expansion (`POST /api/cards/:id/take-over`): pauses the card and prints `leg claude --resume-card <id>`, the one command a browser cannot run for you |

## Harness states (terminal cards, drawer, `leg harness`)

Source: `STATES` in `src/harness/index.mjs`; recorded on `session.harness.state`.

| state | meaning |
|-------|---------|
| `off` | the portable harness is not enabled; nothing recorded |
| `same-client` | a hand-off to another login of the same client; the harness is shared already |
| `source` | the destination is the source client; never written |
| `synced` | every component the destination supports is current, nothing dropped |
| `partial` | current, some items could not be carried (each with a reason) |
| `stale` | the destination is behind the source (`warn` policy, or a check) |
| `attention` | a managed file was hand-edited (backed up, skipped) or a component errored |
| `unsupported` | no adapter for the destination (Grok), or it is not installed |
| `blocked` | the strict policy refused the destination |
| `error` | the preparation failed; the reason is recorded |

## Land states (terminal cards)

`$LEG_HOME/sessions/<id>/land.json`, written by the board server only
(`src/land.mjs`); the runner never touches it.

| state | card line | meaning |
|-------|-----------|---------|
| `landing` | landing `<branch>` onto `<base>`… | the merge queue has the branch |
| `landed` | ✓ landed on `<base>` · `<sha>` | the base was fast-forwarded |
| `noop` | nothing to land | the branch had nothing beyond its base |
| `bounced` | ✗ bounced (`<reason>`) | a step failed and the base is untouched |
| `interrupted` | the landing was cut off | the board restarted while it was landing; press Land again |

## Share roles (more than one human)

`$LEG_HOME/share.json`, written by `leg share` (`src/share.mjs`).

| role | the terminals lane | the pipeline side | their own terminals |
|------|--------------------|-------------------|---------------------|
| `owner` | every card in full | everything | control, Land, Remove, approve or dismiss a request |
| `guest` | their own cards in full; every other card read-only, with the prompt, paths, file names, limit text, bundle and events left out | 403 | control, Land and Remove their own; **Request handoff** on anyone else's |

A request is `{ by, at, state: pending\|approved\|dismissed }` in the session's
`requests.json`; approving it sends the runner `handoff` with
`by: "<owner> for <guest>"`.

## Card statuses

Source: `src/chain.mjs` `TERMINAL` + `NON_TERMINAL`.

| status | terminal? | meaning |
|--------|-----------|---------|
| `backlog` | no | card created, not yet queued |
| `queued` | no | waiting for the scheduler to start a leg under its leases |
| `running` | no | a leg (agent/test/land station) is executing |
| `handing_off` | no | the leg ended (limit/incomplete/no_progress/stalled/failed) and Leg is writing the handoff bundle |
| `waiting_human` | no | parked at a `human` station for a button press |
| `needs_approval` | no | next chain entry has `approve: true`; parked for Approve |
| `paused` | no | human paused it; child killed, bundle written |
| `done` | yes | all pipeline stations complete |
| `failed` | yes | chain exhausted, an environment fault, or land attempts exhausted |
| `killed` | yes | killed from the board |

## Leg outcomes

Source: `src/limits.mjs` `OUTCOMES` (`classify()`'s return value).

| outcome | meaning |
|---------|---------|
| `completed` | exit 0 and `.leg/DONE` present |
| `incomplete` | exit 0 with changes but no DONE marker |
| `no_progress` | exit 0, no DONE marker, no changes |
| `limit` | an adapter-specific or generic usage-limit signal fired |
| `stalled` | the kill timer fired before the leg finished |
| `auth_failed` | an auth signal fired, or stderr says another auth source is set; not treated as a limit |
| `launch_failed` | the CLI failed to spawn, or a launch signal fired |
| `killed` | killed from the board |
| `failed` | none of the above; non-zero exit with no recognized signal |

`limit`, `incomplete`, `no_progress`, `stalled` and `failed` hand off to the
next adapter in the chain (`HANDOFF_OUTCOMES`); `auth_failed` and
`launch_failed` do not advance the chain: a human fixes the environment and
clicks Rerun (`NO_ADVANCE_OUTCOMES`).

## Station kinds

Source: `src/pipeline.mjs` `KINDS`.

| kind | meaning |
|------|---------|
| `agent` | runs the station's chain (one or more adapters) with that station's prompt |
| `human` | parks the card for a button press; no automatic work |
| `test` | runs the repo's test command; bounces the card on red |
| `land` | merge queue: rebase, test, fast-forward trunk (see Bounce reasons below); at most one, must be last |

## Event types

Source: `src/ledger.mjs` `EVENT_TYPES`, written by `ledgerAppend`/`ev()` calls
across `src/chain.mjs`, `src/orchestrator.mjs`, `src/scheduler.mjs`,
`src/land.mjs` and `src/store.mjs`.

| type | meaning |
|------|---------|
| `card_created` | a card was added |
| `leg_started` | an adapter leg started running |
| `leg_progress` | progress recorded mid-leg |
| `leg_exited` | the adapter process exited |
| `limit_detected` | a limit signal fired during a leg |
| `handoff_written` | the handoff bundle was written for the next leg |
| `leg_resumed` | a leg resumed from a bundle (pause/resume, or a bounce) |
| `station_done` | a station finished and the card advanced |
| `bounced` | a test or land failure sent the card back to `build` |
| `landed` | the land station merged the card's work onto trunk |
| `land_warning` | the land station landed without running tests (no test command found) |
| `land_retry` | trunk moved during land; one fast-forward retry |
| `blocked_by` | the scheduler could not start the card because a lease is held |
| `scheduler_started` | the scheduler process started |
| `scheduler_stopped` | the scheduler process stopped |
| `approval_needed` | the card is parked for Approve (gated leg or a PR was opened) |
| `approved` | a human clicked Approve |
| `reassigned` | a human changed the current leg's adapter/mode |
| `paused` | a human clicked Pause, or starting the next agent could repeat something outside this machine ("before repeating <station>: …") |
| `resumed` | a human clicked Resume |
| `killed` | a human clicked Kill |
| `done` | the card finished all stations |
| `failed` | the card failed (chain exhausted, land attempts exhausted, or an environment fault) |
| `error` | an unexpected error (orchestrator crash, handoff bundle write failure, land station crash) |
| `status` | a status note that doesn't fit another type (e.g. "rerun from build leg 0") |
| `harness` | the portable harness was prepared for the adapter about to run; the summary names the state, the body what was dropped |
| `harness_blocked` | the strict harness policy refused the adapter; the leg fails as `launch_failed` and does not advance |

## Card standings (`leg project show`, Projects page)

Source: `src/project.mjs` `STATES`. Where a card stands for someone picking the
project up, which is not the same as its status.

| standing | meaning |
|----------|---------|
| `verified` | Leg ran the check after the agent stopped, it passed, and the files are the ones it ran on |
| `unverified` | finished by its own account, or the files changed after the check |
| `running` | a live driver holds it |
| `claimable` | `leg project resume` may start it |
| `approval` | waits for a person |
| `paused` | paused by a person |
| `failed` | failed, and only a person reruns it |
| `uncertain` | cut off during a step with an outside effect; look before doing anything |
| `cancelled` | killed |

## Inbox statuses

Source: `src/hub/contract.mjs` `STATUS_LABELS`: `requested`, `waiting`,
`approved`, `running`, `blocked`, `conflict`, `claimed`, `completed`,
`verified`, `failed`, `denied`, `expired`, `cancelled`, `lost`, `unreadable`.
`claimed` is a completion whose own evidence does not hold. Sources are `ok`,
`stale`, `unavailable` or `unconfigured`. See [hub.md](hub.md#inbox).

## Actor types

Source: `src/ledger.mjs` (`parseActor`/`actorKey`).

| type | meaning |
|------|---------|
| `agent` | an adapter CLI acting on a leg; carries `adapter` (and optionally `model`) |
| `human` | a person acting through the board or CLI; carries `id` |
| `leg` | Leg itself (scheduler, orchestrator) acting with no human or agent behind it |

## Human actions and board buttons

Source: `src/chain.mjs` `HUMAN_ACTIONS`; board labels from
`ACTION_LABELS` in `src/board/board.js` (~line 17).

| action | board button | what it does |
|--------|--------------|--------------|
| `pause` | Pause | stop after the current leg |
| `resume` | Resume | pick up where it stopped |
| `kill` | Kill | stop the running agent; card ends as `killed` |
| `reassign` | Reassign | pick the next adapter/mode from a picker instead of the chain order |
| `handoff_now` | Hand off now | end the current leg, write the bundle, start the next adapter |
| `approve` | Approve | release a leg gated with `approve: true`, or clear a `waiting_human` station |
| `rerun` | Rerun | start the station over from the last bundle |

The board also shows a **Run** button for `enqueue` (queues a `backlog` card;
API path `run`). `enqueue` moves a card via the station machine's
`backlog`→`queued` transition and is not in `HUMAN_ACTIONS`, since it is
reached through card creation/queueing rather than `humanAction()`.

## Bounce reasons (land station)

Source: `src/mergequeue.mjs` (`bounce()` call sites, documented in the
file's own header comment).

| reason | meaning |
|--------|---------|
| `dirty-trunk` | the repo root isn't on the trunk branch, or has uncommitted changes; root is left untouched. A terminal's Land allows local changes in the checkout and bounces this way only when the fast-forward would overwrite one, naming the files |
| `rebase-conflict` | rebasing the card's branch onto trunk conflicted |
| `rebase-failed` | git refused the rebase for a reason other than a conflict (a hook, an unusable upstream); the detail carries git's own words |
| `tests-red` | the land station's own test run (no test command found → falls back per `land_warning`, otherwise `test_command`/`npm test`/`pytest`) failed |
| `trunk-moved` | trunk moved while tests ran; one fast-forward retry also failed |

Card-level `bounce_reason` is stored as `"<reason>: <detail>"`
(`src/orchestrator.mjs`); the board's status chip shows the text up to the
first colon or opening parenthesis, truncated to 24 characters. The separate
pipeline `test`
station (kind `test`, distinct from a `land` station's own internal test
step) bounces with its own free-text reason ("test red (…): …"), not one of
the four words above, it is a different failure path through the same
`bounced` event type.

## Cross-check against visible strings

Checked against `src/board/board.js`, `src/board/floor.js`,
`src/board/index.html`, `src/board/floor.html`, `bin/leg.mjs`'s usage text
and `README.md`.

- Board button labels (`ACTION_LABELS`, `WAIT_LABELS`) match README's "Board
  buttons" table word for word (Run, Approve, Pause, Resume, Hand off now,
  Reassign, Kill, Rerun).
- Board status labels (`STATUS_LABELS`) and chain-rail glyphs
  (`stateGlyph`: ✓ done, ↷ handed, ✗ failed, ● active, · pending) match the
  README's drawer description.
- Station kinds shown in the drawer (`${name} (${kind})`) and README's
  "Station kinds" list both use `agent`/`human`/`test`/`land`.
- CLI human-action verbs in `bin/leg.mjs` (`pause`, `resume`, `kill`,
  `approve`, `handoff-now`, `rerun`, `reassign`) are the same 7 words as
  `HUMAN_ACTIONS` (`found` is not one: it records an answer and moves nothing), spelled with hyphens instead of underscores on the CLI
  surface (`handoff-now` vs `handoff_now`), a deliberate, consistent
  per-surface convention, not a mismatch.
- One mismatch found: the bounce chip splits on the first colon **or**
  opening parenthesis (`src/board/board.js:325`), which the Bounce reasons
  note above now states. Nothing else needed changing in `src/board/*`.
