// outside: what an agent may already have done beyond this machine, and the
// rule that nothing of that kind is done twice by accident.
//
// Starting another agent on the same step repeats the step. That is free for
// work inside the checkout and for a call that only reads, and it is not free
// for a comment, a release, a payment or a message. So before Leg starts an
// agent on a card it reads what the earlier ones did, from the record each
// client keeps of its own calls, and stops for a person when one of them wrote
// something outside, or had the network and cannot be shown not to have.
//
// The evidence that settles it is at the destination, not here. A person looks
// there, says what they saw (`recordFound`), and the next agent is told.
//
// What this cannot see: a script of the project's own that posts somewhere, on
// a step that was not marked `network`. docs/hub.md lists it with the others.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { uptime } from 'node:os'
import { basename, join } from 'node:path'
import { homeFor } from './accounts.mjs'
import { contentHash } from './fsx.mjs'
import { stationIndex } from './pipeline.mjs'
import { scrub } from './redact.mjs'
import { updateRun } from './runner.mjs'
import { appendEvent, isActive, readSession, updateSession } from './sessions.mjs'
import { cardDir, ledgerAppend, ledgerUpdate, readCard, readRuns } from './store.mjs'
import { historyFile, sameDir } from './taps/agy.mjs'

// ---- one command -----------------------------------------------------------------
// local: stays on this machine. read: asks, changes nothing. repeatable: doing
// it twice ends where doing it once did. unknown: Leg cannot tell. write: the rest.
const RANK = { local: 0, read: 1, repeatable: 2, unknown: 3, write: 4 }
const worst = (list) => list.reduce((a, b) => (RANK[b.kind] > RANK[a.kind] ? b : a), { kind: 'local', what: '' })

const SENDS = /(?:^|[-_:./\\])(?:deploy|publish|release|ship|migrat\w*|rollback|promote|provision|announce|notify|send|upload)(?:$|[-_:./\\])/i
const HARMLESS = /^(?:test|lint|build|check|typecheck|types|format|fmt|dev|start|serve|watch|compile|clean|docs|coverage|all|install)(?:$|[-_:.])/i
const scriptKind = (name) => (SENDS.test(name) ? 'write' : HARMLESS.test(name) ? 'local' : 'unknown')
const fileKind = (path) => (SENDS.test(basename(String(path).replace(/\\/g, '/'))) ? 'write' : 'unknown')

const LOCAL = new Set(`ls cat echo printf cd pwd pushd popd mkdir touch cp mv rm rmdir ln chmod chown head tail sed awk gawk grep egrep fgrep rg ag fd sort uniq wc cut tr tee
  diff cmp comm patch xxd od hexdump file stat du df ps top kill pkill killall sleep true false test [ [[ export set unset alias declare local return read exit trap wait break continue
  for case esac fi done function in date cal uname whoami hostname id env printenv which where whereis type command hash basename dirname realpath readlink tar zip unzip gzip gunzip xz
  jq yq less more tree seq expr bc md5sum sha1sum sha256sum base64 openssl sqlite3 eslint prettier stylelint biome tsc vitest jest mocha ava tap c8 nyc pytest tox ruff black isort mypy
  flake8 pylint pyright gcc g++ clang rustc rustfmt javac cmake ninja shellcheck hadolint cls dir del copy move ren md rd findstr tasklist taskkill clear history ffmpeg ffprobe magick
  select-object where-object foreach-object sort-object measure-object group-object compare-object tee-object out-file out-null out-string out-host set-location push-location pop-location
  new-item remove-item copy-item move-item rename-item clear-content set-content add-content join-path split-path resolve-path test-path convertto-json convertfrom-json format-table
  format-list write-output write-host write-error write-warning start-sleep stop-process set-variable new-object add-type import-module expand-archive compress-archive`.split(/\s+/))
const GIT_LOCAL = new Set(`add am apply archive bisect blame branch bundle cat-file check-ignore checkout cherry-pick clean commit commit-tree config describe diff diff-tree difftool
  for-each-ref format-patch fsck gc grep hash-object help init log ls-files ls-tree merge merge-base merge-tree mergetool mv name-rev notes prune range-diff read-tree rebase reflog remote
  repack replace rerere reset restore rev-list rev-parse revert rm shortlog show show-ref sparse-checkout stash status switch symbolic-ref tag update-index update-ref version worktree write-tree`.split(/\s+/))
const READ_VERB = /^(?:get|list|ls|describe|show|view|status|logs?|plan|diff|diffs|validate|version|versions|whoami|help|inspect|search|info|top|explain|cluster-info|api-resources|ps|history|outputs?|preview|check|checks|pull|template|fmt|init|events|tail|lint|test|build|dev|watch|download|clone|checkout|verify|completion|find|query|read|fetch|lookup|count|head|scan|wait|(?:get|list|describe|head|batch-get|search|lookup|read|fetch|find)-[\w-]+)$/i
// command-line tools that change something elsewhere unless the verb says otherwise
const REMOTE_CLI = new Set(`vercel netlify wrangler fly flyctl heroku railway render firebase supabase neon neonctl stripe kubectl oc helm terraform tofu terragrunt pulumi ansible
  ansible-playbook aws gcloud gsutil bq az doctl linode-cli hcloud twilio slack sentry-cli eas expo surge gh glab hub jira linear shopify serverless sls sst cdk amplify cf copilot`.split(/\s+/))
const DEEP_VERB = new Set(['gcloud', 'az', 'doctl', 'bq'])
const MAILERS = new Set(['mail', 'mailx', 'sendmail', 'mutt', 'msmtp', 'swaks', 'himalaya', 'telnet', 'nc', 'ncat', 'netcat', 'ftp', 'sftp', 'lftp', 'ssh', 'plink', 'mosh', 'send-mailmessage'])
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd'])
const RUNTIMES = new Set(['node', 'python', 'python3', 'py', 'ruby', 'perl', 'php', 'deno', 'bun', 'tsx', 'ts-node'])
const DATABASES = new Set(['psql', 'mysql', 'mariadb', 'mongosh', 'mongo', 'redis-cli', 'sqlcmd', 'cockroach', 'clickhouse-client'])
// a program that only starts another one: [flags that take a value, words of its own to skip]
const WRAPPERS = {
  sudo: [['-u', '-g', '-h', '-p'], 0], doas: [['-u'], 0], command: [[], 0], exec: [['-a'], 0], nohup: [[], 0], time: [[], 0], nice: [['-n'], 0], env: [['-u', '-C'], 0], stdbuf: [['-i', '-o', '-e'], 0],
  timeout: [['-k', '-s'], 1], xargs: [['-I', '-n', '-P', '-L', '-d', '-a', '-s', '-E'], 0], npx: [['-p', '--package'], 0], pnpx: [[], 0], bunx: [[], 0], uvx: [['--from'], 0], rtk: [[], 0], proxy: [[], 0],
}
const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'try', 'catch', 'finally'])

const LOCAL_HOST = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]*@)?(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i
const isUrl = (w) => /^[a-z][a-z0-9+.-]*:\/\//i.test(w)
// every address named is this machine's, and at least one is
const onlyLocal = (words) => { const at = words.filter((w) => isUrl(w) || LOCAL_HOST.test(w) || /^["']?\$/.test(w)); return at.length > 0 && at.every((w) => LOCAL_HOST.test(w)) }

// Code handed to an interpreter on its command line or on stdin.
function codeKind(code) {
  const urls = code.match(/https?:\/\/[^\s'"`)]+/gi) ?? []
  const here = urls.length > 0 && urls.every((u) => LOCAL_HOST.test(u))
  if (/\b(?:gh|glab) (?:pr|mr|issue|release|repo) (?:create|merge|comment|edit|close|delete)\b|\bnpm publish\b|\bgit push\b[^\n'"`]*(?:--force|-f\b)/.test(code)) return 'write'
  if (!here && /\bmethod\b['"`]?\s*[:=]\s*['"`]?(?:post|put|patch|delete)\b|\b(?:requests|axios|got|httpx|session|client|http|ky|superagent)\.(?:post|put|patch|delete)\b|smtplib|nodemailer|sendmail|urlopen\([^)]*data\s*=/i.test(code)) return 'write'
  if (here) return 'local'
  return /\b(?:fetch|https?|requests|axios|urllib|socket|net|websocket|undici|exec\w*|spawn\w*|system|popen|subprocess|child_process|import\(|require\(['"]\.)/i.test(code) ? 'unknown' : 'local'
}

// Split a command line into simple commands. Quoted text stays one word, and
// what sits inside $(…) or backticks comes back separately, because it runs too.
function parse(src) {
  const cmds = []
  const inner = []
  let words = []
  let w = null
  let q = null
  const endWord = () => { if (w !== null) words.push(w); w = null }
  const endCmd = () => { endWord(); if (words.length) cmds.push(words); words = [] }
  const add = (c) => { w = (w ?? '') + c }
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    const n = src[i + 1]
    if (q === "'") { if (c === "'") q = null; else add(c); continue }
    if (c === '$' && n === '(') {
      let depth = 1
      let k = i + 2
      for (; k < src.length && depth; k++) { if (src[k] === '(') depth++; else if (src[k] === ')') depth-- }
      inner.push(src.slice(i + 2, depth ? k : k - 1))
      add('$()')
      i = k - 1
      continue
    }
    if (c === '`') {
      const end = n === '\n' || n === '\r' ? -1 : src.indexOf('`', i + 1)
      if (end > 0) { inner.push(src.slice(i + 1, end)); add('$()'); i = end } else if (n === '\n') i++
      continue
    }
    if (q === '"') { if (c === '"') q = null; else if (c === '\\' && n && '"\\$`'.includes(n)) { add(n); i++ } else add(c); continue }
    if (c === "'" || c === '"') { q = c; w ??= ''; continue }
    if (c === '\\') {
      if (n === '\n') i++
      else if (n && /[\s;&|()<>$"'`*?#]/.test(n)) { add(n); i++ } else add(c)
      continue
    }
    if (c === '#' && w === null) { while (i + 1 < src.length && src[i + 1] !== '\n') i++; continue }
    if (c === ' ' || c === '\t' || c === '\r') endWord()
    else if (c === '&' && (src[i - 1] === '>' || n === '>')) add(c)
    else if (';&|\n()'.includes(c)) endCmd()
    else add(c)
  }
  endCmd()
  return { cmds, inner }
}

// `cat > f <<EOF` carries text and `bash <<EOF` carries commands, so a body is
// taken out of the line and handed to the one command it belongs to.
const HEREDOC = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1/
function takeBodies(src) {
  const bodies = []
  const lines = String(src).split('\n')
  for (let i = 0; i < lines.length; i++) {
    for (let m; (m = HEREDOC.exec(lines[i])); ) {
      const end = lines.findIndex((l, k) => k > i && l.trim() === m[2])
      lines[i] = `${lines[i].slice(0, m.index)} \u0001${end < 0 ? '' : bodies.length} ${lines[i].slice(m.index + m[0].length)}`
      if (end > 0) { bodies.push(lines.slice(i + 1, end).join('\n')); lines.splice(i + 1, end - i) }
    }
  }
  return { text: lines.join('\n'), bodies }
}

const SECRET_FLAG = /^(?:-u|--user|-H|--header|-p|--password|--token|--auth.*|-d|--data.*|-b|--body|-f|-F|--field|--raw-field|--json|-Headers|-Body)$/
// Enough of a command to recognise it, and never its data: what it was given may be a secret.
function tell(words) {
  const shown = words.slice(0, 6).map((w, i) => {
    if (i && SECRET_FLAG.test(words[i - 1])) return '…'
    if (isUrl(w)) { try { const u = new URL(w); return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}` } catch { return '…' } }
    if (!/^[\w@./:\\+$-]+$/.test(w)) return '…'
    return w.length > 60 ? `${w.slice(0, 40)}…` : w
  })
  return scrub(shown.join(' ')).replace(/( …)+$/, '').slice(0, 120)
}

const flagValue = (args, ...names) => { for (let i = 0; i < args.length; i++) for (const f of names) { if (args[i] === f) return args[i + 1] ?? ''; if (args[i].startsWith(`${f}=`)) return args[i].slice(f.length + 1) } return null }
const plain = (args) => args.filter((a) => !a.startsWith('-'))
const asksHelp = (args) => args.some((a) => ['--help', '-h', '--version'].includes(a)) || args[0] === 'help'
const onlyTries = (args) => args.some((a) => /^--dry-?run(?:=(?:client|server|true))?$/.test(a))

function gitKind(args) {
  let i = 0
  while (i < args.length && args[i].startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i]) ? 2 : 1
  const [sub, ...rest] = args.slice(i)
  if (!sub) return 'local'
  if (sub === 'push') {
    if (rest.some((a) => a === '--dry-run' || a === '-n')) return 'read'
    return rest.some((a) => /^--(?:force|delete|mirror|prune)/.test(a) || /^-[a-zA-Z]*[fd]/.test(a) || /^[+:]/.test(a)) ? 'write' : 'repeatable'
  }
  if (['fetch', 'pull', 'clone', 'ls-remote', 'submodule'].includes(sub)) return 'read'
  if (sub === 'lfs') return rest[0] === 'push' ? 'repeatable' : 'read'
  return GIT_LOCAL.has(sub) ? 'local' : sub === 'send-email' ? 'write' : 'unknown'
}

function webKind(prog, args) {
  const powershell = !['curl', 'wget'].includes(prog)
  const method = powershell ? flagValue(args.map((a) => a.replace(/^-method$/i, '-Method')), '-Method')
    : flagValue(args, '-X', '--request', '--method') ?? args.map((a) => /^-[a-zA-Z]*X(.+)$/.exec(a)?.[1]).find(Boolean) ?? null
  const sends = !powershell && !args.includes('-G') && args.some((a) => /^--(?:data|json|form|upload-file|post-|body-)/.test(a) || (prog === 'curl' && /^-[a-zA-Z]*[dFT]/.test(a)))
  if (onlyLocal(args) || (asksHelp(args) && !args.some(isUrl))) return 'local'
  if (method && !/^(?:get|head|options)$/i.test(method)) return 'write'
  return sends ? 'write' : 'read'
}

function hubKind(args) { // gh, glab
  const a = args.filter((x, i) => !['-R', '--repo'].includes(x) && !['-R', '--repo'].includes(args[i - 1]))
  const [group, verb] = plain(a)
  if (asksHelp(a) || !group) return 'read'
  if (group === 'api') {
    const method = flagValue(a, '-X', '--method')
    if (method) return /^(?:get|head)$/i.test(method) ? 'read' : 'write'
    const fields = a.some((x) => /^(?:-f|-F|--field|--raw-field|--input)/.test(x))
    return !fields || (verb === 'graphql' && !a.some((x) => /\bmutation\b/.test(x)) && !a.includes('--input')) ? 'read' : 'write'
  }
  return ['search', 'status', 'version', 'completion', 'browse'].includes(group) || READ_VERB.test(verb ?? 'help') ? 'read' : 'write'
}

function packageKind(prog, args) { // npm, pnpm, yarn, bun
  const [sub, next] = plain(args)
  if (!sub) return prog === 'bun' ? 'local' : 'read'
  if (/^(?:publish|unpublish|deprecate|access|owner|team|token|dist-tag|hook|org|star|unstar)$/.test(sub)) return onlyTries(args) || asksHelp(args) || /^(?:ls|list|get)$/.test(next ?? '') ? 'read' : 'write'
  if (/^(?:ci|i|install|add|update|up|upgrade|view|info|show|search|outdated|audit|ping|whoami|fund|create)$/.test(sub)) return 'read'
  if (/^(?:run|run-script|rum|urn)$/.test(sub)) return next ? scriptKind(next) : 'local'
  if (/^(?:t|tst|pack|init|ls|list|ll|la|config|cache|root|prefix|rebuild|prune|dedupe|link|unlink|uninstall|remove|rm|version|why|explain|bin|doctor|workspaces?|store|patch)$/.test(sub)) return 'local'
  return scriptKind(sub)
}

function databaseKind(args, stdin) {
  const host = flagValue(args, '-h', '--host', '-S')
  const remote = host !== null ? !LOCAL_HOST.test(host) : args.some((a) => (isUrl(a) || a.startsWith('$')) && !LOCAL_HOST.test(a))
  if (!remote) return 'local'
  const sql = [flagValue(args, '-c', '--command', '-e', '--execute', '--eval', '-Q', '-q'), ...stdin].filter(Boolean).join('\n')
  return sql && /^\s*(?:select|show|explain|describe|\\d|with)\b/i.test(sql) && !/\b(?:insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|call|do|copy|set)\b/i.test(sql) ? 'read' : 'write'
}

const cliKind = (prog, args) => {
  const pos = plain(args)
  if (asksHelp(args) || onlyTries(args)) return 'read'
  if (!pos.length) return prog === 'vercel' ? 'write' : 'read'
  return pos.slice(0, DEEP_VERB.has(prog) ? 5 : 2).some((p) => READ_VERB.test(p)) ? 'read' : 'write'
}

// One simple command → [{ kind, what }], more than one when it starts others.
function one(raw, bodies) {
  const stdin = []
  let words = []
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i]
    if (w.startsWith('\u0001')) { if (w.length > 1) stdin.push(bodies[Number(w.slice(1))]); continue }
    const m = /^(?:\d*|&)(<<<|<>|>>|>\||>|<)(.*)$/.exec(w)
    if (!m) { words.push(w); continue }
    const target = m[2] || raw[++i]
    if (m[1] === '<<<' && target) stdin.push(target)
  }
  for (;;) {
    const [w, second] = words
    if (w === undefined) return stdin.length ? [{ kind: 'unknown', what: 'input to a command Leg could not read' }] : []
    if (KEYWORDS.has(w) || /^[A-Za-z_]\w*\+?=/.test(w)) { words = words.slice(1); continue }
    if (/^\$[\w:]+$/.test(w) && second === '=') { words = words.slice(2); continue }
    const wrap = WRAPPERS[w.toLowerCase()]
    if (!wrap || words.length === 1) break
    let i = 1
    while (i < words.length && words[i].startsWith('-')) i += wrap[0].includes(words[i]) ? 2 : 1
    const rest = words.slice(i + wrap[1])
    if (!rest.length) break
    words = rest
  }
  const [program, ...args] = words
  const prog = basename(program.replace(/\\/g, '/')).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '')
  const is = (kind) => [{ kind, what: tell([prog, ...args]) }]
  const nested = (text) => judgeAll(text)

  if (/^\$(?:\(\))?[\w:.]*$/.test(program) && !args.length) return []
  if (SHELLS.has(prog)) {
    const at = args.findIndex((a) => (prog === 'cmd' ? /^\/[ck]$/i : /^-(?:[a-z]*c|command)$/i).test(a))
    if (at >= 0 && args[at + 1] !== undefined) return nested(/^(?:pwsh|powershell|cmd)$/.test(prog) ? args.slice(at + 1).join(' ') : args[at + 1])
    if (stdin.length) return stdin.flatMap(nested)
    const file = plain(args)[0]
    return is(args.includes('-n') || asksHelp(args) ? 'local' : file ? fileKind(file) : 'unknown')
  }
  if (prog === 'eval' || prog === 'iex' || prog === 'invoke-expression') return nested(args.join(' '))
  if (prog === 'source' || prog === '.') return is(/activate|env|rc$|profile/.test(args[0] ?? '') ? 'local' : fileKind(args[0] ?? ''))
  if (prog === 'find') { const at = args.findIndex((a) => /^-(?:exec|execdir|ok)$/.test(a)); return at < 0 ? is('local') : one(args.slice(at + 1).filter((a) => a !== ';' && a !== '+'), bodies) }
  if (RUNTIMES.has(prog)) {
    const code = flagValue(args, '-e', '-p', '-pe', '-c', '--eval', '--print', '-r')
    if (args.some((a) => /^--test(?:$|[-=])/.test(a)) || args[0] === 'test' || args.some((a) => ['-v', '-V', '--version', '--check', '--help'].includes(a))) return is('local')
    if (code !== null && prog !== 'deno') return is(codeKind(code))
    if (stdin.length) return is(worst(stdin.map((s) => ({ kind: codeKind(s) }))).kind)
    const mod = flagValue(args, '-m')
    if (mod) return is(/^(?:pytest|unittest|venv|compileall|json\.tool|black|ruff|mypy|build|doctest|timeit)$/.test(mod) ? 'local' : mod === 'pip' ? 'read' : mod === 'twine' ? 'write' : 'unknown')
    if (prog === 'bun') return is(packageKind(prog, args))
    const file = plain(args).find((a) => a !== 'run')
    return is(file ? fileKind(file) : 'unknown')
  }
  if (prog === 'git') return is(gitKind(args))
  if (prog === 'gh' || prog === 'glab') return is(hubKind(args))
  if (['curl', 'wget', 'invoke-restmethod', 'irm', 'invoke-webrequest', 'iwr'].includes(prog)) return is(webKind(prog, args))
  if (['http', 'https', 'xh', 'httpie'].includes(prog)) return is(onlyLocal(args) ? 'local' : args.some((a) => /^(?:post|put|patch|delete)$/i.test(a) || /^[\w.-]+:?=/.test(a)) ? 'write' : 'read')
  if (['npm', 'pnpm', 'yarn'].includes(prog)) {
    const [sub] = plain(args)
    return ['exec', 'dlx', 'x'].includes(sub) ? one(args.slice(args.indexOf(sub) + 1).filter((a, i) => i || a !== '--'), bodies) : is(packageKind(prog, args))
  }
  if (DATABASES.has(prog)) return is(databaseKind(args, stdin))
  if (/^(?:pg_dump|pg_restore|mysqldump|mongodump)$/.test(prog)) return is(prog === 'pg_restore' ? databaseKind(args, stdin) : 'read')
  if (/^(?:prisma|drizzle-kit|knex|alembic|flyway|liquibase|sequelize|typeorm|dbmate|goose)$/.test(prog)) return is(/^(?:generate|format|validate|studio|check|status|history|current|info|introspect|new|create|make)$/.test(plain(args)[0] ?? '') ? 'local' : 'write')
  if (prog === 'docker' || prog === 'podman') {
    const pos = plain(args)
    if (pos[0] === 'push' || pos[1] === 'push' || args.includes('--push')) return is('write')
    return is(/^(?:run|exec|compose|start|stack|service)$/.test(pos[0] ?? '') ? 'unknown' : /^(?:pull|search|login)$/.test(pos[0] ?? '') ? 'read' : 'local')
  }
  if (prog === 'scp' || prog === 'rsync') return is(args.some((a) => /^(?:[^/\\:]{2,}:|rsync:)/.test(a) && !a.startsWith('-')) ? 'write' : 'local')
  if (MAILERS.has(prog)) return is(args.includes('-V') ? 'local' : 'write')
  if (prog === 'declick') { const pos = plain(args); return is(pos[0] === 'run' ? (READ_VERB.test(pos[2] ?? '') ? 'read' : 'write') : /^(?:list|describe|web|help)$/.test(pos[0] ?? 'help') || pos[1] === 'tree' ? 'read' : 'write') }
  if (['make', 'just', 'task', 'rake', 'gradle', 'gradlew', 'mvn', 'mvnw', 'ant'].includes(prog)) return is(worst([...plain(args).filter((a) => !a.includes('=')), ...(plain(args).length ? [] : ['all'])].map((a) => ({ kind: scriptKind(a) }))).kind)
  if (['cargo', 'go', 'dotnet', 'poetry', 'uv', 'pip', 'pip3', 'pipx', 'gem', 'bundle', 'composer', 'twine', 'hatch', 'flit', 'rustup', 'brew', 'apt', 'apt-get', 'winget', 'choco', 'scoop', 'corepack', 'nvm'].includes(prog)) {
    const pos = plain(args)
    if (pos.slice(0, 2).some((p) => /^(?:publish|push|upload|yank|owner)$/.test(p)) && !onlyTries(args)) return is('write')
    return is(/^(?:run|x|exec)$/.test(pos[0] ?? '') ? 'unknown' : /^(?:install|add|update|upgrade|fetch|get|search|download|sync|restore|tap)$/.test(pos[0] ?? '') ? 'read' : 'local')
  }
  if (REMOTE_CLI.has(prog)) return is(cliKind(prog, args))
  if (LOCAL.has(prog) || /^get-[a-z]+$/.test(prog)) return is('local')
  // a file of the project's own, or a program nobody listed
  return is(fileKind(program))
}

function judgeAll(src, depth = 0) {
  const { text, bodies } = takeBodies(src)
  const { cmds, inner } = parse(text)
  return [...cmds.flatMap((c) => one(c, bodies)), ...(depth < 6 ? inner.flatMap((s) => judgeAll(s, depth + 1)) : [{ kind: 'unknown', what: 'a command nested too deep to read' }])]
}
export const judgeCommand = (src) => worst(judgeAll(String(src ?? '')))
export const commandKind = (src) => judgeCommand(src).kind

// ---- one tool call ------------------------------------------------------------------
const SHELL_TOOLS = new Set(['bash', 'powershell', 'monitor', 'run_terminal_command', 'run_command', 'exec_command', 'shell', 'shell_command', 'local_shell'])
const LOCAL_TOOLS = new Set(`read write edit multiedit notebookedit glob grep ls lsp todowrite todoread task agent skill toolsearch askuserquestion enterplanmode exitplanmode enterworktree exitworktree
  bashoutput killshell killbash taskcreate taskupdate taskget tasklist taskoutput taskstop structuredoutput listagents readnotifications workflow schedulewakeup reportfindings
  read_file write_file edit_file search_replace str_replace create_file delete_file move_file list_dir list_files view_image view_file write_stdin apply_patch update_plan wait todo_write search_tool
  write_to_file replace_file_content multi_replace_file_content grep_search find_by_name manage_task schedule ask_question finish
  get_command_or_subagent_output spawn_subagent spawn_agent wait_agent send_message followup_task interrupt_agent list_agents list_agent_models sleep clock__curr_time`.split(/\s+/))
const READ_TOOLS = new Set(['webfetch', 'websearch', 'web_search', 'web_fetch', 'web_search_call', 'search_web', 'read_url_content', 'listmcpresourcestool', 'readmcpresourcetool', 'readmcpresourcedirtool'])
const READ_WORD = /^(?:get|list|search|read|fetch|find|query|describe|show|view|lookup|count|check|status|inspect|guide|resolve|preview|browse|recent|retrieve)$/i
const WRITE_WORD = /^(?:create|update|delete|remove|send|post|put|patch|write|add|set|publish|edit|merge|close|reply|comment|upload|deploy|buy|pay|approve|cancel|assign|move|archive|run|execute|invoke|call|trigger|start|stop|mark|submit|apply|import|request|restore|revoke|transfer)$/i

const given = (input) => (Array.isArray(input) ? input.map((a) => (/[\s"']/.test(a) ? `'${String(a).replace(/'/g, `'\\''`)}'` : a)).join(' ') : String(input ?? ''))
export function judgeTool(name, input = {}) {
  const tool = String(name ?? '').toLowerCase()
  if (SHELL_TOOLS.has(tool)) return judgeCommand(given(input?.command ?? input?.cmd ?? input?.script))
  if (tool === 'use_tool' && input?.tool_name) return judgeTool(`mcp__${String(input.tool_name).replace(/^mcp__/, '')}`, input.tool_input)
  const what = scrub(String(name ?? 'a tool with no name')).slice(0, 80)
  if (LOCAL_TOOLS.has(tool)) return { kind: 'local', what }
  if (READ_TOOLS.has(tool)) return { kind: 'read', what }
  // somebody else's tool: believed to be harmless only when its own name says it reads, and says nothing else
  const words = String(name ?? '').split('__').pop().replace(/([a-z])([A-Z])/g, '$1_$2').split(/[^A-Za-z]+/).filter(Boolean)
  const reads = /^mcp__/.test(tool) && words.some((w) => READ_WORD.test(w)) && !words.some((w) => WRITE_WORD.test(w))
  return { kind: reads ? 'read' : 'write', what }
}
export const toolKind = (name, input) => judgeTool(name, input).kind

// ---- a record of calls ----------------------------------------------------------------
const jsonLines = (text) => String(text).split('\n').flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : [] } catch { return [] } })
const asText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('\n') : c == null ? '' : JSON.stringify(c))
const keyOf = (input) => createHash('sha256').update(typeof input === 'string' ? input : JSON.stringify(input ?? null)).digest('hex').slice(0, 16)
const args = (raw) => { if (raw && typeof raw === 'object') return raw; try { return JSON.parse(raw) ?? {} } catch { return {} } }
// The client's own words for a call it stopped before it started. Anything else
// that went wrong may have gone wrong on the way back.
const NEVER_RAN = /^(?:<tool_use_error>)?\s*(?:PreToolUse:|The server-side auto mode|This (?:Bash |PowerShell )?command (?:requires|contains|changes)|Claude Code did not run|Claude requested permissions|Permission (?:to use|for this)|The user doesn't want|InputValidationError|(?:Error: )?No such tool|aborted before dispatch)/

const READERS = {
  // `claude`: one JSON object a line. A long conversation is compacted by writing
  // old calls again after their results, so a result counts wherever it stands.
  claude(text) {
    const calls = new Map()
    const results = new Map()
    for (const j of jsonLines(text)) {
      for (const x of Array.isArray(j.message?.content) ? j.message.content : []) {
        if (x?.type === 'tool_use' && !calls.has(x.id)) calls.set(x.id, { ...judgeTool(x.name, x.input), key: keyOf(x.input), background: x.input?.run_in_background === true, at: j.timestamp ?? null })
        if (x?.type === 'tool_result') results.set(x.tool_use_id, { text: asText(x.content), error: x.is_error === true })
      }
    }
    return [...calls].map(([id, c]) => {
      const r = results.get(id)
      if (r?.error && NEVER_RAN.test(r.text)) return null
      return { kind: c.kind, what: c.what, key: c.key, at: c.at, state: !r || (c.background && !r.error) ? 'unfinished' : r.error ? 'failed' : 'finished' }
    })
  },
  // `codex exec --json` prints items as they start and end; its own session
  // files keep function calls and their outputs.
  codex(text) {
    const calls = new Map()
    const quiet = ['agent_message', 'reasoning', 'todo_list', 'error', 'file_change', 'user_message']
    for (const j of jsonLines(text)) {
      const at = j.timestamp ?? null
      const it = /^item\./.test(j.type ?? '') ? j.item : null
      if (it?.type && !quiet.includes(it.type)) {
        const judged = it.type === 'command_execution' ? judgeCommand(given(it.command)) : it.type === 'mcp_tool_call' ? judgeTool(`mcp__${it.server}__${it.tool}`) : it.type === 'web_search' ? { kind: 'read', what: it.type } : { kind: 'unknown', what: it.type }
        const state = { completed: 'finished', failed: 'failed', declined: 'never', in_progress: 'unfinished' }[it.status] ?? (j.type === 'item.completed' ? 'finished' : 'unfinished')
        calls.set(it.id, { ...judged, key: keyOf(it.command), at, state: state === 'finished' && it.exit_code ? 'failed' : state })
      }
      const p = j.type === 'response_item' ? j.payload : null
      if (!p) continue
      if (p.type === 'function_call') calls.set(p.call_id, { ...judgeTool(p.namespace ? `mcp__${p.namespace}__${p.name}` : p.name, args(p.arguments)), key: keyOf(p.arguments), at, state: 'unfinished' })
      else if (p.type === 'custom_tool_call') calls.set(p.call_id, { ...(p.name === 'exec' ? judgeScript(String(p.input ?? '')) : judgeTool(p.name)), key: keyOf(p.input), at, state: 'unfinished' })
      else if (p.type === 'local_shell_call') calls.set(p.call_id ?? p.id, { ...judgeCommand(given(p.action?.command)), key: keyOf(p.action?.command), at, state: p.status === 'completed' ? 'finished' : 'unfinished' })
      else if (/_output$/.test(p.type ?? '') && calls.has(p.call_id)) {
        const out = asText(p.output)
        const c = calls.get(p.call_id)
        const going = /^(?:Script|Process) running/.test(out) || (/session_id"?\s*:\s*\d/.test(out) && !/exit_code/.test(out))
        c.state = NEVER_RAN.test(out) ? 'never' : going ? 'unfinished' : /exit_code"?\s*:\s*[1-9]|exited with code [1-9]|^Script failed|^aborted by user/.test(out) ? 'failed' : 'finished'
      }
    }
    return [...calls.values()].map((c) => (c.state === 'never' ? null : c))
  },
  // `grok`: a chat history with the calls on the assistant's line.
  grok(text) {
    const calls = new Map()
    for (const j of jsonLines(text)) {
      for (const t of Array.isArray(j.tool_calls) ? j.tool_calls : []) calls.set(t.id, { ...judgeTool(t.name, args(t.arguments)), key: keyOf(t.arguments), at: j.timestamp ?? null, state: 'unfinished' })
      if (j.type === 'tool_result' && calls.has(j.tool_call_id)) calls.get(j.tool_call_id).state = 'finished'
    }
    return [...calls.values()]
  },
  // `agy`: one numbered step a line. The calls of step 4 have their results at
  // step 5, 6 and so on, and a result can be written before the line of its call.
  agy(text) {
    const steps = new Map(jsonLines(text).map((j) => [j.step_index, j]))
    return [...steps.values()].sort((a, b) => a.step_index - b.step_index).flatMap((j) => agyCalls(j).map((t, i) => {
      const r = steps.get(j.step_index + 1 + i)
      if (r?.status === 'ERROR' && /^permission check failed\b/.test(r.error ?? '')) return null
      const judged = t.name === 'call_mcp_tool' ? judgeTool(`mcp__${t.args?.ServerName}__${t.args?.ToolName}`) : judgeTool(t.name, { command: t.args?.CommandLine })
      const code = t.name === 'run_command' ? /^The command exited with code (-?\d+)/m.exec(asText(r?.content).split('\nOutput:')[0])?.[1] : '0'
      const state = r?.type !== 'GENERIC' || r.status === 'RUNNING' ? 'unfinished' : r.status === 'DONE' && code === '0' ? 'finished' : 'failed'
      return { ...judged, key: keyOf(t.args?.CommandLine ?? t.args), at: j.created_at ?? null, state }
    }))
  },
}
const agyCalls = (j) => (Array.isArray(j?.tool_calls) ? j.tool_calls : [])

// Whether an agy record holds everything up to where the agent stopped. Its
// lines are written late, so one that ends in the middle of the work, or has a
// step nobody accounts for, may be missing a call.
function agyWhole(text) {
  const lines = String(text).split('\n').filter((l) => l.trim())
  const steps = new Map(jsonLines(text).map((j) => [j.step_index, j]))
  const due = new Set([...steps.values()].flatMap((j) => agyCalls(j).map((_, i) => j.step_index + 1 + i)))
  const last = Math.max(...steps.keys())
  const end = steps.get(last)
  if (!steps.size || jsonLines(text).length !== lines.length || !(end.type === 'ERROR_MESSAGE' || (end.type === 'PLANNER_RESPONSE' && !agyCalls(end).length))) return false
  for (let i = 0; i <= last; i++) if (steps.has(i) ? steps.get(i).type === 'GENERIC' && !due.has(i) : !due.has(i)) return false
  return true
}

// Codex wraps its commands in a short script: `tools.exec_command({cmd:"…"})`.
function judgeScript(js) {
  const names = [...js.matchAll(/\btools\.([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1])
  const commands = [...js.matchAll(/\b(?:cmd|command)["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g)].map((m) => m[1].slice(1, -1).replace(/\\n/g, '\n').replace(/\\(.)/g, '$1'))
  const shells = names.filter((x) => SHELL_TOOLS.has(x.toLowerCase())).length
  return worst([
    ...commands.map(judgeCommand),
    ...names.filter((x) => !SHELL_TOOLS.has(x.toLowerCase())).map((x) => judgeTool(x)),
    ...(shells > commands.length ? [{ kind: 'unknown', what: 'a command built inside a script' }] : []),
  ])
}

// Every outside-facing and local call in one record: { kind, what, state, at }.
// state: finished (a result came back), failed (it ran and said it went wrong),
// unfinished (no result, or still going in the background).
export function callsIn(agent, text, { since = null } = {}) {
  const read = READERS[agent]
  if (!read) return []
  const from = since ? Date.parse(since) : NaN
  return read(text).filter((c) => c && !(Number.isFinite(from) && c.at && Date.parse(c.at) < from))
}

// ---- where each client keeps its record ---------------------------------------------------
const names = (dir) => { try { return readdirSync(dir) } catch { return [] } }

export function getSessionRecordPath(agent, id) {
  if (agent !== 'claude' || !/^[\w-]{8,}$/.test(String(id ?? ''))) return null
  const root = join(homeFor('claude'), 'projects')
  return names(root).map((d) => join(root, d, `${id}.jsonl`)).find((f) => existsSync(f)) ?? null
}

// a claude conversation and the helper agents it started, which keep their own
export function claudeRecords(main) {
  const dir = String(main).replace(/\.jsonl$/, '')
  return [main, ...(existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f)) : [])]
}

const readCalls = (agent, files, opts) => files.flatMap((f) => callsIn(agent, readFileSync(f, 'utf8'), opts))
// grok keeps one folder per conversation under the folder it ran in
function grokRecords(root, cwd, { id = null, from }) {
  const dir = join(root, 'sessions', encodeURIComponent(cwd))
  return (id ? [id] : names(dir)).map((s) => join(dir, s, 'chat_history.jsonl')).filter((f) => existsSync(f) && (id || statSync(f).mtimeMs >= from))
}

// agy keeps every conversation in one place. Which folder it was for is in the
// history of what was typed, or in the prompt Leg gave it. → the calls, null
// when there are none to read, and `partial` when there may be more than these.
function agyRecord(root, cwd, { id = null, from, since = null, born = null }) {
  const at = (c) => join(root, 'brain', c, '.system_generated', 'logs', 'transcript_full.jsonl')
  const typed = id || !existsSync(historyFile(root)) ? [] : jsonLines(readFileSync(historyFile(root), 'utf8'))
  const places = new Map(typed.map((j) => [j.conversationId, j.workspace]))
  const first = (c) => jsonLines(readFileSync(at(c), 'utf8')).find((j) => j.type === 'USER_INPUT')
  const placeOf = (c) => places.get(c) ?? /Working directory: ([^\n]+)/.exec(asText(first(c)?.content))?.[1]
  // a run that was not a resume began its own conversation, so an older one in the same folder is not its
  const touched = id ? [id] : names(join(root, 'brain')).filter((c) => existsSync(at(c)) && statSync(at(c)).mtimeMs >= from && !(born && !(Date.parse(first(c)?.created_at) >= Date.parse(born))))
  const owned = new Set([...touched.filter((c) => id || sameDir(placeOf(c), cwd)), ...typed.filter((j) => j.timestamp >= from && sameDir(j.workspace, cwd)).map((j) => j.conversationId)])
  const files = [...owned].map(at).filter((f) => existsSync(f))
  if (!files.length) return null
  const calls = readCalls('agy', files, { since })
  calls.partial = files.length < owned.size || touched.some((c) => !id && !placeOf(c)) || !files.every((f) => agyWhole(readFileSync(f, 'utf8')))
  return calls
}
// its times are whole seconds
const second = (iso) => (iso ? new Date(Math.floor(Date.parse(iso) / 1000) * 1000).toISOString() : null)

// → the calls of one run, or null when there is no record Leg can read.
function callsOf(card, run) {
  const agent = String(run.adapter ?? '').replace(/^fake-/, '')
  try {
    if (agent === 'claude') {
      const main = getSessionRecordPath('claude', run.session_id)
      return main ? readCalls(agent, claudeRecords(main), { since: run.resume ? run.started_at : null }) : null
    }
    if (agent === 'codex') {
      const text = readFileSync(join(cardDir(card.card_id), 'runs', String(run.run), 'out.log'), 'utf8')
      return jsonLines(text).some((j) => /^(?:thread|turn|item)\./.test(j?.type ?? '')) ? callsIn('codex', text) : null
    }
    if (agent === 'grok') {
      const files = grokRecords(homeFor('grok'), run.cwd, { id: run.session_id, from: Date.parse(run.started_at ?? '') - 2000 })
      return files.length ? readCalls(agent, files) : null
    }
    if (agent === 'agy') return agyRecord(homeFor('agy'), run.cwd, { id: run.session_id ?? run.resume, from: Date.parse(run.started_at ?? '') - 2000, born: second(run.started_at), since: run.resume ? second(run.started_at) : null })
  } catch { /* a record that cannot be read proves nothing */ }
  return null
}

// ---- one run, one card ----------------------------------------------------------------------
const STATE_WORDS = { finished: 'finished', failed: 'came back with an error', unfinished: 'has no recorded result' }

const shown = (c) => ({ kind: c.kind, what: c.what, state: c.state, at: c.at })

// Could starting this step again repeat something outside this machine?
// → { possible, why, looked, calls }. `looked` is how many calls the answer
// rests on, and null means there was no record and the answer is only a rule.
export function outsideOf(card, run) {
  const outcome = run.outcome ?? run.verdict?.outcome ?? null
  const done = outcome === 'completed'
  const clean = (looked) => ({ possible: false, why: null, looked, calls: [] })
  if (run.status === 'failed' && !run.agent_pid) return clean(0) // the agent was never started
  const calls = callsOf(card, run)
  const again = done ? ', and the step already finished once, so running it again could repeat that' : ''
  const open = (calls ?? []).filter((c) => c.kind === 'write' || (run.network && c.kind === 'unknown'))
  if (calls && !calls.partial && !open.length) return clean(calls.length)
  if (open.length) {
    const [first] = open
    const says = first.kind === 'write' ? `ran "${first.what}", which ${STATE_WORDS[first.state]}` : `had network access and ran "${first.what}", which Leg cannot judge`
    return { possible: true, looked: calls.length, calls: open.slice(0, 20).map(shown), why: `its agent ${says}${open.length > 1 ? `, and ${open.length - 1} more like it` : ''}${again}` }
  }
  if (run.network) return { possible: true, looked: null, calls: [], why: done ? 'its agent had network access and already finished once, so running it again could repeat what it did outside' : 'its agent had network access and did not finish, so what it did outside is unknown' }
  if (done || /^fake/.test(run.adapter ?? '') || ['plan', 'read-only'].includes(run.mode)) return clean(null)
  return { possible: true, looked: null, calls: [], why: 'its agent stopped early and Leg cannot read its record, so what it did outside is unknown' }
}

const pidAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch { return false } }
const seen = new Map() // a run that ended does not change, and the board asks often
function outsideNow(card, run) {
  if (run.outside) return run.outside
  const key = `${card.card_id}/${run.run}/${run.updated_at ?? ''}`
  if (!seen.has(key)) { if (seen.size > 2000) seen.clear(); seen.set(key, outsideOf(card, run)) }
  return seen.get(key)
}

// The runs a person has to look into before an agent may be started where this
// card stands: each one that stopped part-way, and each one that finished the
// very step that would now be done again. → [{ run, why }]
export function lookFirst(card, { runs = readRuns(card.card_id) } = {}) {
  const at = stationIndex(card.pipeline ?? [], card.station)
  const asked = openTerminals(card).map(terminalQuestion).filter(Boolean)
  return [...asked, ...runs.filter((r, i) => {
    if (r.found) return false
    if (['launching', 'running'].includes(r.status) && pidAlive(r.supervisor_pid)) return false // still going: Leg attaches to it
    if ((r.outcome ?? r.verdict?.outcome) !== 'completed') return true
    // finished, and its verdict is still on its way to the card: nothing is started again
    if (i === runs.length - 1 && (!r.settled_at || (r.verdict && card.applied_run !== r.run && r.verdict.station === card.station && r.verdict.leg === card.leg))) return false
    const station = r.station ?? r.verdict?.station
    return !station || stationIndex(card.pipeline ?? [], station) >= at
  }).map((r) => ({ run: r.run, name: `Run ${r.run}`, adapter: r.adapter, ...outsideNow(card, r) })).filter((r) => r.possible)]
}
export const lookWhy = (first) => `${first[0].name}: ${first[0].why}${first.length > 1 ? `. ${first.length - 1} more need${first.length > 2 ? '' : 's'} a look` : ''}.`
export const lookHow = (id) => `Look where it would show, then say what you saw in the inbox, or with: leg card found ${id} --happened yes|no --evidence "what you saw"`

export class FoundError extends Error {}
function answered({ happened, evidence } = {}) {
  if (!['yes', 'no'].includes(happened)) throw new FoundError('Say what happened: yes or no.')
  const saw = String(evidence ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
  if (saw.length < 3) throw new FoundError('Say what shows it: a link, or what you saw there.')
  if (scrub(saw) !== saw) throw new FoundError('That looks like it holds a secret. Say what you saw without it.')
  return saw
}

// A person looked at the destination. What they saw is written down once, on
// every run and terminal the question was about, and nothing is started.
// → what it was recorded for, by name.
export function recordFound(id, answer, actor) {
  const { happened } = answer ?? {}
  const saw = answered(answer)
  const card = readCard(id)
  if (!card) throw new FoundError(`card not found: ${id}`)
  const open = lookFirst(card)
  const runs = readRuns(id)
  const bootedAt = Date.now() - uptime() * 1000
  for (const { run, terminal } of open) {
    if (terminal) {
      const s = readSession(terminal)
      if (isActive(s) && pidAlive(s.pid)) throw new FoundError(`The terminal ${terminal} is still working, so this can still change. End it first.`)
      continue
    }
    const r = runs.find((x) => x.run === run)
    // a pid from before the last restart belongs to somebody else now
    if (r.status !== 'exited' && Date.parse(r.updated_at ?? '') > bootedAt && pidAlive(r.agent_pid)) throw new FoundError(`The agent of run ${run} (process ${r.agent_pid}) is still running, so this can still change. End it first.`)
  }
  if (!open.length) return []
  // the ledger first: it refuses text that holds a secret, and then nothing is recorded
  ledgerAppend(id, { actor, type: 'status', station: card.station, leg: card.leg, summary: `looked outside for ${open.map((r) => r.name.toLowerCase()).join(', ')}: it ${happened === 'yes' ? 'happened' : 'did not happen'}`, body: saw })
  const at = new Date().toISOString()
  const found = { happened, evidence: saw, by: actor?.id ?? null, at }
  const terminals = open.filter((r) => r.terminal)
  if (terminals.length) {
    const now = readCard(id)
    const patch = { ...now.terminals }
    for (const t of terminals) if (!patch[t.terminal]?.clear) patch[t.terminal] = { ...terminalFacts(t.terminal), clear: true, found }
    try { ledgerUpdate(id, { patch: { terminals: patch }, expect: contentHash(now) }) } catch (err) { if (err.code === 'CARD_CHANGED') return []; throw err }
  }
  return open.filter((r) => {
    if (r.terminal) return true
    let mine = false
    updateRun(id, r.run, (cur) => { if (!cur || cur.found) return null; mine = true; return { ...cur, found } })
    return mine
  }).map((r) => r.name)
}

// What the next agent is told about it, one line per run that was looked into.
export function foundLines(id, { runs = readRuns(id) } = {}) {
  const from = Object.values(readCard(id)?.terminals ?? {}).flatMap((t) => [
    ...(t.done ?? []).map((what) => `- A terminal that worked on this ran "${what}", and it finished. Do not run it again.`),
    ...(t.answers ?? []).map(answerLine),
    ...(t.found ? [answerLine({ what: (t.ask ?? []).map((c) => c.what).slice(0, 5).join('", "') || 'what its terminal did', ...t.found })] : []),
  ])
  return [...from, ...runs.filter((r) => r.found).map((r) => {
    const what = (r.outside?.calls ?? []).map((c) => `"${c.what}"`).slice(0, 5).join(', ')
    return `- Run ${r.run} (${r.adapter})${what ? `, ${what}` : ''}: ${r.found.happened === 'yes' ? 'it happened. Do not do it again.' : 'it did not happen.'} Seen there: ${r.found.evidence}`
  })]
}

// ---- terminals --------------------------------------------------------------------------------
// The same question for `leg claude` and the others. What is different is who is
// there: a person watches, and the next agent asks before it runs a command
// unless it was started with auto-approve.
const answerLine = (a) => `- "${a.what}": ${a.happened === 'yes' ? 'it happened. Do not do it again.' : 'it did not happen.'} Seen there: ${a.evidence}`

// → the calls of the agent this terminal is on, or null when they cannot be read.
function terminalCalls(s) {
  const opts = { since: s.leg_started_at ?? null }
  try {
    if (s.agent === 'grok') {
      const files = grokRecords(homeFor('grok', s.account ?? 'default'), s.cwd, { from: Date.parse(s.leg_started_at ?? s.started_at ?? '') - 2000 })
      return files.length ? readCalls('grok', files) : null
    }
    if (s.agent === 'agy') return agyRecord(homeFor('agy', s.account ?? 'default'), s.cwd, { from: Date.parse(s.leg_started_at ?? s.started_at ?? '') - 2000, since: second(s.leg_started_at) })
    const at = s.transcript_path
    // the record the agent before this one left is not this one's
    if (!READERS[s.agent] || !at || at === s.leg_before || !existsSync(at)) return null
    return readCalls(s.agent, s.agent === 'claude' ? claudeRecords(at) : [at], opts)
  } catch { return null }
}

// Nobody asked this agent anything: it took no turn, hit no limit, and its
// client has written no conversation since it started. Any of those missing, or
// a folder that cannot be read, and it is an agent whose record is unknown.
const STORES = { claude: 'projects', codex: 'sessions', grok: 'sessions', agy: 'conversations' }
function neverAsked(s) {
  const from = Date.parse(s.leg_started_at ?? '') - 2000
  if (!STORES[s.agent] || !Number.isFinite(from) || s.limit || (s.turns ?? 0) > (s.leg_turns ?? 0)) return false
  const store = join(homeFor(s.agent, s.account ?? 'default'), STORES[s.agent])
  try { return !existsSync(store) || !readdirSync(store, { recursive: true }).some((f) => { const at = statSync(join(store, String(f))); return at.isFile() && at.mtimeMs >= from }) } catch { return false }
}

// What one terminal did outside: `ask` is what nobody saw the end of, `done`
// came back, `unsure` is what Leg cannot judge and has no clean result. Earlier
// agents of the same terminal stay in `done` and `answers`.
export function terminalOutside(s) {
  const calls = terminalCalls(s) ?? (neverAsked(s) ? [] : null)
  const writes = (calls ?? []).filter((c) => c.kind === 'write')
  // the same command, run again to the end, is how an agent recovers from an error
  const open = writes.filter((c, i) => c.state === 'unfinished' || (c.state === 'failed' && !writes.slice(i + 1).some((d) => d.key === c.key && d.state === 'finished')))
  const list = (cs) => [...new Set(cs.map((c) => c.what))]
  return {
    agent: s.agent, at: new Date().toISOString(), looked: calls && !calls.partial ? calls.length : null, found: null, answers: s.outside?.answers ?? [],
    ask: open.slice(0, 20).map(shown), unsure: list((calls ?? []).filter((c) => c.kind === 'unknown' && c.state !== 'finished')).slice(0, 10),
    done: [...new Set([...(s.outside?.done ?? []), ...list(writes.filter((c) => c.state === 'finished'))])].slice(-30),
  }
}
export const askWhy = (o) => (o.ask.length
  ? `${o.agent} ran "${o.ask[0].what}", which ${STATE_WORDS[o.ask[0].state]}${o.ask.length > 1 ? `, and ${o.ask.length - 1} more like it` : ''}`
  : `Leg cannot read what ${o.agent} did outside this machine, and the next agent would not ask before it runs a command`)

// The question on a terminal that is waiting for it, or null.
export const terminalAsks = (s) => (isActive(s) && s.status === 'waiting' && s.waiting?.type === 'outside' && s.outside && !s.outside.found ? s.outside : null)

export function recordTerminalFound(id, answer, actor) {
  const evidence = answered(answer)
  const found = { happened: answer.happened, evidence, by: actor?.id ?? null, at: new Date().toISOString() }
  let mine = null
  updateSession(id, (cur) => {
    const o = terminalAsks(cur)
    if (!o) return {}
    mine = { what: o.ask.map((c) => c.what).slice(0, 5).join('", "') || `what ${o.agent} did outside`, ...found }
    return { outside: { ...o, found, answers: [...o.answers, mine].slice(-20) } }
  })
  if (mine) appendEvent(id, { type: 'status', by: found.by, summary: `looked outside: it ${found.happened === 'yes' ? 'happened' : 'did not happen'}`, body: evidence })
  return Boolean(mine)
}

// What the next agent in the terminal is told. Empty when there is nothing to say.
export function terminalNotes(o) {
  if (!o) return ''
  const quoted = (list) => list.map((w) => `"${w}"`).join(', ')
  const lines = [
    o.done.length ? `- These already ran outside this machine, and finished: ${quoted(o.done)}. Do not run them again.` : null,
    ...o.answers.map(answerLine),
    o.looked === null && !o.found ? `- Leg could not read what ${o.agent} did outside this machine. Before you run anything that changes something there (a pull request, a release, a message, a payment), look whether it is already there and ask the person.` : null,
    o.unsure.length ? `- Leg cannot tell what these did, and they have no clean result: ${quoted(o.unsure)}. Check before you run one again.` : null,
  ].filter(Boolean)
  return lines.length ? `## Outside this machine\n\n${lines.join('\n')}` : ''
}

// The terminals that worked on a card: the one it was made from, and any that
// took it over. Each is looked at once; what it did is then kept on the card,
// because the terminal's own record can be removed.
function openTerminals(card) {
  const from = card.lineage?.from
  return [...new Set([...(from && !String(from).startsWith('card-') ? [from] : []), ...Object.keys(card.terminals ?? {})])].filter((t) => !card.terminals?.[t]?.clear)
}
function terminalFacts(id) {
  const s = readSession(id)
  if (!s) return { agent: null, looked: null, ask: [], done: [], answers: [] }
  const { agent, looked, ask, done, answers } = terminalOutside(s)
  return { agent, looked, ask, done, answers }
}
function terminalQuestion(id) {
  const o = terminalFacts(id)
  if (o.looked !== null && !o.ask.length) return null
  const why = !o.agent ? 'its record is gone, so what it did outside is unknown' : o.ask.length ? askWhy(o) : `Leg cannot read what ${o.agent} did there, so what it did outside is unknown`
  return { run: id, name: `Terminal ${id.split('-').pop()}`, terminal: id, adapter: o.agent ?? 'unknown', looked: o.looked, calls: o.ask, why }
}
// Called where an agent is started, after the question is settled.
export function keepTerminals(card) {
  const open = openTerminals(card).filter((t) => !isActive(readSession(t)))
  return open.length ? { ...card.terminals, ...Object.fromEntries(open.map((t) => [t, { ...terminalFacts(t), clear: true }])) } : null
}
