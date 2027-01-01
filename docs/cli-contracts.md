# CLI contracts

What Leg knows about each coding-agent CLI, where every fact came from, and
which facts were observed live on the build machine versus read from `--help`
or docs. Two contracts per CLI: the headless argv a pipeline leg spawns
(§ per CLI below), and the interactive tap `leg <agent>` reads
(§ [Interactive taps](#interactive-taps)). Evidence:
`fixtures/help/<cli>.txt` (raw `--help`, re-captured from the pinned versions
on 2026-11-25; `test/cli-help-contract.test.mjs` fails when a flag Leg passes
is missing from it), `fixtures/live/<cli>/` (one real tiny task per CLI, run
through `src/runner.mjs launch` on 2026-09-11 UTC, the evening of 2026-09-10
locally, with codex re-run on 2026-11-25; paths under the local home directory
are replaced with `~`), and the interactive checks run on 2026-09-11.

Every fact line ends with `(source: …)`. `observed-live` means the build machine
did it; `docs-only` means the CLI's own `--help` or documentation says so and
Leg has not seen it happen.

Probe task (identical for every CLI, `scripts/probe.mjs`): "Create a file named
hello-<name>.txt in the current directory containing exactly the word hi.
Then create the directory .leg if it is missing and write the file
.leg/DONE containing the single line: done. Do nothing else. Do not ask
questions."

| CLI | version | probe result | adapter |
|-----|---------|--------------|---------|
| claude | 2.1.332 | 2026-11-25: one `--max-turns 1 --model haiku` prompt on the base argv, exit 0, `subtype:"success"` (fixtures/live/claude/max-turns-probe.json); the runner task was last run 2026-09-11 on 2.1.268: exit 0, file yes, DONE yes, 20 s | `src/adapters/claude.mjs` |
| codex | codex-cli 0.154.0 | 2026-11-25 with `-m gpt-5.6-luna`: exit 0, file yes, DONE yes, 52 s (2026-09-11 on the previous pin: 28 s) | `src/adapters/codex.mjs` |
| agy | 1.5.17 | 2026-11-25, signed in: exit 0, file yes, DONE yes, 18 s on gemini-3.8-flash-low (fixtures/live/agy/run.json). Earlier the same day, signed out: exit 1 at the sign-in prompt after parsing every flag (fixtures/live/agy/signed-out-probe.json). 2026-09-11 on the previous pin: attempt 1 exit 0 but wrote to its scratch workspace; attempt 2 (`--add-dir`) exit 0, file yes, DONE yes, 41 s | `src/adapters/agy.mjs` |
| grok | 1.0.34 | exit 1, no file, no DONE: the account answered `402 Payment Required: Grok Build usage balance exhausted`, classified `limit` (re-probed 2026-09-17; the 2026-09-11 run on 0.2.51 was not logged in) | `src/adapters/grok.mjs` |

The auth-source check: the build shell carried `ANTHROPIC_API_KEY` and
`OPENAI_API_KEY` (injected by the shell profile). Every adapter's `env()` deletes
them (`src/env.mjs`). No fixture contains "another auth source"
(`grep -ril "another auth source" fixtures/live` is empty), claude's and agy's
stderr are 0 bytes, and codex's is the one stdin notice. observed-live.

### Re-check of 2026-11-25, one line per tap

At most one tiny prompt per CLI, each on its cheapest model, with a scratch
`LEG_HOME` and a scratch repo. Anything this run did not observe says docs-only.

- claude headless argv: observed-live. `-p --output-format json --permission-mode acceptEdits --max-turns 1 --model haiku "reply ok"` exited 0 with `subtype:"success"`, `num_turns:1`, `result:"ok"` (fixtures/live/claude/max-turns-probe.json).
- claude usage: observed-live. `fetchClaudeUsage()` answered 429 once, then 200 with `five_hour`, `seven_day` and `limits` among the response keys and the token not expired.
- claude wall (`StopFailure`): docs-only on 2.1.332; the 2026-09-11 capture stands.
- claude status line: observed-live that it does not run (§ claude tap, status line).
- codex headless argv: observed-live. The runner task with `-m gpt-5.6-luna` exited 0 with the file and DONE written (fixtures/live/codex/).
- codex usage: observed-live. `readCodexUsage()` returned `ok: true`, `available: true` and a `seven_day` window.
- codex wall (`usage_limit_exceeded`): docs-only on 0.154.0.
- agy headless argv: observed-live, a signed-in run to exit 0 (fixtures/live/agy/run.json) and a signed-out run up to the sign-in prompt (fixtures/live/agy/signed-out-probe.json). A live quota wall was not re-observed on this version; the wall strings are still in the binary.
- agy wall: the shipped `agy.exe` still contains `RESOURCE_EXHAUSTED`, "it resets in" and "out of quota"; a live wall is docs-only on 1.5.17.
- grok: fixtures only (`--help` and `--version` re-captured); the account balance is exhausted, so no prompt was spent.

## claude

- Version 2.1.332 (source: `claude --version`, fixtures/help/claude.version.txt).
- Binary: `~/.local/bin/claude.exe` (native exe, 211 MB); Leg resolves it
  there first, else `claude` on PATH; `LEG_CLAUDE_BIN` overrides (source: `ls
  ~/.local/bin/claude.exe`; src/adapters/claude.mjs `resolve()`).
- Windows npm install: `npm i -g @anthropic-ai/claude-code` puts only
  `claude`, `claude.cmd` and `claude.ps1` shims in the npm prefix, and a
  shell-less spawn runs none of them. The package's `bin` is
  `{"claude": "bin/claude.exe"}`, the native program its postinstall copies
  in, so when PATH has no `claude.exe` or `claude.com` Leg spawns
  `%APPDATA%\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`
  directly (source: a real global install into a scratch prefix, whose
  `bin\claude.exe --version` answered `2.1.332 (Claude Code)`; observed-live).
- Headless argv (exact, from fixtures/live/claude/cmd.txt):
  `claude.exe -p --output-format json --permission-mode acceptEdits`
  with the prompt on **stdin** (stdin: `pipe`). Optional: `--max-turns N`,
  `--resume <session-id>`, `--model <alias|name>`, `--allowedTools a,b`
  (source: `claude --help` lines for each flag except `--max-turns`, which
  `--help` does not list: code.claude.com/docs/en/cli-reference documents it
  for print mode and 2.1.332 accepted it, fixtures/live/claude/max-turns-probe.json;
  observed-live for the base argv).
- Output: ONE JSON object on stdout, printed only when the session ends
  (test/lessons.test.mjs `json-only-at-end`; observed-live: 20 s of silence
  then the object). Top-level
  keys observed: `type:"result"`, `subtype:"success"`, `is_error`,
  `stop_reason:"end_turn"`, `terminal_reason:"completed"`, `api_error_status`,
  `session_id`, `num_turns`, `result` (final text), `permission_denials` (array),
  `usage{input_tokens,output_tokens,cache_read_input_tokens,…}`, `modelUsage`,
  `total_cost_usd`, `duration_ms` (source: fixtures/live/claude/out.log).
  Leg reads `session_id`, `result`, `stop_reason`, `subtype`, `is_error`,
  `terminal_reason`, `api_error_status`, `permission_denials.length`.
- Model: with no `--model`, the account's default model answered
  (`modelUsage` names claude-fable-5-1 and claude-haiku-4-5). A chain entry
  should name `model` to control spend; Leg passes it through as `--model`
  (source: fixtures/live/claude/out.log `modelUsage`; `claude --help --model`).
- Exit codes:

  | exit | meaning | source |
  |------|---------|--------|
  | 0 | completed, JSON printed | observed-live, fixtures/live/claude/run.json |
  | non-zero | launch or fatal error; JSON may be absent | docs-only (`claude --help` does not enumerate codes; phase 4 records the fixture cases) |

- Permission modes (`--permission-mode` choices in 2.1.332): `acceptEdits`,
  `auto`, `bypassPermissions`, `manual`, `dontAsk`, `plan` (source: `claude
  --help`). Leg: default `acceptEdits`; allowed `acceptEdits`, `auto`, `plan`,
  `manual`, `dontAsk`; forbidden `bypassPermissions`,
  `--dangerously-skip-permissions`, `--allow-dangerously-skip-permissions`.
  `acceptEdits` allowed the file write headless (observed-live). The Agent tool
  is never disallowed (test/lessons.test.mjs `agent-tool-never-disallowed`).
  `--permission-prompts none` exists
  ("anything that would prompt is denied automatically") and is not passed;
  headless `-p` has no host to answer prompts anyway (source: `claude --help`).
- Resume: `--resume <session-id>` (docs-only until phase 5 exercises it);
  `--fork-session` creates a new id on resume (source: `claude --help`).
- Child-process rules: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
  `ANTHROPIC_BASE_URL`, `CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_EFFORT`,
  `CLAUDE_PLUGIN_DATA` deleted; `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0` set
  (source: src/env.mjs; the "another auth source" check above, observed-live).
- Limit signals: see § Limit signals (phase 4).

## codex

- Version codex-cli 0.154.0 (source: `codex --version`).
- Binary: npm package `@openai/codex` whose `bin/codex.js` only spawns the
  platform package's native exe. Leg spawns that exe directly:
  `~/AppData/Roaming/npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe`
  (one process to kill); falls back to `node <bin/codex.js>` via
  `resolveNpmCliEntry`, then `codex` on PATH; `LEG_CODEX_BIN` overrides
  (source: `bin/codex.js` read 2026-09-10; fixtures/live/codex/cmd.txt).
- Headless argv (exact, from cmd.txt):
  `codex.exe exec --json -s workspace-write -C <worktree> -c sandbox_workspace_write.network_access=false -o <run>/last.md "<prompt>"`.
  Prompt is the last positional argument; **stdin is `ignore`**: `codex exec`
  reads stdin whenever it is not a TTY and hangs on an open pipe ("Reading
  additional input from stdin..."; plan-time probe hung 170 s with a pipe,
  finished in 20 s with stdin closed; observed-live). `-o` writes the final
  agent message to a file (observed-live: fixtures/live/codex/last.md).
- Output: JSONL events on stdout (source: fixtures/live/codex/out.log):
  `thread.started{thread_id}`, `turn.started`, `item.started/item.completed{item{type:
  agent_message|command_execution|error, text|command|message}}`,
  `turn.completed{usage{input_tokens,cached_input_tokens,output_tokens,reasoning_output_tokens}}`.
  An `item.type:"error"` is a non-fatal notice (observed: "Skill descriptions
  were shortened…"). Leg reads `thread_id` as the session id, the last
  `agent_message` text, `turn.completed` as the stop reason, and the error
  messages.
- Exit codes:

  | exit | meaning | source |
  |------|---------|--------|
  | 0 | turn completed | observed-live, fixtures/live/codex/run.json |
  | (none) | hangs with an open stdin pipe until it is killed | observed at plan time; no artifact kept, the behaviour is pinned by test/lessons.test.mjs `codex-stdin-ignored` |
  | non-zero | launch/auth/fatal | docs-only |

- Sandbox modes (`-s`): `read-only`, `workspace-write`, `danger-full-access`
  (source: `codex exec --help`). Leg: default `workspace-write`; allowed
  `read-only`, `workspace-write`; forbidden `danger-full-access`,
  `--dangerously-bypass-approvals-and-sandbox`, `--dangerously-bypass-hook-trust`,
  `--approve-for-me` (routes approvals through automatic review), `--full-auto`
  (not present in 0.154.0 `exec --help`; kept on the forbidden list). Blast
  radius is `-C <worktree>`; network off unless the chain entry sets
  `network: true` (PROTOCOL sandbox ladder). `workspace-write` allowed the
  write headless (observed-live).
- Resume: `codex exec resume [SESSION_ID] [PROMPT]` with `--last` for the newest
  (source: `codex exec resume --help`). Leg's adapter emits
  `exec … resume <thread_id> <prompt>`; docs-only until phase 5 exercises it.
- Limit signals: see § Limit signals (phase 4).

## agy

- Version 1.5.17 (source: `agy --version`).
- Binary: `~/AppData/Local/agy/bin/agy.exe` (native); `LEG_AGY_BIN` overrides
  (source: `where agy`; src/adapters/agy.mjs).
- Headless argv (exact, from cmd.txt):
  `agy.exe -p "<working-directory preamble + prompt>" --output-format json --mode accept-edits --add-dir <worktree> --print-timeout 90m`;
  stdin `ignore`.
  - **agy does not work in the process cwd.** Attempt 1 (no `--add-dir`) exited
    0 and wrote `hello-agy.txt` under `~/.gemini/antigravity-cli/scratch/`
    (observed-live, fixtures/live/agy/attempt-1-scratch-workspace.out.log).
    Attempt 2 adds `--add-dir <worktree>` and prefixes the prompt with
    "Working directory: <worktree>"; it wrote both files in the repo
    (observed-live).
  - `--print-timeout` defaulted to 5m0s; on 1.5.17 it is optional and
    defaults to 0s, "0 waits until the turn completes". Leg still sets it from
    the kill timer in Go duration syntax so the supervisor decides what a
    runaway is (source: `agy --help`).
- Output: one JSON object: `conversation_id`, `status:"SUCCESS"`, `response`,
  `duration_seconds`, `num_turns`, `usage{input_tokens,output_tokens,thinking_tokens,cache_read_tokens,total_tokens}`
  (observed-live, fixtures/live/agy/out.log). Leg reads `conversation_id` as
  the session id, `response`, `status`. A failed run prints the same object
  with `status:"ERROR"`, an `error` string and `finished_reason:"error"`
  (observed-live 2026-11-25 on 1.5.17, fixtures/live/agy/signed-out-probe.json).
- Exit codes:

  | exit | meaning | source |
  |------|---------|--------|
  | 0 | `status: SUCCESS` | observed-live (both attempts; attempt 1 was a success in the wrong directory) |
  | 1 | not signed in: a sign-in URL on stderr, 60 s of waiting, then the `status:"ERROR"` object | observed-live 2026-11-25, fixtures/live/agy/signed-out-probe.json |
  | non-zero | other fatal errors | docs-only |

- Modes (`--mode`): `accept-edits`, `plan`, and since 1.5.17 `auto`, which Leg
  does not pass (source: `agy --help`). Leg: default
  `accept-edits`; forbidden `--dangerously-skip-permissions`. `accept-edits`
  allowed the write headless (observed-live).
- Resume: `--conversation <id>` (by id) or `--continue` (most recent) (source:
  `agy --help`; docs-only until phase 5).
- Its record of what it did:
  `~/.gemini/antigravity-cli/brain/<conversation id>/.system_generated/logs/transcript_full.jsonl`,
  one numbered step a line (observed-live, fixtures/live/agy/transcript.jsonl,
  with its texts taken out). Calls are in `tool_calls` of a `PLANNER_RESPONSE`;
  the results of step N are the `GENERIC` steps N+1, N+2 and so on. A command's
  result says "The command exited with code N."; `RUNNING` means it was left in
  the background, and an `ERROR` that starts "permission check failed" means it
  never ran. Read on 2026-12-31 over the 501 records on one machine: all 3,101
  command results lined up with their own call; 102 result lines were written
  before the line of their call; and all 50 conversations that hit the limit
  ended on an `ERROR_MESSAGE` or on a `PLANNER_RESPONSE` with no calls. So Leg
  (`src/outside.mjs`) trusts a record that ends that way with no step missing,
  and treats any other as one it cannot read.
- Limit signals: see § Limit signals (phase 4).

## grok

- Record of calls: `~/.grok/sessions/<folder>/<id>/chat_history.jsonl`. The
  result of `run_terminal_command` starts with `exit: N`. One that moved to the
  background has no such line. Read on 2026-12-31 over the 25 records on one
  machine: 55 of 60 results had the line, and the other 5 named the background.
  So Leg counts a command as finished only on `exit: 0`.
- Version grok 1.0.34 (3736acbc8658) [stable] (source: `grok --version`,
  2026-09-17, and the same answer on 2026-11-25). The 2026-09-11 sweep saw 0.2.51 on a machine with no login; every
  line below was re-read on 1.0.34, and fixtures/help/grok.txt and
  grok.version.txt were re-captured from it on 2026-11-25 (the version file
  still held the 0.2.51 answer until then). No prompt was spent on 2026-11-25:
  the account balance is exhausted.
- Binary: `~/.grok/bin/grok.exe` (native; also an npm shim on PATH);
  `LEG_GROK_BIN` overrides (source: `where grok`).
- Headless argv (from cmd.txt): `grok.exe --prompt-file <run>/prompt.txt
  --output-format json --permission-mode acceptEdits --cwd <worktree>`; stdin
  `ignore`. The file form is used whenever the runner has written a prompt file,
  because a hand-off prompt carries the whole bundle summary and Windows caps a
  command line near 32k; with none, the adapter falls back to `-p "<prompt>"`
  (source: `grok --help`, `-p, --single <PROMPT>` and `--prompt-file <PATH>`).
  `--cwd <CWD>` is passed explicitly rather than trusting the spawn's working
  directory, because grok can run against a shared leader process
  (`~/.grok/leader.sock`) and a leg must edit its own worktree.
- Output: the Claude Code result envelope. `"type":"result"`, `subtype`,
  `is_error`, `session_id`, `result`, `num_turns`, `stop_reason`, `total_cost`,
  read out of the shipped `grok.exe` on 2026-09-17 alongside the streaming
  types (`assistant`, `system`, `text`, `usage`, `end`, `error`). An error is
  the other envelope, `{"type":"error","message":…}` (observed-live,
  `fixtures/live/grok/out.log`).
- Exit codes:

  | exit | meaning | source |
  |------|---------|--------|
  | 1 | printed `{"type":"error","message":"Internal error: … API error (status 402 Payment Required): Grok Build usage balance exhausted"}` and did no work: the account had no balance left | observed-live 2026-09-17, fixtures/live/grok/out.log |
  | 0 | printed JSON with `stopReason:"Cancelled"` and did no work: the CLI was not logged in, printed a device-code prompt on stderr and gave up after ~58 s | observed-live 2026-09-11 on 0.2.51 |

  The 402 is a wall, not a failure: `fixtures/limits/grok/grok-balance-exhausted.json`
  classifies it `limit`, so the card hands off instead of stopping. None of the
  rate-limit strings the tap watched for appear in a 402, which is why an
  exhausted grok terminal used to sit there; `src/taps/grok.mjs` reads it too now.
- Permission modes: `default`, `acceptEdits`, `auto`, `dontAsk`, `plan`, and a
  bypass mode Leg never passes (source: `grok --help`). Leg: default
  `acceptEdits`; forbidden the bypass mode and `--always-approve`.
- Login: `grok login` (source: `grok --help` Commands).
- **Verdict: registered, wall path verified, success path not.** The probe
  reached the account through the real runner, so the binary resolution, the
  argv, the auth and the limit classification are all observed-live. A leg that
  completes its task has not been seen, because that needs balance on the
  account; until it is, a grok leg whose envelope does not parse is judged by
  its `.leg/DONE` marker and its diff, as every adapter is. Re-run
  `node scripts/probe.mjs --adapter grok --repo <toy>` with balance to close it.

## `leg harness` (the portable harness)

What the command reads and writes per client, each fact from the engine's
adapter source (`src/harness/vendor/agnostic-ai/engine/harness/{sources,targets}/*.cjs`,
byte for byte the Agnostic AI engine) and verified by
`test/harness-*.test.mjs` against fixture homes on 2026-09-16.

| client | read as a source | written as a destination | shim |
|---|---|---|---|
| Claude Code | `~/.claude/CLAUDE.md` (+ `@imports` inside the home), `SOUL.md`, the hooks and permissions of its settings file, the `mcpServers` of `~/.claude.json` and `~/.claude/.mcp.json` (the oauth block is never read), `agents/*.md`, `commands/*.md`, `skills/*/SKILL.md` | `~/.claude/leg-rules.md` + one `@` line appended to `CLAUDE.md`; owned hook groups and permission entries in its settings file; owned servers in `~/.claude.json`; `agents/`, `commands/`, skill links | none: the bundle is Claude's dialect |
| Codex CLI | `~/.codex/AGENTS.md`, `config.toml` (`hooks.*`, `mcp_servers.*`), `agents/*.toml`, `prompts/*.md`, `skills/`, `rules/*.rules` (per-invocation absolute-path approvals skipped; `auth.json` never read) | `AGENTS.md` (whole file, owned), `config.toml` regions `hooks` (with `[hooks.state]` trust hashes, self-tested), `skills` (duplicate disables), `mcp`; `agents/*.toml`; `prompts/*.md`; skill links; `rules/leg-harness.rules` prefix rules | none |
| Antigravity CLI | not a source | `~/.gemini/GEMINI.md` (owned), the `leg-harness` key in `~/.gemini/config/hooks.json`, `mcp_config.json` servers, `config/agents`, `config/commands`, `config/skills` links | the engine's hook shim, chained with `++` |
| Gemini CLI | not a source | `GEMINI.md`, owned hook groups in its settings file, `commands/*.toml`, `mcpServers`, skill links | shim |
| Grok CLI | no | no (reported `unsupported`) | |

Exit codes: `0` fine; `1` stale or attention (`check`, `sync`) or a doctor
failure; `2` usage; `3` not captured, no source, or consent declined
(`enable` without `--yes` and without a terminal). `--json` on `status`,
`inspect`, `sync`, `check`, `explain`, `history`, `doctor` prints the same
record the board reads.

## Interactive taps

What `leg claude|codex|agy|grok` reads while the real interactive CLI runs. Same
tagging rule: `observed-live 2026-09-11` means the build machine did it;
`docs-only` means the CLI's own source or documentation says so and Leg has
not seen it happen. Machine now: Claude Code 2.1.332, codex-cli 0.154.0,
agy 1.5.17, grok 1.0.34 (the pin in `fixtures/verified.json`); an older dated
tag was seen on the build that machine ran that day.

Shared: the agent is spawned with stdio inherited and the user's arguments
passed through (`src/attach.mjs` `spawnSpec`); the child environment is
`sanitizeEnv(process.env, { interactive: true })` plus the account's config-dir
variable and `LEG_SESSION` (source: src/attach.mjs, src/env.mjs).

### claude tap

- Attach: `claude <args> -n "leg#<short id> <repo>/<branch>" --settings <LEG_HOME>/sessions/<id>/claude-settings.json`
  (source: src/attach.mjs `spawnSpec`; src/taps/claude.mjs `writeSettings`).
  Hooks in a `--settings` file merge with the user's rather than replacing
  them; `statusLine` is the one key that replaces, so Leg keeps the user's own
  command on the session record (`user_statusline`) and its status-line hook
  runs that command with the same stdin JSON, printing its rows above Leg's
  one (source: code.claude.com/docs/en/settings, docs/en/statusline "Display
  multiple lines"; src/taps/claude.mjs `userStatusLine`, `userStatusLineText`;
  src/hook.mjs). Before 0.15.1 the user's command was read only for its
  `padding` and never run, so a build that honours a `--settings` status line
  showed Leg's row in place of the user's (reported by a baton user,
  2026-09-19). observed-live 2026-09-11: a Leg session ran with every user
  hook still firing.
- Terminal title: `-n, --name <name>` "Set a display name for this session
  (shown in the prompt box, /resume picker, and terminal title)" —
  the `-n, --name` line of fixtures/help/claude.txt. It sits in the general Options block, not
  among the flags marked "only works with --print", and two of its three
  surfaces (the prompt box, the `/resume` picker) exist only in interactive
  mode, so it is the interactive title flag. Leg passes
  `leg#<short id> <repo>/<branch>`; a `-n` or `--name` the human passed is
  never overwritten. codex, agy and grok have no such flag, so Leg writes OSC 2
  (`\x1b]2;leg#7f3a leg/main\x07`) to stdout once before the child spawns, and
  only on a TTY. **ASSUMED**: that the child does not overwrite the title once
  it starts drawing; no terminal has been read either way yet.
- Hooks written (source: src/taps/claude.mjs `settingsFor`): `SessionStart`,
  `UserPromptSubmit`, `PostToolUse` with matcher `Edit|Write|MultiEdit|NotebookEdit`,
  `Notification` with matcher
  `permission_prompt|idle_prompt|agent_needs_input|quota_auto_resume_fired`,
  `Stop`, `StopFailure`, `SessionEnd`, each
  `node <src>/hook.mjs claude-hook --session <id>` with a 20 s timeout.
  observed-live 2026-09-11 for the six that shipped then (hook.log in the
  session directory); the `Notification` entry is docs-only until a real
  permission prompt is captured.
- Waiting on a human: the `Notification` hook. It "matches on notification
  type" and, not being one of the two narrower events (FileChanged,
  StopFailure), takes `|` as its alternation separator
  (https://code.claude.com/docs/en/hooks lines 1424, 173, 165). The payload
  carries `message`, an optional `title` and `notification_type` (line 1480).
  `permission_prompt`, `idle_prompt` and `agent_needs_input` write
  `session.waiting = { type, message (verbatim, 160 chars), since }`;
  `UserPromptSubmit` and `Stop` clear it. `permission_prompt` fires only after
  the prompt has waited about six seconds and shares its timing with desktop
  notifications, so in a terminal it arrives only when the human appears to be
  away (lines 1162, 1443): "waiting on you" is late by design and must not be
  sold as instant.
- The toast: the hook prints `{"terminalSequence":"\x1b]9;<message>\x07"}`.
  Notification hooks cannot block or modify anything and their `systemMessage`
  and `continue` are discarded, but Claude Code still emits `terminalSequence`
  for them (lines 1490, 622). The field is restricted to OSC 0/1/2/9/99/777 and
  BEL, and is ignored wholesale if anything outside that rides in it (line
  608), so control bytes in the message are stripped first. OSC 9 is what
  Windows Terminal, iTerm2, ConEmu and WezTerm render (line 617). Gated on
  `preferences.notify_terminal`, default true.
- `autoContinueAtUsageLimit: false` in the same file, because Leg owns the
  hand-off (source: src/taps/claude.mjs `settingsFor`). If the human's own
  settings re-enable it, the `quota_auto_resume_fired` notification arrives
  anyway; Leg then writes `waiting = { type: 'quota_auto_resume' }` and the
  automatic hand-off stands down for that terminal (src/attach.mjs
  `handoffStoodDown`). Two waiters on one terminal is the failure to avoid.
- The model that answered: each assistant line of the transcript carries
  `message.model` (VERIFIED: 29 lines of the newest jsonl for this repo read
  `claude-fable-5-1`). The runner reads the tail of that file on the usage poll
  and says it as its alias (`fable`), so a silent fallback off Fable shows on
  the row; an id matching no alias is kept raw (src/taps/claude.mjs
  `modelFromTranscript`, `modelAlias`).
- Usage: `GET https://api.anthropic.com/api/oauth/usage`
  (`LEG_CLAUDE_USAGE_URL` overrides) with `Authorization: Bearer <accessToken>`
  from `<CLAUDE_CONFIG_DIR>/.credentials.json` key `claudeAiOauth`, and header
  `anthropic-beta: oauth-2025-04-20`; response fields `five_hour` and
  `seven_day`, each `{ utilization, resets_at }`; polled every
  `LEG_USAGE_POLL_MS` ms, default 60000 (source: src/taps/claude-usage.mjs).
  A `limits[]` array, when the response carries one, becomes the per-model
  buckets; a row's `scope.model.display_name` is joined to the alias the rest of
  Leg uses by matching a known name as a whole word, so `Fable 5.1` and
  `Claude Opus 5` are `fable` and `opus` and a name Leg does not know keeps its
  own lowercased text. A response with no `limits` key is an older endpoint
  answering: the key is omitted rather than sent as `[]`, because that is no
  information about buckets and must not erase the measured ones.
  observed-live 2026-09-11: real windows came back and were written to
  `<LEG_HOME>/usage/claude--default.json`; a seven_day window at 93 %
  raised the amber warning.
- The wall: `StopFailure` hook with `error: rate_limit` (source:
  https://code.claude.com/docs/en/hooks#stopfailure).
  **observed-live 2026-09-11** <!-- live:claude/rate_limit -->: a real
  `StopFailure` with `error: rate_limit` (a 429 `rate_limit_error`) arrived
  at 07:46:37Z and is kept, scrubbed, as
  `fixtures/live/claude/limit-rate_limit.json` (src/live-capture.mjs). The
  path can also be run live with `leg sessions simulate-limit` (the same
  payload through `src/hook.mjs`, marked `leg_simulated`, never kept as
  evidence).
- Status line, not usable on 2.1.268, 2.1.278 or 2.1.332: a custom `statusLine` command passed
  through `--settings`, and again through a project
  `.claude/settings.local.json`, was not run at all when it was tried; an
  `echo` command at both levels left the built-in status line in place while
  hooks from the same `--settings` file fired (probed again 2026-09-19 on
  2.1.278 with a screenshot of two haiku sessions, not kept; 0 of 87 session
  hook logs on this machine hold a statusline entry; note in the
  src/taps/claude-usage.mjs header, 2026-09-11). On 2026-11-25 (2.1.332) the
  status-line hook writes the line `statusline rate_limits=…` to the session's
  `hook.log` each time it runs: fed `{"rate_limits":{"five_hour":{"used_percentage":12}}}`
  by hand in a scratch `LEG_HOME`, it wrote exactly 1. Across this machine's
  81 session hook logs that line occurs 0 times, including the 4 sessions
  started after 2.1.332 was installed, which logged 16 hook events between
  them. Leg still writes the
  `statusLine` entry, which records the
  same `rate_limits.five_hour` / `seven_day` fields
  (https://code.claude.com/docs/en/statusline), so the endpoint poll becomes a
  fallback if a later build honours it.

### codex tap

- Attach: nothing injected. `codex <args>` runs as it always does, and Leg
  finds the session's rollout file afterwards (source: src/attach.mjs
  `spawnSpec`). Reason: injecting a hook makes codex show its hooks-review
  prompt on every Leg session.
- Which file: `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`, matched on
  `session_meta.payload.cwd` equal to the session's cwd with a birth time or
  mtime at or after the spawn time, five seconds of slack (source:
  src/taps/codex.mjs `findRollout`). observed-live 2026-09-11: the right
  rollout was found for a real hand-off. The file's mtime is not a content
  clock on Windows, six rollouts from that day had mtimes 7 s to 9 min
  behind their last line, so nothing depends on the two matching.
- Usage: read-only app-server `account/rateLimits/read`, polled every 60
  seconds by the board and active attach. Leg maps windows by duration,
  including 300 minutes to 5h and 10080 minutes to 7d, rather than assuming
  `primary` or `secondary` names. It sends no model turn and does not hardcode
  a quota; only explicit backend availability clears a previous wall (sources:
  `src/taps/codex.mjs`, `src/attach.mjs`, `src/server.mjs`, `src/usage.mjs`).
- The wall: `event_msg.task_complete.error` with
  `codex_error_info: "usage_limit_exceeded"` and message "You've hit your usage
  limit … try again at \<date>" (source:
  github.com/openai/codex `codex-rs/protocol/src/error.rs`
  `UsageLimitReachedError`). The event shape was read from local rollouts;
  the error itself is **observed-live 2026-09-15** <!-- live:codex/usage_limit_exceeded -->.
  A `task_complete.error` with `codex_error_info: usage_limit_exceeded` walled
  a codex leg once, but no scrubbed payload was kept, so
  `fixtures/live/codex/limit-usage_limit_exceeded.json` is still the slot for
  the first one.
- Transcript: `response_item.message` with `role: user` and
  `content[].type: input_text` for prompts; `output_text` and
  `task_complete.last_agent_message` for assistant text (source:
  src/taps/codex.mjs; observed-live 2026-09-11).
- Edited files: the `*** Add File:` / `*** Update File:` / `*** Delete File:`
  lines of an `apply_patch` payload (source: src/taps/codex.mjs; observed-live
  2026-09-11).

### agy tap

- Attach: `agy <args> --log-file <LEG_HOME>/sessions/<id>/agy.log` (source:
  src/attach.mjs `spawnSpec`). agy 1.5.17 is a closed Go binary, and Leg
  injects no hook into it.
- Usage: none. No percentage is written to any file agy owns; its own status
  line fetches a quota summary from the backend and stores nothing (source:
  src/taps/agy.mjs header).
- The wall: `RESOURCE_EXHAUSTED`, "it resets in %s", "out of quota", and
  "quota exhausted/exceeded" in the log, plus a relative reset parsed out of
  "resets in \<n>\<s|m|h|d>" (source: strings present in `agy.exe`;
  src/taps/agy.mjs `scanLog`).
  **observed-live 2026-09-16** <!-- live:agy/agy-resource-exhausted -->:
  `RESOURCE_EXHAUSTED (code 429): Individual quota reached … Resets in
  71h19m42s.` appeared in a session's `agy.log` at 08:02:42Z, `scanLog` read
  the relative reset, and the agent was walled. No payload was kept, the
  capture call in `src/attach.mjs` was added while that session's runner was
  already running, so `fixtures/live/agy/limit-agy-resource-exhausted.json`
  is still the slot for the next one.
- Prompts and conversation id: `~/.gemini/antigravity-cli/history.jsonl`, one
  `{ display, timestamp, workspace, conversationId }` per prompt (source:
  src/taps/agy.mjs `historyFile`; shape observed on disk, last written
  2026-09-09, the 2026-09-11 agy leg produced no history entry).
- One account only: agy 1.5.17 lists no config-directory override, so
  `LAYOUT.agy.env` is `null` and `accounts add agy` is refused (source:
  src/accounts.mjs).

### grok tap

- Attach: `grok <args> --debug-file <LEG_HOME>/sessions/<id>/grok.log` (source:
  src/attach.mjs `spawnSpec`).
- Usage: `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits` and
  `GET https://cli-chat-proxy.grok.com/v1/user?include=subscription` with
  `Authorization: Bearer <token>` read from `~/.grok/auth.json` (per-scope
  key map or direct object). The billing endpoint reports `creditUsagePercent`
  and `currentPeriod` (with weekly reset timestamp `end`). Polled every 60 s
  (`LEG_USAGE_POLL_MS`). Token expiry and HTTP 401 are handled gracefully
  without throwing, marking usage unknown until re-authenticated.
  (source: src/taps/grok.mjs; probe against xAI proxy).
- The wall: exact rate-limit signals cited from `xai-org/grok-build` (Rust):
  - `SamplingError::Api { status: StatusCode::TOO_MANY_REQUESTS }`
    (`crates/codegen/xai-grok-sampling-types/src/error.rs:304`)
  - `RATE_LIMITED_ERROR_CODE = -32003` and messages
    `RATE_LIMITED_USER_MESSAGE_OAUTH` ("You've hit the rate limit for your plan. Try again later.")
    and `RATE_LIMITED_USER_MESSAGE_API_KEY` ("You've hit the rate limit for your API key. Try again later.")
    (`crates/codegen/xai-grok-shell/src/sampling/error.rs:15, 18-21`)
  - Headline "Rate limited (429)" and "You've hit the rate limit for your plan"
    (`crates/codegen/xai-grok-pager/src/app/error_display.rs:263-267`)
  - `StopFailureKind::RateLimit` ("rate_limit")
    (`crates/codegen/xai-grok-hooks/src/event.rs:306-315`)
  - Free usage exhausted: `FREE_USAGE_USER_MESSAGE` and `FREE_USAGE_EXHAUSTED_ERROR_CODE`
    ("subscription:free-usage-exhausted")
    (`crates/codegen/xai-grok-shell/src/sampling/error.rs:30, 33`)
  `src/taps/grok.mjs` scans `grok.log` for these patterns and parses reset duration.
- Prompts and session id: `~/.grok/sessions/<url-encoded-cwd>/prompt_history.jsonl`,
  one `{ timestamp, session_id, prompt }` per entry (source: src/taps/grok.mjs `promptsSince`).
- Accounts: `GROK_HOME` override supported; `leg accounts add grok <name>` creates
  junctioned directories with copied `config.toml` (source: src/accounts.mjs).

### Usage store and the chooser

- `<LEG_HOME>/usage/<agent>--<account>.json`:
  `{ five_hour: {pct, resets_at}, seven_day: {…}, limited_until,
  limited_reason, source, updated_at, buckets, walls, history, extra_usage,
  facts }` (source: src/usage.mjs). The last five are the per-model half of the
  record: measured buckets, walls attributed from wording, a 24-sample ring per
  bucket, the credits block and agent-measured strings. See
  [concepts.md](concepts.md).
- Warning threshold `WARN_PCT`, default 85, from `LEG_WARN_PCT`; the warning
  is an amber card, an event, and one terminal bell (source: src/usage.mjs,
  src/attach.mjs).
- `markLimited()` takes the reset the CLI reported; failing that the soonest
  known window reset; failing that now + 5 h (source: src/usage.mjs
  `DEFAULT_LIMIT_S`).
- `candidates()` yields the other accounts of the same agent first, then the
  remaining agents in the order claude, codex, agy, wrapping, so every option
  is tried once. `chooseNext()` skips any option still walled and returns the
  walled ones sorted by reset (source: src/usage.mjs).

### Session store

`<LEG_HOME>/sessions/<id>/` holds `session.json`, `events.jsonl`,
`hook.log`, and, per agent, `claude-settings.json` or `agy.log`;
`control.json` appears only once the board has asked for a hand-off or an
end (source: src/sessions.mjs header, src/attach.mjs). Statuses and event
types are listed
in [VOCABULARY.md](VOCABULARY.md). Board routes: `GET /api/sessions`,
`GET /api/sessions/:id`, `POST /api/sessions/:id/handoff`,
`POST /api/sessions/:id/end`, `DELETE /api/sessions/:id`, with the list pushed
as the SSE `sessions` event (source: src/server.mjs, src/board/sessions.js).

`session.ahead` is the number of commits the checkout is past its upstream, or
past `head_at_start` when it tracks nothing. It is counted with `git rev-list
--count <base>..HEAD` on the runner's git poll and is `null`, never `0`, when
this is not a repository or the count could not be taken (source:
src/attach.mjs `aheadCount`). Like the dirty file list, it is owner-only:
`redactSession` drops it from another human's row.

`GET /api/sessions` also carries `cards_waiting`, so the terminals verdict can
name a waiting card without reading the pipeline board:
`{count, first: {id, title, station, since}}`, where `count` is the number
of cards in `needs_approval` or `waiting_human` and `first` is the one that has
been waiting longest (`since` is its `updated_at`), or `null` when none is. A
count alone cannot write `card 3e1c has waited on you for 12 minutes.`, which
is the sentence the field exists for (redesign C.5). It is sent to anyone who
may use cards, which is the owner and any operator; a guest has no cards and is
not sent it (source: src/server.mjs `cardsWaiting`).

A guest's own row carries no figure that was measured from this machine's
logins: `limits`, `all_out` and `usage_source` are dropped, `warning` keeps its
window and loses its percentage and its clock, a
`limit` or a `waiting` of type `reset` keeps its words and loses its
`resets_at`, and a `handoff_targets` row carries no `cost` (the word `credits`
on a `claude/fable` rung is the owner's `extra_usage` setting by another name).
A row that is available carries no reason at all, because the reserve and
`below:N` notes are advice for a human press, not a refusal. Someone else's row
is redacted further: no `limits`, and `warning` is reduced to its window
(source: src/server.mjs `redactSession`, `scrubOwnerUsage`).

### Making a card over HTTP

`POST /api/cards` takes the same body `createCard` takes from the CLI, with one
difference: `pipeline` must be a preset name (`build`, `build-land`, `factory`)
or an inline array of stations. A path to a JSON file is a CLI convenience
(`leg card add --pipeline ./my.json`) and is refused here with `400
invalid pipeline: pipeline must be one of the presets ... or a list of
stations`, naming no path and quoting no bytes: an operator may post cards and
may not read this machine, and the JSON parser's own message quotes the first
characters of whatever file it opened (source: src/cards.mjs
`allowPipelineFile`).

`chain` is a comma list (`claude,codex`) or an array of entries
(`[{adapter, model?, mode?, max_turns?}]`). The array form is what the board's
one-line entry posts, because it is the only one that can put a different model
on each leg: `[{adapter: 'claude', model: 'fable'}, {adapter: 'claude', model:
'opus'}]` is two legs on one login, which `--model claude=fable` (one model per
adapter) cannot express.

### A terminal becomes a card, and a card becomes a terminal

`POST /api/sessions/:id/end-as-card` (owner or operator; a guest is refused)
writes the terminal's hand-off bundle with `saveSessionBundle`, creates a card
whose task is the terminal's prompt plus `Continue from the bundle at <path>.`,
starts the card's chain at the rung the terminal is standing on, records
`lineage.from`, and then requests `end` on the terminal exactly as
`POST /api/sessions/:id/end` does. `201` with
`{card, bundle, carried: {files, adopted}}`. Where the card works, and when it
starts, depend on what the terminal had:

- **Its own worktree.** The card adopts it (`worktree_adopted: true`, so no
  later run cuts a second worktree on that branch) and is created in
  `backlog`, not `queued`: `end` is a request the terminal's runner reads on
  its own poll, and the scheduler ticks once a second, so queuing it at once
  would put a headless agent in the working tree the interactive one is still
  writing to. The board polls the session record and enqueues the card the
  moment it is no longer active; if the terminal is still going ten minutes
  later, the card stays in the backlog with a `blocked_by` line saying so and
  Run is left to the human. `heldByLiveTerminal` in src/scheduler.mjs refuses
  to start such a card whatever queued it.
- **No worktree of its own** (the ordinary case: a terminal cuts one only when
  a second live session shares the checkout). A checkout of its own is cut from
  the terminal's branch and the uncommitted work is carried into it before the
  terminal is asked to stop: a patch of everything git tracks
  (`git diff HEAD --binary`, applied with `git apply`) plus the bytes of every
  file it does not (`git ls-files --others --exclude-standard`, skipping Leg's
  own directories and `node_modules`). `carried.files` is how many paths moved.
  The card is queued at once, because nothing else is in that checkout.

The bundle is written first, and the uncommitted work is read before anything
is created: if either fails, nothing is created, nothing is ended, and the
terminal is left running with `409` (source: src/server.mjs).

`POST /api/cards/:id/take-over` moves the card to `paused` through the
`take_over` transition, killing the child of a running one, and answers `200`
with `{card, command}`, where `command` is `leg <agent> --resume-card <card-id>`
for the agent on the card's current leg. Every non-terminal status is paused,
not only `running`: a `queued` or `handing_off` card is in the set the
scheduler starts from, so leaving it there would launch a leg into the same
worktree the human was just handed. One `taken_over` event with the caller's
name is appended whatever the starting status, and it is in the audit trail. A
card in `done`, `failed` or `killed` is refused with `409` (source:
src/server.mjs, src/chain.mjs).

`leg <agent> --resume-card <id>` is Leg's own flag and never reaches the
agent's argv. It opens an ordinary interactive terminal in that card's
worktree, whatever directory it was run from, primed with the card's bundle as
the first prompt and with `lineage.from` naming the card. The id may be the
full card id or a unique tail of it; an ambiguous one is refused by name with
the matches listed, and an unknown one exits `3` (source: src/attach.mjs
`takeFlagValue`, `resolveCardId`, `takeOverPrompt`).

A live card's board payload carries what was measured and nothing else: `work`
`{files, insertions, deletions}` parsed from `git diff --shortstat
<trunk>..HEAD` in its worktree, `tests` `{state, at}` and `land` `{state,
reason, sha}` read from the card's own ledger. A key that could not be measured
is absent; a finished card carries none of them (source: src/server.mjs
`parseShortstat`, `cardOutcomes`, `summarize`).

### The hand-off ladder

`leg sessions handoff <id> --to <agent>[/<account>[/<model>]]` names the rung
directly. Three parts are unambiguous; with two, the second is read as an
account when the agent has one by that name, else as a model when the agent
has one by that name, else the command is refused by name rather than guessed
at (source: bin/leg.mjs `parseTarget`). `leg sessions simulate-limit <id>
--message "<text>"` drives that exact wording through the real classifier
(`src/hook.mjs` for claude, the session's own log for agy and grok), which is
how a per-model wall is reached without waiting for a real one; codex has no
Leg-owned input to simulate through and is refused by name (source:
bin/leg.mjs `simulateLimit`).

`leg ladder` (also `leg ladder ls`) prints the ladder, rung 1 first, each with
its live state (a wall and its clock, a percentage, or "no figure") and the
reason it would be skipped right now, then the spending, climb-back, reserve
and derived-order lines. `leg ladder set <n> <agent>[/<account>[/<model>]]
[--when always|below:N|walled-only]` writes rung `n` (past the end of the
ladder, it appends); `leg ladder rm <n>` removes rung `n` and refuses to
remove the last rung left; `leg ladder spend on|off` flips `may_spend`
(source: bin/leg.mjs `ladderCommand`).

Board routes: `PATCH /api/settings` (owner only) also accepts
`handoff_ladder`, `climb_back`, `may_spend`, `reserve`, `notify_terminal` and
`notify_board`. `POST /api/sessions/:id/handoff-order` accepts either
`{handoff_order}` or `{handoff_ladder}` and rewrites both on the session.
`POST /api/sessions/:id/handoff` accepts `target.model` alongside
`target.agent` and `target.account` (source: src/server.mjs).

### The terminal lifecycle

A terminal's `status` moves only along the edges below (source:
src/session-lifecycle.mjs `SESSION_EDGES`). `createSession` writes the first
`starting`. `ended` and `handed_off` have no way out; `handed_off` is never
written by this version and is kept so an older record still reads. A
same-status write is not a transition. `actor` is who makes the move: a human
on the board or the CLI (`user`), the agent's own signal (`agent`), the
board's usage poller (`cron`), or the runner (`system`).

| from | to | actor | note |
|------|----|-------|------|
| `starting` | `running` | agent | claude SessionStart/Stop hooks (taps/claude.mjs); agy/grok first prompt (attach.mjs tick) |
| `starting` | `running` | system | a non-claude first leg starts running (attach.mjs runLeg) |
| `starting` | `warning` | agent | agy/grok first prompt and the warning threshold in the same tick (attach.mjs) |
| `starting` | `limit` | agent | claude StopFailure (taps/claude.mjs); codex/agy/grok wall in the tick (attach.mjs) |
| `starting` | `limit` | cron | codex reports ordinary usage unavailable (usage-poll.mjs) |
| `starting` | `handing_off` | user | Hand off now or Approve, written by the runner (attach.mjs tick) |
| `starting` | `ended` | user | End (attach.mjs tick, then the final write) |
| `starting` | `ended` | system | the spawn throws, or the agent exits (attach.mjs) |
| `starting` | `lost` | system | the runner pid is gone (sessions.mjs reapLost) |
| `running` | `warning` | agent | a usage window crossed the warning threshold (taps/claude.mjs status line, attach.mjs tick) |
| `running` | `limit` | agent | claude StopFailure; codex/agy/grok wall in the tick |
| `running` | `limit` | cron | codex reports ordinary usage unavailable (usage-poll.mjs) |
| `running` | `handing_off` | user | Hand off now or Approve (attach.mjs tick) |
| `running` | `ended` | user | End |
| `running` | `ended` | system | the agent exits (attach.mjs final write) |
| `running` | `lost` | system | reapLost |
| `warning` | `running` | agent | the window dropped back under the threshold (taps/claude.mjs status line) |
| `warning` | `limit` | agent | claude StopFailure; codex/agy/grok wall in the tick |
| `warning` | `limit` | cron | codex reports ordinary usage unavailable (usage-poll.mjs) |
| `warning` | `handing_off` | user | Hand off now or Approve (attach.mjs tick) |
| `warning` | `ended` | user | End |
| `warning` | `ended` | system | the agent exits (attach.mjs final write) |
| `warning` | `lost` | system | reapLost |
| `limit` | `handing_off` | system | the next option is claimed (attach.mjs claimHandoffChoice) |
| `limit` | `handing_off` | user | Hand off now while claude stood down at its own limit (attach.mjs tick) |
| `limit` | `waiting` | system | every option is out (attach.mjs all-out wait), or a step outside has no confirmed result (attach.mjs askOutside) |
| `limit` | `ended` | user | End |
| `limit` | `ended` | system | LEG_NO_HANDOFF=1, or a stood-down claude exits (attach.mjs final write) |
| `limit` | `lost` | system | reapLost |
| `handing_off` | `starting` | system | the next leg starts, claude (attach.mjs runLeg) |
| `handing_off` | `running` | system | the next leg starts, codex/agy/grok (attach.mjs runLeg) |
| `handing_off` | `waiting` | system | no destination is open after a board request (attach.mjs all-out wait), or a step outside has no confirmed result (attach.mjs askOutside) |
| `handing_off` | `ended` | system | the next spawn throws, the strict harness refuses every destination (exit 5), or the 12-leg cap (exit 3) |
| `handing_off` | `ended` | user | End, honored at the leg boundary before the next leg starts (attach.mjs legBoundary) |
| `handing_off` | `lost` | system | reapLost |
| `waiting` | `handing_off` | system | the first reset arrived, or a person said what happened outside, and the next option is claimed (attach.mjs claimHandoffChoice) |
| `waiting` | `ended` | user | End or Ctrl-C during the countdown or the question (attach.mjs, exit 3) |
| `waiting` | `ended` | system | the runner exits (attach.mjs final write) |
| `waiting` | `lost` | system | reapLost |
| `lost` | `ended` | system | a runner the board reaped as lost exits after all (attach.mjs final write) |

Every status write in src/ goes through `updateSession(id, patch, { onIllegal })`,
which checks the move inside `.session.lock` against the record as it is
then: `'skip'` writes nothing, `'drop_status'` writes everything but the
status. Neither throws, and a refused write's event is recorded as one
`transition_refused` line instead. So a stale tick cannot put `warning`
over a `limit` a hook wrote, the poller cannot put `limit` over
`waiting`, and `reapLost` cannot mark an `ended` record `lost`.

What a human may do is `actions` on every `GET /api/sessions` row, and
`actions` plus `allowed_next` (`nextStates(status)`) beside the record on
`GET /api/sessions/:id`, `leg sessions show <id>` and each record of
`leg sessions ls --json`. The verbs: `handoff` and `approve_request`
(`starting`, `running`, `warning`, `limit`), `end` (every active
status), `end_as_card` (active, except `handing_off`: the runner is saving
its own bundle then), `edit_order` (active, except `handing_off`), and
`remove` (not active). The board draws Hand off now, the Hand off now to
picker, Approve, End, End and keep going as a card, the ladder editor and
Remove from them.

`POST /api/sessions/:id/handoff`, `/end`, `/end-as-card` and
`/requests/<name>/approve` refuse a verb that is not in `actions` with 409:

```json
{ "error": "session s-x is handing off: Hand off now is not available now (it can: end)",
  "code": "illegal_transition", "current": "handing_off", "requested": "handing_off",
  "allowed": ["ended"], "actions": ["end"] }
```

`error` stays the sentence the board prints, and for a terminal that is not
active it is still `session <id> is not active`. `allowed` is where a human
may move it from here. The `handoff-order` 409 keeps its sentence and gains
`current` and `actions`. `leg sessions handoff|end <id>` print the same
sentence on stderr and exit 3, and `leg sessions simulate-limit <id>` on a
terminal that cannot move to `limit` exits 3 with `session <id> is already
<status>` (source: bin/leg.mjs).

The hand-off window: End pressed while a terminal is handing off is honored at
the leg boundary, before the next agent starts, with exit 0 and the line `end
requested during the hand-off; the next leg was not started`. Hand off now and
Approve are refused while `handing_off` and `waiting`; one that raced in is
dropped at the boundary with `a hand-off requested during the hand-off was
dropped` (source: src/attach.mjs `legBoundary`).

### GET /api/models

The models this machine can start each agent on, so a rung and a card can name
one. Owner and operator only; a guest gets the same 403 `/api/adapters` and
`/api/presets` give, because picking a model is spending the owner's plan
(source: src/server.mjs, src/models.mjs).

```json
{
  "models": {
    "claude": [{ "id": "fable", "label": "Claude Fable", "default": false }],
    "codex":  [{ "id": "gpt-6-astra", "label": "GPT-6-Astra", "default": true }],
    "agy":    [{ "id": "gemini-3.8-flash-high", "label": "Gemini 3.8 Flash (High)", "default": false }],
    "grok":   [{ "id": "grok-4.6", "label": "grok-4.6", "default": true }]
  },
  "observed_at": "2026-09-18T14:37:01.577Z"
}
```

Where each list comes from, all observed live on 2026-09-18 and captured under
`fixtures/models/`:

| agent | source | today's ids | default |
|-------|--------|-------------|---------|
| claude | `MODEL_ALIASES.claude` in src/buckets.mjs; four aliases Claude Code resolves itself, not service-side ids | `fable`, `opus`, `sonnet`, `haiku` | none: a bare `claude` picks for itself, and naming one would be Leg making a choice nobody made |
| codex | `<CODEX_HOME>/models_cache.json`, `models[]` where `visibility` is `"list"` (`"hide"` covers `gpt-reserve` and `codex-auto-review`) | `gpt-6-astra`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5` | the top-level `model = "..."` in `<CODEX_HOME>/config.toml`, never a `[profiles.x]` one |
| agy | `agy models`, one `id<TAB>label` per line after a `Fetching available models...` line | 14, from `gemini-3.8-flash-high` to `gpt-oss-120b-medium`, including `claude-opus-4-6-thinking` | agy publishes none |
| grok | `grok models`, `  * id (default)` / `  - id` bullets under a `Default model: X` line; it lists them even when it is not logged in | `grok-4.6`, `grok-4.5` | `grok-4.6` |

`agy` and `grok` each cost a process, so their answers are cached in
`<LEG_HOME>/models/<agent>.json` for an hour with a 20s probe timeout. A request
never waits on one: the cached list is served and the refresh runs behind the
answer. A probe that fails leaves the cache exactly as it was.

An id from any of these lists may go on a ladder rung's `model` and on a card's
chain entry, and reaches the CLI through `modelFlagFor` in src/buckets.mjs
(`claude --model`, `agy --model`, `codex -m`, `grok -m`). Rung validation is by
SHAPE for every agent (`/^[a-z0-9][a-z0-9._:-]{0,63}$/`, so a flag or a path can
never become an argv element) and by MEMBERSHIP for claude alone, whose list is
closed; the other three catalogs are live and the CLI itself is the authority on
its own.

### History index

`<LEG_HOME>/history/index.json` is the one file `leg history` writes: per
provider, per transcript, size, mtime and a small scrubbed record (source:
src/history/index.mjs). What each provider reads from its CLI's own store,
with the observed file and field names, is the header of each
`src/history/providers/<name>.mjs`; the support matrix and the resume
commands quoted from each CLI's `--help` (observed-live 2026-09-16: `claude
--resume <id>`, `codex resume <id>`, `grok --resume <id>`, `agy --conversation
<id>`; copilot has none Leg has verified) are in [history.md](history.md).
Board routes, owner only: `GET /api/history`, `GET /api/history/:id`,
`GET /api/history/providers`, `POST /api/history/refresh`,
`GET /api/worktrees` (source: src/server.mjs, src/board/history.js).

## Limit signals

Recorded in `fixtures/limits/<group>/<id>.json` and classified by
`src/limits.mjs` (`classify()`); the runner writes the outcome into
`run.json.outcome` with the matched `signal`. Every `limit` row below is
still **docs-only**: its text comes from the CLI's own documentation or
source, cited in "produced by". Real limits from all three agents were seen
on 2026-09-11, but only the claude payload was kept as evidence
(`fixtures/live/claude/limit-rate_limit.json`); the codex and agy ones went
to the session ledger, not to `fixtures/limits/`. The observed-live rows are
the non-limit cases the probes actually hit and the detector must never
mistake for a limit.

Outcome precedence (`src/limits.mjs`): spawn error → `launch_failed`; stderr
"another auth source is set" or an `auth` fixture → `auth_failed` (wins over
any limit text, even with exit 0); killed from the board → `killed`; kill timer
→ `stalled`; exit 0 + `.leg/DONE` → `completed`; adapter-specific then
generic `limit` fixture → `limit`; `launch` fixture → `launch_failed`; exit 0 +
changes, no DONE → `incomplete`; exit 0, nothing changed → `no_progress`;
non-zero exit → `failed`. Every outcome except `completed`, `auth_failed` and
`killed` asks the chain to hand off.

<!-- limits-table:start -->
Generated by `node scripts/limits-table.mjs` from 24 fixtures (6 observed-live, 18 docs-only). Classification `limit` hands the card to the next agent as a usage limit; `auth` is a failed launch (never a limit); `launch` is a failed launch that the next agent may still try; `budget` is a turn or spend cap set by Leg itself; `info` must never classify as a limit.

| id | adapter | class | where | source | text (excerpt) | produced by |
|----|---------|-------|-------|--------|----------------|-------------|
| agy-resource-exhausted | agy | limit | any | **docs-only** | resource-exhausted | `agy changelog` ("Fixed personal accounts hitting a resource-exhausted error at startup"); agy --help documents no limit wording; falls back to the generic matchers |
| claude-budget-limit | claude | budget | any | **docs-only** | Budget limit reached | https://code.claude.com/docs/en/cli-reference (--max-budget-usd) |
| claude-fable-limit | claude | limit | any | **observed-live** | You've reached your Fable limit. Run /usage-credits to continue or switch models with /mod | fixtures/live/claude/limit-rate_limit.json: StopFailure error rate_limit, last_assistant_message on the real run, 2026-09-11 (a per-model wall: the account's session and weekly windows were open) |
| claude-max-turns | claude | budget | stdout | **observed-live** | {"type":"result","subtype":"error_max_turns","is_error":true,"stop_reason":"tool_use","ter | fixtures/real-run/leg1/out.log: `claude -p --max-turns 2` on the real run, 2026-09-10 (docs: https://code.claude.com/docs/en/cli-reference --max-turns "Exits with an error when the limit is reached") |
| claude-model-limit | claude | limit | any | **docs-only** | You’ve hit your Opus limit | https://code.claude.com/docs/en/costs ("You’ve hit your Opus limit" / "You’ve hit your Sonnet limit") |
| claude-session-limit | claude | limit | any | **docs-only** | You’ve hit your session limit | https://code.claude.com/docs/en/costs (section: When a developer asks about a limit) |
| claude-weekly-limit | claude | limit | any | **docs-only** | You’ve hit your weekly limit | https://code.claude.com/docs/en/costs (section: When a developer asks about a limit) |
| codex-quota-exceeded | codex | limit | any | **docs-only** | quota exceeded | github.com/openai/codex codex-rs/response-debug-context/src/lib.rs (ApiError::QuotaExceeded => "quota exceeded") |
| codex-rate-limit-exceeded | codex | limit | any | **docs-only** | rate limit exceeded:  | github.com/openai/codex codex-rs/codex-api/src/error.rs (#[error("rate limit exceeded: {message}")]) |
| codex-skills-notice | codex | info | stdout | **observed-live** | Skill descriptions were shortened to fit the skills context budget. Codex can still see ev | fixtures/live/codex/out.log (item.completed, item.type=error) from scripts/probe.mjs --adapter codex, 2026-09-10 |
| codex-usage-limit-reached | codex | limit | any | **docs-only** | Usage limit reached. You've reached your usage limit. Increase your limits to continue | github.com/openai/codex codex-rs/tui/src/chatwidget/turn_runtime.rs (WorkspaceOwnerUsageLimitReached) |
| codex-usage-limit | codex | limit | any | **docs-only** | You’ve hit your usage limit for {limit_name}. Switch to another model now, | github.com/openai/codex codex-rs/protocol/src/error.rs (gh search code "usage limit" --repo openai/codex, 2026-09-10) |
| generic-429 | * | limit | any | **docs-only** | 429 Too Many Requests | generic HTTP matcher (429 Too Many Requests); lowest priority |
| generic-overloaded | * | limit | any | **docs-only** | overloaded_error | generic matcher (Anthropic API 529 overloaded_error); lowest priority |
| generic-quota | * | limit | any | **docs-only** | quota | generic matcher; lowest priority |
| generic-rate-limit | * | limit | any | **docs-only** | rate limit | generic matcher; lowest priority |
| generic-resource-exhausted | * | limit | any | **docs-only** | RESOURCE_EXHAUSTED | generic matcher (gRPC RESOURCE_EXHAUSTED); lowest priority |
| generic-usage-limit | * | limit | any | **docs-only** | usage limit | generic matcher; lowest priority |
| grok-balance-exhausted | grok | limit | any | **observed-live** | API error (status 402 Payment Required): Grok Build usage balance exhausted | grok 1.0.34 -p --output-format json on an account with no balance left, 2026-09-17: stdout {"type":"error","message":"Internal error: {   \"message\": \"API error (status 402 Payment Required): Grok Build usage balance exhausted\",   \"http_status\": 402 }"}, exit 1 |
| grok-not-logged-in | grok | auth | stderr | **observed-live** | To sign in, open this URL in your browser:    https://accounts.x.ai/oauth2/device?user_cod | fixtures/live/grok/err.log from scripts/probe.mjs --adapter grok, 2026-09-10 (stdout JSON stopReason: Cancelled, exit 0) |
| grok-rate-limit | grok | limit | any | **docs-only** | You've hit the rate limit for your plan. Try again later. | crates/codegen/xai-grok-shell/src/sampling/error.rs:18 (RATE_LIMITED_USER_MESSAGE_OAUTH: "You've hit the rate limit for your plan. Try again later.") |
| auth-source-set | * | auth | stderr | **docs-only** | another auth source is set | project brief (Wes, 2026-09-10): stderr saying "another auth source is set" counts as a failed launch; wording not yet observed live |
| compile-error | * | info | stderr | **docs-only** | SyntaxError: Unexpected token )     at compileSourceTextModule (node:internal/modules/esm/ | synthetic negative fixture (a crashed agent is not a limit) |
| empty-stdout-exit-0 | * | info | stdout | **observed-live** |  | fixtures/live/grok (exit 0, no work): silence is not a limit |
<!-- limits-table:end -->

## Runner facts that apply to every CLI (observed-live in phase 2/3 tests)

- The supervisor is detached (`detached: true, windowsHide: true`) and survives
  the launcher; `run.json` moves `launching → running → exited|killed|failed`.
- Kill is `taskkill /PID <pid> /T /F` on Windows with one verify-retry
  (`LEG_TIMERS_MS=notify,kill,verify`, default 30 min / 90 min / 30 s).
- No adapter ever sets `shell: true`; every spawn is `spawn(bin, argv)` with a
  native exe or `node <entry.js>` (test/lessons.test.mjs `no-shell-spawn`).
- A chain entry naming a forbidden mode or flag makes `argv()` throw
  `forbidden flag: …`; the supervisor records the refusal and exits 13 without
  spawning (test/adapters.test.mjs, test/runner.test.mjs).
