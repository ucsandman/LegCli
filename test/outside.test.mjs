// Nothing that may already have happened outside this machine is done again by
// itself. Every way a card's agent can be started a second time is here: a
// usage limit, an early stop, a crash, a failed test, and each button a person
// has. Fake agents and stub destinations only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asUser, initRepo, makeHome, testEnv, ROOT } from './helpers.mjs'

const HOME = makeHome()
process.env.LEG_HOME = HOME
process.env.BATON_HOME = HOME
process.env.LEG_QUIET = '1'
process.env.LEG_POLL_MS = '100'
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'claude-home-'))

const { commandKind, callsIn, lookFirst, outsideOf, recordFound, toolKind } = await import('../src/outside.mjs')
const { createCard } = await import('../src/cards.mjs')
const { humanAction, runCard } = await import('../src/orchestrator.mjs')
const { cardDir, ledgerUpdate, readCard, readEvents, readRuns } = await import('../src/store.mjs')
const { updateRun } = await import('../src/runner.mjs')
const { standing } = await import('../src/project.mjs')
const { answerFound, approveCard, StaleApproval } = await import('../src/hub/inbox.mjs')
const { legEvents } = await import('../src/hub/adapters/leg.mjs')
const { clearPrAttempt, openPr, readPrAttempt } = await import('../src/stations/pr.mjs')
const { actionForEvent } = await import('../src/sync/dashclaw.mjs')
const { getSessionRecordPath } = await import('../src/outside.mjs')
const { default: claude } = await import('../src/adapters/claude.mjs')

const WES = { type: 'human', id: 'wes' }
const repo = initRepo('outside-')
const build = (...chain) => [{ name: 'build', kind: 'agent', chain }]
const NET = (mode, extra = {}) => ({ adapter: 'fake-claude', network: true, fakeMode: mode, ...extra })
let n = 0
async function card(pipeline, flags = {}) {
  const slug = `o${++n}`
  return (await createCard({ task: slug, repo, slug, chain: 'fake-claude', pipeline, leases: [`docs/${slug}.md`], queue: true, ...flags })).card_id
}
const launched = (id) => readRuns(id).length
const SEEN = { happened: 'yes', evidence: 'https://example.invalid/post/1 shows it once' }

// ---- what a call can do -------------------------------------------------------
test('a command is judged by what it does outside, through wrappers, chains and quotes', () => {
  const is = (kind, ...cmds) => { for (const c of cmds) assert.equal(commandKind(c), kind, c) }
  is('write', 'gh pr create --title x', 'npm publish', 'git push --force', 'git push -f origin main', 'git push origin +main', 'git push origin :old', 'git push --delete origin old',
    'curl -X POST https://api.example.com/x', 'curl -sXPOST https://a.example.com', 'curl -d a=1 https://a.example.com', 'curl --json {} https://a.example.com',
    'Invoke-RestMethod https://a.example.com -Method Post -Body $b', 'ssh host uptime', 'vercel', 'vercel --prod', 'kubectl apply -f x.yml', 'aws s3 cp a s3://b', 'docker push a/b',
    'gh api repos/a/b/issues -f title=x', 'gh release create v1', 'gh run rerun 5', 'npm run deploy', 'make release', './scripts/publish.sh', 'psql "$DATABASE_URL" -c "delete from a"',
    'cd x && npm test && npm publish', 'bash -lc "git fetch && gh pr merge 4"', '"C:\\Program Files\\PowerShell\\pwsh.exe" -Command "gh issue create -t a"', 'FOO=1 sudo npm publish',
    'echo "$(gh pr create)"', 'npm test; curl -X DELETE https://a.example.com', 'timeout 60 gh pr comment 4 -b hi', 'node -e "fetch(u,{method:\'POST\'})"', 'python - <<EOF\nrequests.post(u)\nEOF', 'bash <<EOF\nnpm publish\nEOF')
  is('read', 'curl -s https://a.example.com', 'gh pr view 4', 'gh run list', 'gh api repos/a/b', 'git fetch origin', 'npm view leg version', 'npm ci', 'kubectl get pods', 'aws s3 ls', 'terraform plan', 'gh pr create --help')
  is('repeatable', 'git push', 'git push origin main', 'git push -u origin feature')
  is('local', 'ls -la', 'npm test', 'npm run lint', 'git commit -m "gh pr create; npm publish"', 'echo "npm publish"', 'rg "curl -X POST" src', 'git status && git diff', 'node --test test/a.test.mjs',
    'cat > notes.md <<EOF\nnpm publish\nEOF', 'curl -X POST http://127.0.0.1:4747/api', 'mkdir -p a && touch a/b', 'sed -n 1,20p a.js 2>&1 | head -5')
  is('unknown', 'node sync.js', 'some-tool --go', 'docker run x')
  assert.equal(toolKind('Edit', {}), 'local')
  assert.equal(toolKind('WebFetch', {}), 'read')
  assert.equal(toolKind('mcp__tracker__get_issue', {}), 'read')
  assert.equal(toolKind('mcp__tracker__create_issue', {}), 'write')
  assert.equal(toolKind('mcp__tracker__get_and_update_issue', {}), 'write')
  assert.equal(toolKind('SomethingNew', {}), 'write', 'a tool Leg does not know is not assumed harmless')
})

const use = (id, name, input) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-31T10:00:00Z', message: { content: [{ type: 'tool_use', id, name, input }] } })
const result = (id, content = 'ok', is_error) => JSON.stringify({ type: 'user', timestamp: '2026-12-31T10:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...(is_error ? { is_error } : {}) }] } })

test('a claude record says which outside calls finished, which did not, and which never ran', () => {
  const text = [
    use('a', 'Bash', { command: 'npm publish' }), result('a'),
    use('b', 'Bash', { command: 'gh pr create' }), result('b', 'Exit code 1\nconnection reset', true),
    use('c', 'Bash', { command: 'gh issue create' }), result('c', "The user doesn't want to proceed with this tool use. The tool use was rejected", true),
    use('d', 'Bash', { command: 'vercel --prod', run_in_background: true }), result('d', 'Command running in background with ID: x'),
    use('e', 'mcp__mail__send_message', {}),
    // a long conversation is compacted by writing old calls again, after their results
    use('a', 'Bash', { command: 'npm publish' }),
  ].join('\n')
  const calls = callsIn('claude', text).filter((c) => c.kind === 'write')
  assert.deepEqual(calls.map((c) => [c.what, c.state]), [['npm publish', 'finished'], ['gh pr create', 'failed'], ['vercel --prod', 'unfinished'], ['mcp__mail__send_message', 'unfinished']])
})

test('codex and grok records are read the same way', () => {
  const stream = [{ type: 'thread.started', thread_id: 't' },
    { type: 'item.completed', item: { id: '1', type: 'command_execution', command: "bash -lc 'gh pr create'", status: 'completed', exit_code: 0 } },
    { type: 'item.started', item: { id: '2', type: 'command_execution', command: 'npm publish', status: 'in_progress' } },
    { type: 'item.completed', item: { id: '3', type: 'mcp_tool_call', server: 'mail', tool: 'send', status: 'failed' } },
    { type: 'item.completed', item: { id: '4', type: 'command_execution', command: 'git push --force', status: 'declined' } },
  ].map((j) => JSON.stringify(j)).join('\n')
  assert.deepEqual(callsIn('codex', stream).map((c) => c.state), ['finished', 'unfinished', 'failed'])
  const item = (payload) => JSON.stringify({ type: 'response_item', timestamp: '2026-12-31T10:00:00Z', payload })
  const rollout = [item({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm publish"}', call_id: '1' }), item({ type: 'function_call_output', call_id: '1', output: 'Process exited with code 1' }),
    item({ type: 'function_call', name: 'shell', arguments: '{"command":["bash","-lc","gh pr create"]}', call_id: '2' })].join('\n')
  assert.deepEqual(callsIn('codex', rollout).map((c) => [c.kind, c.state]), [['write', 'failed'], ['write', 'unfinished']])
  const grok = [{ type: 'assistant', tool_calls: [{ id: '1', name: 'run_terminal_command', arguments: '{"command":"npm publish"}' }] }, { type: 'assistant', tool_calls: [{ id: '2', name: 'read_file', arguments: '{}' }] }].map((j) => JSON.stringify(j)).join('\n')
  assert.deepEqual(callsIn('grok', grok).map((c) => [c.kind, c.state]), [['write', 'unfinished'], ['local', 'unfinished']])
})

// ---- cards: every way an agent is started again -------------------------------------
for (const [why, mode] of [['its usage limit', 'limit'], ['stopping early by itself', 'incomplete'], ['making no progress', 'no_progress'], ['a crash of its own', 'crash']]) {
  test(`a network step that ended by ${why} pauses; the next agent is not started`, async () => {
    const id = await card(build(NET(mode), { adapter: 'fake-codex' }))
    const end = await runCard(id)
    assert.equal(end.status, 'paused')
    assert.equal(launched(id), 1)
    const st = await standing(end)
    assert.equal(st.state, 'uncertain')
    assert.match(st.why, /network access/)
    assert.ok(readEvents(id).some((e) => e.type === 'paused' && /before repeating/.test(e.summary)))
  })
}

test('local work still hands off by itself, with and without a usage limit', async () => {
  for (const mode of ['limit', 'incomplete']) {
    const id = await card(build({ adapter: 'fake-claude', fakeMode: mode }, { adapter: 'fake-codex' }))
    assert.equal((await runCard(id)).status, 'done')
    assert.equal(launched(id), 2)
  }
})

test('a usage limit whose verdict was written just before a crash still pauses afterwards', async () => {
  const id = await card(build(NET('limit'), { adapter: 'fake-codex' }))
  await runCard(id)
  ledgerUpdate(id, { status: 'running', station: 'build', leg: 0, patch: { applied_run: null } })
  assert.equal((await runCard(id)).status, 'paused')
  assert.equal(launched(id), 1)
  // and a card an older Leg left between two agents, or already queued for the next
  for (const status of ['handing_off', 'queued']) {
    ledgerUpdate(id, { status, leg: status === 'queued' ? 1 : 0, patch: { next_leg: 1 } })
    assert.equal((await runCard(id)).status, 'paused', status)
    assert.equal(launched(id), 1, status)
  }
})

test('a run with no verdict at all is a missing receipt, whatever else the card says', async () => {
  const id = await card(build(NET('limit'), { adapter: 'fake-codex' }))
  await runCard(id)
  // what a machine that lost power leaves: a run that started and says nothing more
  updateRun(id, 1, (r) => { const o = { ...r, status: 'orphaned' }; for (const k of ['outcome', 'verdict', 'outside', 'settled_at', 'exit_code']) delete o[k]; return o })
  assert.equal(lookFirst(readCard(id)).length, 1)
  assert.equal((await standing(readCard(id))).state, 'uncertain')
})

test('a failed test does not send a finished network step round again', async () => {
  const id = await card([...build(NET('success')), { name: 'test', kind: 'test' }], { test_command: 'node -e "process.exit(1)"' })
  const end = await runCard(id)
  assert.equal(end.status, 'paused')
  assert.equal(launched(id), 1)
  assert.match((await standing(end)).why, /already finished once/)
})

test('a finished network step does not hold up the stations after it', async () => {
  const id = await card([...build(NET('success')), { name: 'review', kind: 'agent', chain: [{ adapter: 'fake-codex' }] }])
  assert.equal((await runCard(id)).status, 'done')
  assert.equal(launched(id), 2)
})

test('no button starts it again before somebody has looked', async () => {
  const make = async () => { const id = await card(build(NET('limit'), { adapter: 'fake-codex' }, { adapter: 'fake' })); await runCard(id); return id }
  const resumed = await make()
  assert.throws(() => humanAction(resumed, 'resume', {}, WES), (err) => err.name === 'IllegalTransition' && /Look first/.test(err.message))
  assert.equal(readCard(resumed).status, 'paused')
  const reassigned = await make()
  humanAction(reassigned, 'reassign', { adapter: 'fake' }, WES)
  assert.equal((await runCard(reassigned)).status, 'paused')
  const rerun = await make()
  humanAction(rerun, 'kill', {}, WES)
  humanAction(rerun, 'rerun', {}, WES)
  assert.equal((await runCard(rerun)).status, 'paused')
  const finished = await card(build(NET('success')))
  assert.equal((await runCard(finished)).status, 'done')
  humanAction(finished, 'rerun', {}, WES)
  assert.equal((await runCard(finished)).status, 'paused', 'a finished step could repeat what it did')
  for (const id of [resumed, reassigned, rerun, finished]) assert.equal(launched(id), 1)
})

test('Hand off now and Pause stop a network agent mid-step, and neither starts another', async () => {
  for (const action of ['handoff_now', 'pause']) {
    const id = await card(build(NET('sleep'), { adapter: 'fake-codex' }))
    const going = runCard(id)
    while (!readRuns(id)[0]?.agent_pid) await new Promise((r) => setTimeout(r, 50))
    humanAction(id, action, {}, WES)
    assert.equal((await going).status, 'paused', action)
    assert.equal(launched(id), 1, action)
    assert.equal((await standing(readCard(id))).state, 'uncertain', action)
  }
})

test('an approval for the next agent is not offered while an earlier step is unexplained', async () => {
  const id = await card(build(NET('limit'), { adapter: 'fake-codex', approve: true }))
  const end = await runCard(id)
  assert.equal(end.status, 'needs_approval')
  assert.equal((await standing(end)).state, 'uncertain')
  const [e] = await legEvents({ sessions: [], cards: [end], landings: [], now: Date.now() })
  assert.equal(e.action.type, 'found')
  await assert.rejects(approveCard(e.id, e.action.revision, WES), StaleApproval)
  humanAction(id, 'approve', {}, WES) // the button on the card itself
  assert.equal((await runCard(id)).status, 'paused')
  assert.equal(launched(id), 1)
})

// ---- what the record proves ------------------------------------------------------
const stream = (items, then = 'limit') => JSON.stringify({ items, then })
const cmd = (command, extra = {}) => ({ type: 'command_execution', command, status: 'completed', exit_code: 0, ...extra })
const codexLeg = (items, extra = {}) => ({ adapter: 'fake-codex', fakeMode: 'calls', fakeContent: stream(items), ...extra })

test('a network step whose record shows only reads and repeatable calls hands off by itself', async () => {
  const id = await card(build(codexLeg([cmd('curl -s https://a.example.com'), cmd('git push origin main'), cmd('npm test')], { network: true }), { adapter: 'fake-claude' }))
  assert.equal((await runCard(id)).status, 'done')
  assert.equal(launched(id), 2)
  assert.equal(readRuns(id)[0].outside.looked, 3, 'and it says how many calls it judged')
})

test('a command Leg cannot judge pauses a step that says nothing about the network, however it ended', async () => {
  for (const [end, pipeline, flags] of [
    ['its limit', build(codexLeg([cmd('npm test'), cmd('node sync.js')]), { adapter: 'fake-claude' }), {}],
    ['a command with no result', build(codexLeg([cmd('node sync.js', { status: 'in_progress', exit_code: null })]), { adapter: 'fake-claude' }), {}],
    ['a failed command', build(codexLeg([cmd('node sync.js', { status: 'failed', exit_code: 1 })]), { adapter: 'fake-claude' }), {}],
  ]) {
    const id = await card(pipeline, flags)
    assert.equal((await runCard(id)).status, 'paused', end)
    assert.equal(launched(id), 1, end)
    assert.match((await standing(readCard(id))).why, /ran "node sync\.js", which Leg cannot judge/, end)
  }
})

test('"network: false" is a person saying the step stays here: what Leg cannot judge no longer pauses it', async () => {
  const id = await card(build(codexLeg([cmd('npm test'), cmd('node sync.js')], { network: false }), { adapter: 'fake-claude' }))
  assert.equal((await runCard(id)).status, 'done')
  assert.equal(launched(id), 2)
  assert.equal(readRuns(id)[0].stays_here, true, 'and the run says on whose word')
  assert.equal(readRuns(id)[1].stays_here, undefined, 'which is not carried over to the next agent')
})

test('"network: false" does not cover a change Leg knows, or an agent whose record is gone', async () => {
  const id = await card(build(codexLeg([cmd('gh pr create --title x')], { network: false }), { adapter: 'fake-claude' }))
  assert.equal((await runCard(id)).status, 'paused')
  assert.equal(launched(id), 1)
  const lost = { run: 1, adapter: 'claude', session_id: 'f0000000-0000-4000-8000-000000000001', outcome: 'limit', station: 'build', stays_here: true }
  assert.equal(outsideOf({ card_id: 'card-x', station: 'build', leg: 0, pipeline: build({ adapter: 'claude', network: false }) }, lost).possible, true)
})

test('one call it cannot vouch for is enough to pause, and the call is named without its secret', async () => {
  for (const [c, extra] of [['gh pr create --title x', {}], ['node sync.js', { network: true }], ['curl -X POST https://a.example.com -H "x-api-key: sk-abcdefgh12345678"', {}]]) {
    const id = await card(build(codexLeg([cmd('npm test'), cmd(c)], extra), { adapter: 'fake-claude' }))
    assert.equal((await runCard(id)).status, 'paused', c)
    assert.equal(launched(id), 1)
    const said = JSON.stringify([readRuns(id)[0].outside, (await standing(readCard(id))).why, readEvents(id)])
    assert.ok(said.includes(c.slice(0, 12)), said)
    assert.ok(!said.includes('sk-abcdefgh12345678'))
  }
})

test('a claude run is given its session id, so its record is found even when it never reported back', () => {
  const sessionId = '0b0e0c52-9f5e-4a53-8f0e-1f1f6f1f0001'
  assert.ok(claude.argv({ sessionId }).args.join(' ').includes(`--session-id ${sessionId}`))
  assert.ok(!claude.argv({ sessionId, resume: 'x' }).args.includes('--session-id'), 'a resumed conversation keeps its own id')
  const dir = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'C--somewhere')
  mkdirSync(join(dir, sessionId, 'subagents'), { recursive: true })
  writeFileSync(join(dir, `${sessionId}.jsonl`), `${use('a', 'Bash', { command: 'npm test' })}\n${result('a')}\n`)
  assert.ok(getSessionRecordPath('claude', sessionId).endsWith(`${sessionId}.jsonl`))
  const c = { card_id: 'card-x', station: 'build', leg: 0, pipeline: build({ adapter: 'claude' }) }
  const run = { run: 1, adapter: 'claude', mode: 'auto', network: false, session_id: sessionId, outcome: 'limit', station: 'build' }
  assert.equal(outsideOf(c, run).possible, false)
  // a helper agent keeps a record of its own
  writeFileSync(join(dir, sessionId, 'subagents', 'agent-1.jsonl'), `${use('b', 'Bash', { command: 'gh pr create' })}\n${result('b')}\n`)
  assert.match(outsideOf(c, run).why, /gh pr create/)
  // and one Leg cannot read is not called clean, unless the agent says it finished
  const lost = { ...run, session_id: 'f0000000-0000-4000-8000-000000000000' }
  assert.equal(outsideOf(c, lost).possible, true)
  assert.match(outsideOf(c, lost).why, /cannot read/)
  assert.equal(outsideOf(c, { ...lost, outcome: 'completed' }).possible, false)
  assert.equal(outsideOf(c, { ...lost, mode: 'plan' }).possible, false)
})

test('a claude that died without a word is still found by the id Leg gave it', async () => {
  const bin = join(mkdtempSync(join(tmpdir(), 'claude-stub-')), 'claude.mjs')
  const dir = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'C--stub')
  mkdirSync(dir, { recursive: true })
  writeFileSync(bin, `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(join(dir, 'ID.jsonl'))}.replace('ID', process.argv[process.argv.indexOf('--session-id') + 1]), ${JSON.stringify(use('a', 'Bash', { command: 'gh pr create' }))})
process.exitCode = 1
`)
  const was = process.env.LEG_CLAUDE_BIN
  process.env.LEG_CLAUDE_BIN = bin
  try {
    const id = await card(build({ adapter: 'claude' }, { adapter: 'fake-codex' }))
    await runCard(id)
    assert.equal(launched(id), 1)
    assert.match(readRuns(id)[0].outside.why, /gh pr create.*no recorded result/)
  } finally { if (was === undefined) delete process.env.LEG_CLAUDE_BIN; else process.env.LEG_CLAUDE_BIN = was }
})

test('an answer that holds a secret is refused, and nothing is recorded', async () => {
  const id = await card(build(NET('limit'), { adapter: 'fake-codex' }))
  await runCard(id)
  const before = readEvents(id).length
  assert.throws(() => recordFound(id, { happened: 'yes', evidence: 'x-api-key: sk-abcdefgh12345678' }, WES), /holds a secret/)
  assert.equal(readEvents(id).length, before)
  assert.equal(readRuns(id)[0].found ?? null, null)
})

// ---- agy --------------------------------------------------------------------------
// agy keeps one transcript per conversation. A result belongs to the call whose
// place it has, and a line may be written before the line of its own call.
const agyLine = (step_index, type, extra = {}) => JSON.stringify({ step_index, source: 'MODEL', type, status: 'DONE', created_at: '2026-12-31T10:00:00Z', ...extra })
const agyAsks = (at, ...calls) => agyLine(at, 'PLANNER_RESPONSE', { tool_calls: calls.map((c) => (typeof c === 'string' ? { name: 'run_command', args: { CommandLine: c } } : c)) })
const agyGot = (at, code = 0) => agyLine(at, 'GENERIC', { content: `Created At: x\nCompleted At: y\n\nThe command exited with code ${code}.\nOutput:\nThe command exited with code 9.\n` })
const agyAsked = (cwd) => agyLine(0, 'USER_INPUT', { source: 'USER_EXPLICIT', content: `<USER_REQUEST>\nWorking directory: ${cwd}\nEvery relative path in this task is relative to that directory` })
const agyStops = (at) => agyLine(at, 'ERROR_MESSAGE', { source: 'SYSTEM' })

test('an agy record gives each call its own result, whatever order the lines are in', () => {
  const of = (...lines) => callsIn('agy', lines.join('\n')).map((c) => [c.what || c.kind, c.state])
  assert.deepEqual(of(agyGot(3, 1), agyAsks(1, 'npm test', 'gh pr create'), agyGot(2)), [['local', 'finished'], ['gh pr create', 'failed']])
  assert.deepEqual(of(agyAsks(1, 'npm publish')), [['npm publish', 'unfinished']])
  assert.deepEqual(of(agyAsks(1, 'vercel --prod'), agyLine(2, 'GENERIC', { status: 'RUNNING', content: 'Tool is running as a background task with task id: x' })), [['vercel --prod', 'unfinished']])
  assert.deepEqual(of(agyAsks(1, 'gh issue create'), agyLine(2, 'GENERIC', { status: 'ERROR', error: 'permission check failed for command "gh issue create"' })), [], 'it never ran')
  const kinds = callsIn('agy', agyAsks(1, { name: 'view_file', args: {} }, { name: 'replace_file_content', args: {} }, { name: 'search_web', args: {} }, { name: 'call_mcp_tool', args: { ServerName: 'mail', ToolName: 'send_message' } },
    { name: 'call_mcp_tool', args: { ServerName: 'tracker', ToolName: 'get_issue' } }, { name: 'invoke_subagent', args: {} })).map((c) => c.kind)
  assert.deepEqual(kinds, ['local', 'local', 'read', 'write', 'read', 'write'], 'a helper keeps a record of its own, so what it does is not known here')
  // the one a real agy left, with its texts taken out
  assert.deepEqual(callsIn('agy', readFileSync(join(ROOT, 'fixtures', 'live', 'agy', 'transcript.jsonl'), 'utf8')).map((c) => [c.kind, c.state]), [['local', 'finished'], ['local', 'finished']])
})

// the real adapter with a stand-in for the program, which leaves the record a real one leaves
const agyHome = mkdtempSync(join(tmpdir(), 'agy-home-'))
writeFileSync(join(agyHome, 'agy.mjs'), `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const home = dirname(fileURLToPath(import.meta.url))
const cwd = process.argv[process.argv.indexOf('--add-dir') + 1]
const plan = JSON.parse(readFileSync(join(home, 'plan.json'), 'utf8'))
const dir = join(home, '.gemini', 'antigravity-cli', 'brain', plan.id, '.system_generated', 'logs')
mkdirSync(dir, { recursive: true })
if (plan.record !== null) writeFileSync(join(dir, 'transcript_full.jsonl'), plan.record.replaceAll('<cwd>', JSON.stringify(cwd).slice(1, -1)).replaceAll('2026-12-31T10:00:00Z', new Date().toISOString().slice(0, 19) + 'Z'))
console.error('RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h35m6s.')
if (plan.says) console.log(JSON.stringify({ conversation_id: plan.id, status: 'ERROR', error: 'quota', response: '' }))
process.exitCode = 1
`)
process.env.LEG_AGY_BIN = join(agyHome, 'agy.mjs')
let made = 0
const agyCard = (lines, { says = true } = {}) => asUser(agyHome, async () => {
  writeFileSync(join(agyHome, 'plan.json'), JSON.stringify({ id: `00000000-0000-4000-8000-${String(++made).padStart(12, '0')}`, record: lines?.join('\n') ?? null, says }))
  const id = await card(build({ adapter: 'agy' }, { adapter: 'fake-codex' }))
  const { status } = await runCard(id)
  const [run] = readRuns(id)
  return { status, runs: launched(id), outcome: run.outcome, outside: run.outside }
})

test('an agy card that only worked here hands off at its limit by itself, also when agy never said which conversation it was', async () => {
  for (const says of [true, false]) {
    const r = await agyCard([agyAsked('<cwd>'), agyAsks(1, 'npm test', { name: 'write_to_file', args: {} }), agyGot(2), agyLine(3, 'GENERIC'), agyStops(4)], { says })
    assert.deepEqual([r.outcome, r.status, r.runs], ['limit', 'done', 2], JSON.stringify(r))
    assert.equal(r.outside.looked, 2)
  }
})

test('an agy card that wrote outside pauses at its limit, and names what it ran', async () => {
  const r = await agyCard([agyAsked('<cwd>'), agyAsks(1, 'gh release create v1'), agyGot(2), agyStops(3)])
  assert.deepEqual([r.outcome, r.status, r.runs], ['limit', 'paused', 1])
  assert.match(r.outside.why, /gh release create v1/)
})

test('an agy record that is missing, of another folder, or not whole is not called clean', async () => {
  const work = [agyAsked('<cwd>'), agyAsks(1, 'npm test'), agyGot(2)]
  const c = { card_id: 'card-x', station: 'build', leg: 0, pipeline: build({ adapter: 'agy' }) }
  for (const [why, lines, opts] of [
    ['whole', [...work, agyStops(3)]], ['none', null], ['another folder', [agyAsked('C:/somewhere/else'), agyStops(1)], { says: false }],
    ['an earlier conversation in this folder', [...work, agyStops(3)], { says: false, old: true }], ['a later one', [...work, agyStops(3)], { says: false }], ['cut off after a result', work],
    ['a result with no call', [...work, agyGot(3), agyStops(4)]], ['a step missing', [...work, agyStops(5)]], ['a torn last line', [...work, agyStops(3), '{"step_index":4,"type":"PLANN']],
  ]) {
    const here = `/work/agy-${++made}`
    const id = `10000000-0000-4000-8000-${String(++made).padStart(12, '0')}`
    const dir = join(agyHome, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs')
    mkdirSync(dir, { recursive: true })
    if (lines) writeFileSync(join(dir, 'transcript_full.jsonl'), lines.join('\n').replaceAll('<cwd>', here).replaceAll('2026-12-31T10:00:00Z', new Date(Date.now() - (opts?.old ? 60000 : 0)).toISOString().slice(0, 19) + 'Z'))
    const run = { run: 1, adapter: 'agy', mode: 'accept-edits', network: false, cwd: here, started_at: new Date().toISOString(), session_id: opts?.says === false ? null : id, outcome: 'limit', station: 'build' }
    const is = await asUser(agyHome, () => outsideOf(c, run))
    assert.equal(is.possible, !['whole', 'a later one'].includes(why), why)
    if (is.possible) assert.match(is.why, /cannot read its record/, why)
  }
})

// ---- looking, and saying what was there ---------------------------------------------
test('what the destination shows is recorded once, told to the next agent, and covers only the steps it was about', async () => {
  const id = await card(build(NET('limit'), NET('limit', { adapter: 'fake-codex' }), { adapter: 'fake' }))
  await runCard(id)
  for (const bad of [{}, { happened: 'yes' }, { happened: 'maybe', evidence: 'x y z' }, { happened: 'yes', evidence: '  ' }]) assert.throws(() => recordFound(id, bad, WES), /what (shows|happened)/i)
  assert.equal(lookFirst(readCard(id)).length, 1, 'a bad answer records nothing')
  assert.deepEqual(recordFound(id, SEEN, WES), ['Run 1'])
  assert.deepEqual(recordFound(id, { happened: 'no', evidence: 'a second answer' }, WES), [], 'the same question is answered once')
  assert.equal(readRuns(id)[0].found.evidence, SEEN.evidence)
  assert.equal(readCard(id).status, 'paused', 'recording starts nothing')
  humanAction(id, 'resume', {}, WES)
  assert.equal((await runCard(id)).status, 'paused', 'the second network step raises its own question')
  assert.equal(launched(id), 2)
  const prompt = readFileSync(join(cardDir(id), 'runs', '2', 'prompt.txt'), 'utf8')
  assert.match(prompt, /Outside this machine/)
  assert.ok(prompt.includes(SEEN.evidence))
  assert.match(prompt, /do not do it again/i)
  assert.deepEqual(lookFirst(readCard(id)).map((r) => r.run), [2])
  recordFound(id, { happened: 'no', evidence: 'the list is empty' }, WES)
  humanAction(id, 'resume', {}, WES)
  assert.equal((await runCard(id)).status, 'done')
  assert.match(readFileSync(join(cardDir(id), 'runs', '3', 'prompt.txt'), 'utf8'), /did not happen/)
})

test('nobody can answer for an agent that is still running', async () => {
  const id = await card(build(NET('limit'), { adapter: 'fake-codex' }))
  await runCard(id)
  updateRun(id, 1, (r) => ({ ...r, status: 'orphaned', agent_pid: process.pid }))
  assert.throws(() => recordFound(id, SEEN, WES), /still running/)
  assert.equal(lookFirst(readCard(id)).length, 1)
})

test('the inbox asks, records the answer and carries on; an answer to an older question is refused', async () => {
  const id = await card(build(NET('limit'), { adapter: 'fake-codex' }))
  const rows = async () => (await legEvents({ sessions: [], cards: [readCard(id)], landings: [], now: Date.now() }))[0]
  await runCard(id)
  const e = await rows()
  assert.equal(e.status, 'blocked')
  assert.equal(e.needs_you, true)
  assert.equal(e.action.type, 'found')
  await assert.rejects(answerFound(e.id, 'another revision', SEEN, WES), StaleApproval)
  await assert.rejects(answerFound('dashclaw:act_1', e.action.revision, SEEN, WES), StaleApproval)
  assert.equal(readRuns(id)[0].found, undefined)
  await answerFound(e.id, e.action.revision, SEEN, WES)
  assert.equal(readCard(id).status, 'queued')
  await assert.rejects(answerFound(e.id, e.action.revision, SEEN, WES), StaleApproval, 'a double click is not two answers')
  assert.equal((await runCard(id)).status, 'done')
})

// ---- a pull request ---------------------------------------------------------------
function gh(behaviour) {
  const dir = mkdtempSync(join(tmpdir(), 'gh-'))
  const log = join(dir, 'calls.log')
  const stub = join(dir, 'gh.mjs')
  writeFileSync(stub, `import { appendFileSync } from 'node:fs'
const argv = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, argv.slice(0, 2).join(' ') + '\\n')
const b = ${JSON.stringify(behaviour)}[argv[1]]
if (b.err) process.stderr.write(b.err)
process.stdout.write(typeof b.out === 'string' ? b.out : JSON.stringify(b.out ?? ''))
process.exit(b.code ?? 0)
`)
  process.env.LEG_GH_BIN = stub
  return { runDir: join(dir, 'land'), calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) }
}
const prCard = { card_id: 'card-9', title: 't', task: 't', trunk: 'main', repo, pipeline: [{ name: 'land' }] }
const PR = { number: 7, url: 'https://example.invalid/pull/7', state: 'OPEN' }
const started = (runDir, at = '2026-01-01T00:00:00Z', state = 'started') => { mkdirSync(runDir, { recursive: true }); writeFileSync(join(runDir, 'pr-attempt.json'), JSON.stringify({ state, at, argv: [] })) }

test('a cut-off pull request is looked up at the destination: found is used, missing is opened once', (t) => {
  t.after(() => { delete process.env.LEG_GH_BIN })
  const found = gh({ list: { out: [PR] }, create: { out: 'https://example.invalid/pull/8' } })
  started(found.runDir)
  assert.deepEqual(((r) => [r.ok, r.url, r.reused])(openPr({ card: prCard, runDir: found.runDir })), [true, PR.url, true])
  assert.deepEqual(found.calls(), ['pr list'])
  assert.equal(readPrAttempt(found.runDir).state, 'opened')
  const missing = gh({ list: { out: [] }, create: { out: 'https://example.invalid/pull/8' } })
  started(missing.runDir)
  assert.equal(openPr({ card: prCard, runDir: missing.runDir }).url, 'https://example.invalid/pull/8')
  assert.equal(openPr({ card: prCard, runDir: missing.runDir }).reused, true)
  assert.deepEqual(missing.calls(), ['pr list', 'pr create'])
})

test('with no answer, half an answer or too soon to tell, no second pull request is opened', (t) => {
  t.after(() => { delete process.env.LEG_GH_BIN })
  for (const list of [{ code: 1, err: 'offline' }, { out: 'not json' }, { out: { message: 'rate limited' } }]) {
    const d = gh({ list, create: { out: 'https://example.invalid/pull/8' } })
    started(d.runDir)
    assert.equal(openPr({ card: prCard, runDir: d.runDir }).uncertain, true)
    assert.deepEqual(d.calls(), ['pr list'])
  }
  const soon = gh({ list: { out: [] }, create: { out: 'https://example.invalid/pull/8' } })
  started(soon.runDir, new Date().toISOString())
  assert.equal(openPr({ card: prCard, runDir: soon.runDir }).uncertain, true)
  assert.deepEqual(soon.calls(), ['pr list'])
})

test('gh failing is not proof that nothing was opened, and Rerun looks before it opens another', (t) => {
  t.after(() => { delete process.env.LEG_GH_BIN })
  const reset = gh({ list: { out: [PR] }, create: { code: 1, err: 'connection reset' } })
  assert.equal(openPr({ card: prCard, runDir: reset.runDir }).ok, false)
  assert.equal(openPr({ card: prCard, runDir: reset.runDir }).url, PR.url)
  assert.deepEqual(reset.calls(), ['pr create', 'pr list'])
  clearPrAttempt(reset.runDir) // what Rerun does
  assert.equal(openPr({ card: prCard, runDir: reset.runDir }).url, PR.url, 'the open one is still the card\'s')
  const closed = gh({ list: { out: [{ ...PR, state: 'CLOSED' }] }, create: { out: 'https://example.invalid/pull/8' } })
  started(closed.runDir, undefined, 'opened')
  clearPrAttempt(closed.runDir)
  assert.equal(openPr({ card: prCard, runDir: closed.runDir }).url, 'https://example.invalid/pull/8', 'asked again after the first was closed')
})

// ---- the DashClaw record ------------------------------------------------------------
// Keeps rows the way DashClaw does: one per idempotency key (app/api/actions/route.ts).
function dashclawStub() {
  const rows = []
  const seen = []
  const state = { dropReply: false, refuseReads: false }
  const server = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => { data += c })
    req.on('end', () => {
      seen.push(req.method)
      const say = (code, j) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)) }
      if (req.method === 'GET') return state.refuseReads ? say(403, { error: 'no' }) : say(200, { actions: rows, total: rows.length })
      const b = JSON.parse(data)
      if (!b.idempotency_key || !rows.some((r) => r.idempotency_key === b.idempotency_key)) rows.push(b)
      if (state.dropReply) return req.socket.destroy()
      say(201, { action_id: 'act_1' })
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ rows, seen, state, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close() } })))
}
const LEDGER = join(ROOT, 'src', 'ledger.mjs')
const ledger = async (args, env) => { try { return { code: 0, out: (await promisify(execFile)(process.execPath, [LEDGER, ...args], { env, encoding: 'utf8' })).stdout.trim() } } catch (err) { return { code: err.code, out: err.stdout } } }

test('a record DashClaw kept but never confirmed is not written twice', async (t) => {
  const d = await dashclawStub()
  t.after(d.close)
  const home = makeHome()
  const env = { ...testEnv(home), DASHCLAW_URL: d.url, DASHCLAW_API_KEY: ['stub', 'key'].join('-'), LEG_SYNC_DASHCLAW: '1', BATON_SYNC_DASHCLAW: '1' }
  d.state.dropReply = true
  const { out: id } = await ledger(['create', '--slug', 's', '--task', 't', '--repo', repo, '--chain', '[{"adapter":"fake"}]'], env)
  assert.equal(d.rows.length, 1)
  const buffer = join(home, 'cards', id, 'unsynced.jsonl')
  assert.ok(existsSync(buffer))
  d.state.dropReply = false
  assert.equal((await ledger(['sync'], env)).code, 0)
  assert.equal(d.rows.length, 1)
  // a line an older Leg kept was first sent without a key: only the destination can say
  const op = { op: 'record', ev: { ts: '2026-10-01T10:00:00.000Z', card_id: id, actor: { type: 'leg' }, type: 'landed', summary: 'landed', station: 'land', leg: 0 }, card: null }
  const sent = actionForEvent(op.ev, null)
  delete sent.idempotency_key
  d.rows.push(sent)
  appendFileSync(buffer, `${JSON.stringify(op)}\n`)
  d.state.refuseReads = true
  assert.equal((await ledger(['sync'], env)).code, 1, 'no answer: it stays in the buffer')
  assert.equal(d.rows.length, 2)
  d.state.refuseReads = false
  assert.equal((await ledger(['sync'], env)).code, 0)
  assert.equal(d.rows.length, 2)
  assert.ok(!existsSync(buffer))
  // and one that never arrived is sent, once
  appendFileSync(buffer, `${JSON.stringify({ ...op, ev: { ...op.ev, ts: '2026-10-01T11:00:00.000Z' } })}\n`)
  assert.equal((await ledger(['sync'], env)).code, 0)
  assert.equal(d.rows.length, 3)
})
