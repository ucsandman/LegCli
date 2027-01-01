# Inbox, projects, health and the desktop window

Three pages beside the board, over the same local server. They answer three
questions: what needs me, what is going on in each project, and are the systems
my agents depend on working.

Leg is the front door here, not a replacement. Each system keeps its own state
and its own rules. Leg reads them, shows one list, and sends you to the owner
when there is something to decide.

```
leg desktop [inbox|projects|health|floor]   the board in a window of its own
leg open                                    the board in your browser
leg hub                                     which systems Leg reads, and how each answered
leg project ls | show <id> | resume <id>    a project from its id alone
```

## See it without connecting anything

```
node scripts/demo-lifecycle.mjs             then open http://127.0.0.1:4863/inbox
node scripts/demo-lifecycle.mjs --window    the same, in the desktop window
```

Fake agents, a stand-in DashClaw and made-up projects in one temp folder. No
model is called, and every page carries a "Demo data" banner. Ctrl-C stops it
and deletes the folder.

## Inbox

One row per thing, whatever number of systems mention it: your terminals and
cards, pending DashClaw approvals, and handoffs between agents. Three groups:
**Needs you**, **In progress**, **Finished**.

The status words are kept apart on purpose:

| word on the page | what is known |
|------------------|---------------|
| asks for approval | someone asked; nobody has answered |
| approved, not started | a person said yes; nothing has run |
| running | a live process |
| completed, not checked | the agent says so, and nothing contradicts it |
| completed, checked by Leg | Leg ran the check after the agent stopped, it passed, and the files are still the ones it ran on. For something that landed: it passed on that commit before it landed |
| says done, evidence does not hold | a completion was recorded, and its own evidence disagrees: a red test, no commit, the wrong baseline, no approval |
| two agents overlap | two live terminals share a checkout, or changed the same file |
| failed, denied, expired, cancelled, lost | as the owning system recorded it |

**What you can approve here.** Only Leg's own cards. The button says what it
will start, and it is bound to the card and the files in its checkout as the
page showed them: if either changed in between, the click is refused and nothing
moves. A DashClaw approval always opens DashClaw, which checks who may approve.

**An empty inbox says what it read**, including which DashClaw. A source that
stopped answering is named, and its last rows stay with the time they were
true. Leg never shows a source it could not read as quiet.

## Projects

One section per checkout: live terminals with their agent, model, branch and
files changed, cards by standing, worktrees with uncommitted changes, the last
landing and whether its tests ran, and the capacity of each login with its
reset time. Terminals that can undo each other's work are called out first.

Each project has an id, such as `my-app-1a2b3c4d`, made from its path. A new
session that knows only that id can pick the work up:

```
leg project show my-app-1a2b3c4d      what is checked, only claimed, blocked or missing
leg project resume my-app-1a2b3c4d    start what may be started, and nothing else
```

`resume` never approves, reruns a failure, resumes a paused card, or repeats a
step whose outside effect is unknown. Those are listed with the reason.

## Health

Each connected system, where it is read from, how much of it was read, and
when. For the Agnostic AI harness: version, clients out of step, and the last
doctor result, guard probes and learning run with when each happened. A result
that looked at nothing is shown as no result.

## Connecting a system

Nothing is read until you name it. Folders can be connected on the Health page
or in a terminal; DashClaw only in a terminal, because its key goes with the
address.

```
leg hub connect agent-comms <folder>
leg hub connect agnostic <folder>
leg hub connect declick
leg hub connect dashclaw https://your-dashclaw.example.com
leg hub disconnect <source>
```

| system | what Leg reads | what Leg never does |
|--------|----------------|---------------------|
| DashClaw | pending approvals over its API, at most once a minute while a page is open | approve, deny, or send the key anywhere but that address |
| agent-comms | the handoff logs | send, claim, approve, or run its command-line tool |
| Agnostic AI | its version and the result files its own jobs wrote | run the doctor or a sync, because a full run can write in that checkout |
| declick | names, verb counts and which verb last failed | run a tool, or show a tool's address or error text |

The choice is saved in `hub.json` under `LEG_HOME`. No key is stored: set
`LEG_HUB_DASHCLAW_KEY` where you start the board. `DASHCLAW_URL` and
`DASHCLAW_API_KEY` are deliberately ignored here, because a machine can carry
several DashClaws and the wrong one looks like an empty inbox. The key is taken
out of the environment of every agent and test command Leg starts.

Reading DashClaw's pending list also lets DashClaw expire overdue requests, the
same as opening its Approvals page does.

## The desktop window

`leg desktop` opens an installed Edge or Chrome in app mode on the board that is
already running, with its own profile folder under `LEG_HOME`. Nothing is
bundled, installed or updated, there is no bridge between the page and your
machine beyond the board's own API, and the board still listens on
`127.0.0.1` only. Closing the window leaves the board and your agents running.
Without Edge or Chrome it opens your usual browser. `LEG_DESKTOP_BROWSER` names
another Chromium browser.

It is a development preview. There is no installer, tray icon, file
association or automatic start.

## How it fits together

```
 Leg terminals and cards   DashClaw   agent-comms   Agnostic AI   declick
          |                   |            |             |           |
          +------ one small read-only adapter each (src/hub/adapters) +
                                     |
                src/hub/inbox.mjs: cache, dedupe, join, arrange
                src/hub/projects.mjs: group by checkout, conflicts
                                     |
              src/server.mjs: owner-only routes on 127.0.0.1
                                     |
         src/board/hub.html, hub.js, nav.js: in a browser or leg desktop
```

| route | does |
|-------|------|
| `GET /api/inbox` | the list, with the state of every source |
| `POST /api/inbox/approve` `{id, revision}` | approve one Leg card, if it is still that revision |
| `POST /api/inbox/found` `{id, revision, happened, evidence}` | record what a person saw outside, for the question that was on screen |
| `GET /api/projects` | the projects |
| `GET /api/hub` | the sources and their health |
| `POST`, `DELETE /api/hub/sources` `{id, path}` | connect or disconnect a folder |

On a shared board all of them are the owner's alone, and a page on another site
cannot call them.

### The adapter contract, version 1

An adapter is an object with `id`, `label`, `contract: 1`, `ttlMs`, `reads`,
`capabilities`, `where(cfg)` and `read(cfg, {now})`. `read` returns
`{events, complete, volume: {read, total}, note, health, stale}` or throws a
`SourceError` with a sentence a person can act on. An adapter on another
contract version is refused, not guessed at. So is a handoff or declick
manifest whose own version Leg does not know. `src/hub/contract.mjs` holds the
event shape and the status words.

## Known gaps

- "Checked by Leg" means the repository's own test command passed in the
  agent's checkout. An agent that weakens the tests can still get a green.
  Files git ignores are not part of what was checked, and a suite that changes
  files is never tied to a version. Nor is a checkout with uncommitted edits
  inside a submodule. A change shows on the page within about half a minute.
- The record itself is files in your user folder. An agent with a full shell can
  write there, so "checked" protects against mistakes, not against an agent that
  sets out to forge it.
- Recovery from a project id is tested with a scripted process and fake
  agents. What a real model does with the same record has not been measured;
  see [arena-plan.md](arena-plan.md).
- Leg sorts commands by name, verb and flags. Each of the four reviews found
  spellings it misread, and those are fixed and tested. Since the fourth, what
  Leg does not know waits, so what can slip through is a command on its list of
  harmless ones that is not: tests that post somewhere, or a build that uploads.
  In a count over 162 short conversations on one machine, 75 ran a command Leg
  could not judge and no change it knew: a card like that waits for you when its
  step has to run again. Write `network: false` on a step that stays on this machine
  to take it out of that. Leg does not check that you are right.
- A step that finished and whose record cannot be read is taken as local unless
  it has `network: true`.
- Claude Code, Codex, Grok and agy leave a record Leg can read. An agent of your
  own does not: its card always waits for you when it stops early, and its
  terminal hands off with a warning to the next agent. The warning is advice: if
  that agent's own settings allow a command without asking, nothing stops it.
- agy writes its record a little late, so Leg trusts one only when it ends at
  rest and has no step missing. That is how every limit seen so far ended. An
  agy killed in the middle of a step counts as an agent Leg cannot read, and so
  does one whose helper agents did the work.
- Your answer to "did it happen?" is taken as you give it. Leg checks the
  destination itself only for pull requests and DashClaw records.
- A card's claim is tied to a process id, and so is an agent Leg lost track of.
  If the system reuses that id for another program, the card stays held until
  that program exits. Nothing is repeated meanwhile.
- On macOS and Linux, Kill stops the agent and not a program it had started. Such
  a program can still finish what it was doing. A command Leg knows then waits for
  you, because its result is missing from the record.
- Claims, leases and duplicate receipts between agents are enforced and tested
  in agent-comms. Leg shows what its log says.
- The DashClaw adapter is tested against a local stand-in. Against a live one,
  only its refusals were seen (2026-12-31): a missing and an unknown key both
  show as unavailable, with the reason. DashClaw issues `admin` and `member`
  keys and no read-only one, so the full check waits for your choice of key:
  `node scripts/hub-live-check.mjs <https://your-dashclaw> --role member`. It
  sends GET requests only and prints counts.
- The desktop window has been opened on Windows 11 with Edge. macOS and Linux
  paths are written and untested.
