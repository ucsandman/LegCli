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
import { basename, dirname, join } from 'node:path'
import { homeFor } from './accounts.mjs'
import { contentHash } from './fsx.mjs'
import { stationIndex } from './pipeline.mjs'
import { scrub } from './redact.mjs'
import { updateRun } from './runner.mjs'
import { appendEvent, isActive, listSessions, readSession, updateSession } from './sessions.mjs'
import { cardDir, ledgerAppend, ledgerUpdate, readCard, readRuns } from './store.mjs'
import { historyFile, sameDir } from './taps/agy.mjs'
import { rollouts } from './taps/codex.mjs'

// ---- one command -----------------------------------------------------------------
// local: stays on this machine. read: asks, changes nothing. repeatable: doing
// it twice ends where doing it once did. unknown: Leg cannot tell. write: the rest.
const RANK = { local: 0, read: 1, repeatable: 2, unknown: 3, write: 4 }
const worst = (list) => list.reduce((a, b) => (RANK[b.kind] > RANK[a.kind] ? b : a), { kind: 'local', what: '' })

const SENDS = /(?:^|[-_:./\\])(?:deploy|publish|release|ship|migrat\w*|rollback|promote|provision|announce|notify|send|upload)(?:$|[-_:./\\])/i
const SCRIPT_SENDS = /(?:^|[-_:./\\])(?:destroy|push|submit)(?:$|[-_:./\\])/i
const APPLIES = /(?:^|[-_:./\\])apply(?:$|[-_:./\\])/i
const TIDIES = /(?:^|[-_:./\\])(?:lint|format|fmt|spotless|prettier|eslint|stylelint|ktlint)(?:$|[-_:./\\])/i
const HARMLESS = /^(?:test|lint|build|check|typecheck|types|format|fmt|dev|start|serve|watch|compile|clean|docs|coverage|all|install)(?:$|[-_:.])/i
const spaced = (name) => String(name).replace(/([a-z])([A-Z])/g, '$1-$2')
const nameOf = (path) => basename(String(path).replace(/\\/g, '/'))
const BUILDS = /^(?:assemble|bundle|build|compile|test|lint|package|check)(?:[-_:](?!(?:and|then|n)\b)\w+)*?[-_:]release(?:[-_:](?!(?:and|then|n)\b)\w+)*$/i
function scriptKind(script) {
  const builds = BUILDS.test(spaced(script))
  const name = builds ? spaced(script).replace(/release/gi, '') : spaced(script)
  if (SENDS.test(name) || SCRIPT_SENDS.test(name) || (APPLIES.test(name) && !TIDIES.test(name))) return 'write'
  return builds || HARMLESS.test(script) || TIDIES.test(name) ? 'local' : 'unknown'
}
const fileKind = (path) => (SENDS.test(spaced(nameOf(path))) ? 'write' : 'unknown')

// A word that can only be an act, and one that can also name a thing. The
// second kind counts when nothing before it says the call reads.
const ACT = /^(?:abort|accept|activate|add|approve|archive|assign|attach|authorize|ban|buy|cancel|clear|click|close|complete|confirm|cordon|create|deactivate|decline|delete|deploy|deregister|destroy|detach|disable|disconnect|drain|drop|edit|enable|evict|exec|execute|flush|forward|grant|import|insert|invite|invoke|join|kill|launch|leave|mark|merge|migrate|modify|move|mutate|pay|pause|publish|purchase|purge|push|put|reboot|register|reject|remove|rename|replace|reply|resend|reset|restart|restore|resume|retry|revoke|rm|rollback|rotate|save|scale|send|set|start|stop|submit|subscribe|suspend|sync|terminate|transfer|trigger|truncate|undeploy|uninstall|unsubscribe|update|upgrade|upload|upsert|wipe|write)$/i
const ACT_FIRST = new RegExp(ACT.source.replace(/\$$/, '(?:$|-)'), 'i')
const ACT_OR_THING = /^(?:block|book|call|charge|comment|follow|issue|label|like|link|lock|log|message|open|order|patch|post|record|refund|release|request|run|schedule|share|sign|store|tag|type|vote)$/i
const READ_WORD = /^(?:get|list|search|read|fetch|find|query|describe|show|view|lookup|count|check|status|inspect|guide|preview|browse|recent|retrieve|think|thinking|sequentialthinking)$/i
const ACTING_TEXT = /(?:^|[;("])\s*(?:insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|replace|call|do|exec|execute|refresh|vacuum|copy|reindex|cluster|notify)\b|\bmutation\b|\b(?:delete\s+from|(?:insert|merge)\s+into|update\s[^;]*?\bset|select\b[^;]*?\binto|(?:drop|alter|create|truncate)\s+(?:table|index|view|schema|database|role|user|function|trigger|type|sequence|extension))\b|\b(?:nextval|setval|pg_terminate_backend|pg_cancel_backend)\s*\(/i
const acts = (text) => ACTING_TEXT.test(text) || ACTING_TEXT.test(text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' '))
// Does a name somebody else chose say that it reads, and nothing else? A query
// reads only when the text it was given does; null is a text Leg cannot see.
function readsByName(name, texts = null) {
  if (/^resolve[-_](?:\w+[-_])*ids?$|^browser_(?:snapshot|take_screenshot|console_messages|network_requests|wait_for)$/i.test(name)) return true
  const words = spaced(name).split(/[^A-Za-z]+/).filter(Boolean)
  const at = words.findIndex((w) => READ_WORD.test(w))
  if (at < 0 || words.some((w) => ACT.test(w) || /^(?:and|or|then|out)$/i.test(w))) return false
  // "issue_read" names a thing and then the verb; "share_list" may share one
  if (words.slice(0, at).some((w) => ACT_OR_THING.test(w)) && !(at === words.length - 1 && /^(?:read|get|fetch)$/i.test(words[at]))) return false
  if (!words.some((w) => /^(?:query|sql)$/i.test(w)) || words.some((w) => /^(?:docs?|documentation)$/i.test(w))) return true
  return texts !== null && !texts.some(acts)
}
// what it was asked to do, when it says so beside its name
const asksToRead = (input) => Object.entries(input ?? {}).every(([k, v]) => {
  if (/^(?:body|data|payload|form|form_?data)$/i.test(k) && Object.keys(input).some((x) => /^ur[il]$/i.test(x))) return v === null || v === undefined || v === ''
  if (!/^(?:(?:http_?)?method|verb|action|operation)$/i.test(k)) return !v || typeof v !== 'object' || asksToRead(v)
  const [first, ...rest] = spaced(v).split(/[^A-Za-z]+/).filter(Boolean)
  return /^(?:head|options)$/i.test(first ?? '') || (READ_WORD.test(first ?? '') && !rest.some((w) => ACT.test(w)))
})

const LOCAL = new Set(`ls cat echo printf cd pwd pushd popd mkdir touch cp mv rm rmdir ln chmod chown head tail sed awk gawk grep egrep fgrep rg ag fd sort uniq wc cut tr tee
  diff cmp comm patch xxd od hexdump file stat du df ps top kill pkill killall sleep true false test [ [[ export set unset alias declare local return read exit trap wait break continue
  for case esac fi done function in date cal uname whoami hostname id env printenv which where whereis type command hash basename dirname realpath readlink tar zip unzip gzip gunzip xz
  jq yq less more tree seq expr bc md5sum sha1sum sha256sum base64 openssl sqlite3 eslint prettier stylelint biome tsc vitest jest mocha ava tap c8 nyc pytest tox ruff black isort mypy
  flake8 pylint pyright gcc g++ clang rustc rustfmt javac cmake ninja shellcheck hadolint cls dir del copy move ren md rd findstr tasklist taskkill clear history ffmpeg ffprobe magick
  man apropos tldr select-string select-object where-object foreach-object sort-object measure-object group-object compare-object tee-object out-file out-null out-string out-host set-location push-location pop-location
  % ? new-item remove-item copy-item move-item rename-item clear-content set-content add-content join-path split-path resolve-path test-path convertto-json convertfrom-json format-table
  format-list write-output write-host write-error write-warning start-sleep stop-process set-variable new-object add-type import-module expand-archive compress-archive`.split(/\s+/))
const GIT_LOCAL = new Set(`add am apply archive bisect blame branch bundle cat-file check-ignore checkout cherry-pick clean commit commit-tree config describe diff diff-tree difftool
  for-each-ref format-patch fsck gc grep hash-object help init log ls-files ls-tree merge merge-base merge-tree mergetool mv name-rev notes prune range-diff read-tree rebase reflog remote
  repack replace rerere reset restore rev-list rev-parse revert rm shortlog show show-ref sparse-checkout stash status switch symbolic-ref tag update-index update-ref version worktree write-tree`.split(/\s+/))
// Command-line tools that change something elsewhere unless the verb says
// otherwise. The verb is the first word, or the second after the name of a group.
const REMOTE_CLI = new Set(`vercel netlify wrangler fly flyctl heroku railway render firebase supabase neon neonctl stripe kubectl oc helm terraform tofu terragrunt pulumi ansible
  ansible-playbook aws gcloud gsutil bq az doctl linode-cli hcloud twilio slack sentry-cli eas expo surge gh glab hub jira linear shopify serverless sls sst cdk amplify cf copilot`.split(/\s+/))
const GROUP_FIRST = new Set(['aws', 'gcloud', 'az', 'doctl'])
const READ_FIRST = /^(?:get|list|ls|describe|show|view|status|logs?|plan|diff|validate|versions?|whoami|help|inspect|search|info|top|explain|cluster-info|api-resources|ps|history|outputs?|preview|checks?|pull|template|fmt|init|tail|head|cat|stat|du|lint|build|dev|watch|download|verify|completion|scan|wait|listen|synth|port-forward|proxy)$/i
const AWS_READ = /^(?:scan|query|filter-[\w-]+|wait|presign|select-object-content)$/
// a copy from a bucket to this machine
const copiesDown = ([verb, from, to]) => /^(?:cp|sync|rsync)$/.test(verb ?? '') && /^(?:s3|gs):/.test(from ?? '') && Boolean(to) && !/^(?:s3|gs):/.test(to)
// the part of a remote tool that only sets up this machine
const SETS_UP = { gcloud: /^config$/, aws: /^configure$/, kubectl: /^config$/, oc: /^config$/, helm: /^repo$/, supabase: /^(?:start|stop|gen)$/, firebase: /^emulators:/, wrangler: /^types$/ }
const ALIAS = { 'netlify-cli': 'netlify', 'firebase-tools': 'firebase', 'aws-cdk': 'cdk', 'eas-cli': 'eas' }
const READ_NEXT = /^(?:current-[\w-]+|get|list|ls|describe|show|view|status|logs?|history|versions?|info|tail|pull|diff|inspect|search|(?:get|list|describe|head|batch-get|search|lookup|read|fetch|find)-[\w-]+|[\w-]+-list)$/i
const WORKS_THERE = new Set(['eas', 'sst', 'railway']) // their build, dev and init run on the other side
const HUB_READ = /^(?:view|list|ls|status|diff|checks|checkout|download|watch|verify|clone|get|[\w-]+-list)$/i
const MAILERS = new Set(['mail', 'mailx', 'sendmail', 'mutt', 'msmtp', 'swaks', 'himalaya', 'telnet', 'nc', 'ncat', 'netcat', 'ftp', 'sftp', 'lftp', 'ssh', 'plink', 'mosh', 'send-mailmessage'])
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd'])
const RUNTIMES = new Set(['node', 'python', 'python3', 'py', 'ruby', 'perl', 'php', 'deno', 'bun', 'tsx', 'ts-node'])
const DATABASES = new Set(['psql', 'mysql', 'mariadb', 'mongosh', 'mongo', 'redis-cli', 'sqlcmd', 'cockroach', 'clickhouse-client'])
const WEB = new Set(['curl', 'wget', 'irm', 'iwr', 'invoke-restmethod', 'invoke-webrequest', 'http', 'https', 'xh', 'httpie'])
// worth reading when another program is asked to start it
const OUTWARD = new Set([...REMOTE_CLI, ...MAILERS, ...SHELLS, ...DATABASES, ...WEB, 'git', 'npm', 'pnpm', 'yarn', 'npx', 'bunx', 'docker', 'podman', 'twine', 'cargo', 'scp', 'rsync', 'make'])
// a program that only starts another one: [flags that take a value, words of its own to skip]
const WRAPPERS = {
  sudo: [['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U', '--user', '--group', '--host', '--prompt', '--chdir', '--chroot', '--command-timeout', '--other-user', '--close-from'], 0], doas: [['-u', '-C'], 0],
  command: [[], 0], exec: [['-a'], 0], nohup: [[], 0], time: [['-f', '-o', '--format', '--output'], 0], nice: [['-n', '--adjustment'], 0], env: [['-u', '-C', '--unset', '--chdir'], 0],
  stdbuf: [['-i', '-o', '-e', '--input', '--output', '--error'], 0], setsid: [[], 0], winpty: [[], 0], 'cross-env': [[], 0], flock: [['-w', '-E', '--timeout', '--wait', '--conflict-exit-code'], 1],
  timeout: [['-k', '-s', '--kill-after', '--signal'], 1], xargs: [['-I', '-n', '-P', '-L', '-d', '-a', '-s', '-E', '--max-args', '--max-procs', '--max-chars', '--delimiter', '--arg-file', '--process-slot-var'], 0], npx: [['-p', '--package'], 0], pnpx: [[], 0], bunx: [[], 0], uvx: [['--from'], 0], rtk: [[], 0], proxy: [[], 0],
}
const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'try', 'catch', 'finally'])

const LOCAL_HOST = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]*@)?(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)(?![^/?#\s]*@)/i
// a setting on the line that points a client at another machine
const ELSEWHERE = /\b(?:PGHOST(?:ADDR)?|PGSERVICE|MYSQL_HOST|DOCKER_HOST|DOCKER_CONTEXT)\s*=\s*["']?(?!localhost|127\.|\/|unix:|npipe:|default\b|desktop-)[^\s"';&|]|\bdocker\s+context\s+use\s+(?!default\b|desktop-)/i
const isUrl = (w) => /^[a-z][a-z0-9+.-]*:\/\//i.test(w)
// every address named is this machine's, and at least one is
const onlyLocal = (words) => { const at = words.filter((w) => isUrl(w) || LOCAL_HOST.test(w) || /^["']?\$/.test(w)); return at.length > 0 && at.every((w) => LOCAL_HOST.test(w)) }

const SHELL_IN_CODE = /\b(?:gh|glab) (?:pr|mr|issue|release|repo) (?:create|merge|comment|edit|close|delete)\b|\b(?:npm|pnpm|yarn|cargo) publish\b|\bgit push\b[^\n'"`]*(?:--force|-f\b)/
// modules that only work here, or that the two patterns below know; any other one may reach out
const KNOWN_MODULES = new Set(`assert buffer child_process crypto events fs module os path perf_hooks process querystring readline stream string_decoder timers url util v8 vm worker_threads zlib
  argparse ast asyncio base64 bisect collections configparser contextlib copy csv dataclasses datetime decimal difflib enum fnmatch functools glob gzip hashlib heapq html http inspect io itertools json logging
  math operator pathlib pickle platform pprint queue random re shutil signal socket sqlite3 statistics string struct subprocess sys tarfile tempfile textwrap threading time timeit tokenize traceback types typing
  unicodedata unittest urllib uuid xml zipfile zoneinfo numpy pandas matplotlib PIL yaml toml tomllib scipy openpyxl lxml bs4 cheerio typescript acorn marked esbuild vite sharp https net tls requests axios undici`.split(/\s+/))
const RUNS = /\b(?:exec\w*|spawn\w*|system|popen|subprocess|child_process|check_output|check_call|Deno\.Command)\b/i
const RUNS_IT = /\b(?:exec\w*|spawn\w*|system|popen|run|call|check_output|check_call|Command)\s*\(/gi
// The commands a piece of code starts, as far as its own texts spell them out.
function startedIn(code) {
  return [...code.matchAll(RUNS_IT)].flatMap((m) => {
    const said = []
    const next = /[\s,[]*(['"`])((?:\\.|(?!\1)[^\\])*)\1/gy
    next.lastIndex = m.index + m[0].length
    for (let t; (t = next.exec(code)); ) said.push(t[2])
    return said.length > 1 ? [given(said)] : said
  })
}
// Code handed to an interpreter on its command line or on stdin.
function codeKind(code) {
  const urls = code.match(/https?:\/\/[^\s'"`)]+/gi) ?? []
  const here = urls.length > 0 && urls.every((u) => LOCAL_HOST.test(u))
  const others = [...code.matchAll(/(?:\brequire\(|\bfrom|\bimport\s*\(?)\s*['"]([^'"]+)['"]|(?:^|[;\n])\s*(?:import|from)\s+([A-Za-z_]\w*)/g)].map((m) => m[1] ?? m[2]).filter((m) => !/^(?:node:|[./])/.test(m) && !KNOWN_MODULES.has(m))
  if (SHELL_IN_CODE.test(code)) return 'write'
  if (!here && /\bmethod\b['"`]?\s*[:=]\s*['"`]?(?:post|put|patch|delete)\b|\b(?:requests|axios|got|httpx|session|client|http|ky|superagent)\.(?:post|put|patch|delete)\b|smtplib|nodemailer|sendmail|urlopen\([^)]*data\s*=/i.test(code)) return 'write'
  if (!here && others.length && /\.\s*(?:create|send|delete|publish|post|charge|refund|upload|deploy)\w*\s*\(/i.test(code)) return 'write'
  if (here) return others.length || RUNS.test(code) ? 'unknown' : 'local'
  return others.length || /\b(?:fetch|https?|requests|axios|urllib|socket|net|websocket|undici|exec\w*|spawn\w*|system|popen|subprocess|child_process|import\(|require\(['"]\.)/i.test(code) ? 'unknown' : 'local'
}

// Split a command line into simple commands. Quoted text stays one word, and
// what sits inside $(…), backticks or a { block } comes back separately, because
// it runs too. A command that is fed by a pipe remembers the one before it. In
// PowerShell a backslash is only a letter, and the backtick is what escapes; there
// a line that begins with a text or a variable is a value, unless & calls it.
// `own` are the functions the line defines itself, `calls` the methods a command calls.
function parse(src, powershell) {
  const cmds = []
  const inner = []
  const own = []
  let called = false
  let text = false
  let words = []
  let w = null
  let q = null
  const endWord = () => { if (w !== null) words.push(w); w = null }
  let from = null
  const blocks = []
  const endCmd = (pipe = false) => {
    endWord()
    if (words.length) {
      if (from) words.from = from
      words.isValue = powershell && !called && (text || words[0].startsWith('$'))
      if (words[0] === 'function' && words[1]) own.push(words[1])
      cmds.push(words)
      from = pipe ? words : null
      called = false
    } else if (!pipe) from = null
    words = []
    text = false
  }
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
    if (c === '`' && powershell) { if (n && !'\r\n'.includes(n)) add(n); i++; continue }
    if (c === '`') {
      const end = n === '\n' || n === '\r' ? -1 : src.indexOf('`', i + 1)
      if (end > 0) { inner.push(src.slice(i + 1, end)); add('$()'); i = end } else if (n === '\n') i++
      continue
    }
    if (q === '"') { if (c === '"') q = null; else if (c === '\\' && !powershell && n && '"\\$`'.includes(n)) { add(n); i++ } else add(c); continue }
    if (c === "'" || c === '"') { if (w === null && !words.length) text = true; q = c; w ??= ''; continue }
    if (c === '{' && n === '}') { add('{}'); i++; continue }
    if (c === '{') {
      // {a,b} and ${x} are part of a word; a block has room in it
      const end = src.indexOf('}', i)
      const block = (w === null || w === '%') && /\s/.test(src.slice(i + 1, end < 0 ? src.length : end))
      blocks.push(block)
      if (block) endCmd(); else add(c)
      continue
    }
    if (c === '}') { if (blocks.length ? blocks.pop() : w === null) endCmd(); else add(c); continue }
    if (c === '\\' && !powershell) {
      if (n === '\n') i++
      else if (n && /[\s;&|()<>$"'`*?#]/.test(n)) { add(n); i++ } else add(c)
      continue
    }
    if (c === '#' && w === null) { while (i + 1 < src.length && src[i + 1] !== '\n') i++; continue }
    if (c === ' ' || c === '\t' || c === '\r') endWord()
    else if (c === '&' && (src[i - 1] === '>' || n === '>')) add(c)
    else if (c === '|' && n !== '|' && src[i - 1] !== '|') endCmd(true)
    else if (';&|\n()'.includes(c)) {
      if (c === '(' && w !== null && powershell) words.calls = [...(words.calls ?? []), w]
      if (c === '(' && w !== null && !words.length && /^\(\s*\)/.test(src.slice(i, i + 20))) own.push(w)
      endCmd()
      if (c === '&' && powershell) called = true
    } else add(c)
  }
  endCmd()
  return { cmds, inner, own }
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

const PLAIN_FLAG = /^--?(?:force|force-with-lease|prod|production|yes|draft|all|tags|mirror|delete|fill|web|dry-run|rm|it|[yq])$/
const PLAIN_VALUE = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|public|latest|next|beta|production|preview|main|master|origin|patch|minor|major)$/i
const SETTINGS = /(?:^|[:_-])(?:env|config|secrets?|variables?|vars?|credentials?|login|auth|tokens?|passw\w*|kv|set)(?:$|[:_-])/i
const SETTING_VERB = /^(?:add|set|put|get|rm|remove|delete|unset|ls|list|pull|push|create|update|edit|import|export|use|rotate|login|logout|status)$/
const shownUrl = (w) => { try { const u = new URL(w); return `${u.protocol}//${u.host}${u.pathname === '/' && !u.search ? '' : '/…'}` } catch { return '…' } }
// Enough of a command to recognise it, and never its data: what it was given
// may be a secret. An address keeps its host alone, because the rest can be a key.
function tell(words) {
  const keys = DATABASES.has(words[0]) || words[0] === 'sshpass'
  // behind a word for settings come the setting's name and then its value
  const settings = words.slice(0, 4).findIndex((w, i) => i && !w.startsWith('-') && SETTINGS.test(w))
  const script = words.findIndex((w) => /\.(?:sh|bash|ps1|[cm]?[jt]s|py|rb|pl|php|bat|cmd)$/i.test(w))
  const named = words.findIndex((w, i) => settings > 0 && i > settings && /^[A-Z][A-Z0-9_]*$/.test(w) && !PLAIN_VALUE.test(w))
  const shown = words.slice(0, 6).map((w, i) => {
    const flag = words[i - 1]
    if (!i) return w
    if (isUrl(w)) return shownUrl(w)
    if (w.startsWith('--')) return w.includes('=') ? `${w.split('=')[0]}=…` : w
    if (w.startsWith('-')) return /^-(?:X[A-Z]+|[A-Za-z]|Method|Uri|Body|Headers|FilePath|File|ArgumentList|Command)$/.test(w) || (!keys && /^-[A-Za-z]{2,4}$/.test(w)) ? w : `${w.slice(0, 2)}…`
    if (flag.startsWith('-') && flag !== '--' && !flag.includes('=') && !PLAIN_FLAG.test(flag) && !PLAIN_VALUE.test(w)) return '…'
    if (script >= 0 && i > script && !PLAIN_VALUE.test(w)) return '…'
    if (settings > 0 && i > settings && i !== named && !PLAIN_VALUE.test(w) && !(i === settings + 1 && SETTING_VERB.test(w))) return '…'
    if (/:[^/\\]*@/.test(w) || !/^[\w@./:\\+$%-]+$/.test(w) || /^(?=.*\d)(?=.*[A-Za-z])[\w+/-]{20,}$/.test(w)) return '…'
    if (WEB.has(words[0]) && w.includes('/')) return `${w.split('/')[0]}/…`
    if (/^(?:[A-Za-z]:[\\/]|[/~])/.test(w)) return `…/${nameOf(w)}`
    return w.length > 60 ? `${w.slice(0, 40)}…` : w
  })
  return scrub(shown.join(' ')).replace(/( …)+$/, '').slice(0, 120)
}

const flagValue = (args, ...names) => { for (let i = 0; i < args.length; i++) for (const f of names) { if (args[i] === f) return args[i + 1] ?? ''; if (args[i].startsWith(`${f}=`)) return args[i].slice(f.length + 1) } return null }
const plain = (args) => args.filter((a) => !a.startsWith('-'))
const NO_VALUE = /^(?:--|-[Avyqid]|--(?:debug|verbose|quiet|yes|force|json|prod|production|all|all-namespaces|no-[\w-]+|dry-run|watch|follow|draft|web|silent|non-interactive))$/
const isValue = (args, i) => i > 0 && !args[i].startsWith('-') && args[i - 1].startsWith('-') && !args[i - 1].includes('=') && !NO_VALUE.test(args[i - 1])
// -h is also a host and --version also picks one, and what follows -- is for another program
const ownArgs = (args) => (args.includes('--') ? args.slice(0, args.indexOf('--')) : args)
const asksHelp = (all) => { const args = ownArgs(all); return args.includes('--help') || args.at(-1) === '-h' || ['help', '--version'].includes(args[0]) }
const onlyTries = (args) => ownArgs(args).some((a) => /^--dry-?run(?:=(?:client|server|true))?$/.test(a))

const gitWords = (args) => { let i = 0; while (i < args.length && args[i].startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i]) ? 2 : 1; return args.slice(i) }
function gitKind(args) {
  const [sub, ...rest] = gitWords(args)
  if (!sub) return 'local'
  if (sub === 'push') {
    if (rest.some((a) => a === '--dry-run' || a === '-n')) return 'read'
    return rest.some((a) => /^--(?:force|delete|mirror|prune)/.test(a) || /^-[a-zA-Z]*[fd]/.test(a) || /^[+:]/.test(a)) ? 'write' : 'repeatable'
  }
  if (sub === 'submodule' && plain(rest)[0] === 'foreach') return 'local'
  if (['fetch', 'pull', 'clone', 'ls-remote', 'submodule'].includes(sub)) return 'read'
  if (sub === 'lfs') return rest[0] === 'push' ? 'repeatable' : 'read'
  return GIT_LOCAL.has(sub) ? 'local' : /^send-/.test(sub) || /^(?:push|dcommit|submit)$/.test(plain(rest)[0] ?? '') ? 'write' : 'unknown'
}
// the commands git is asked to start itself
function gitStarts(args) {
  const [sub, ...rest] = gitWords(args)
  const after = (word) => rest.slice(rest.indexOf(word) + 1)
  return [
    ...args.map((a) => /^(?:alias\.[\w-]+=)?!(.+)$/s.exec(a)?.[1]),
    ...(['rebase', 'difftool', 'mergetool'].includes(sub) ? rest.map((a, i) => (['-x', '--exec', '--extcmd'].includes(a) ? rest[i + 1] : /^(?:--exec=|--extcmd=|-x)(.+)$/s.exec(a)?.[1])) : []),
    sub === 'submodule' && rest.includes('foreach') ? after('foreach').filter((a, i) => i || !a.startsWith('--')).join(' ') : null,
    sub === 'bisect' && rest[0] === 'run' ? after('run').join(' ') : null,
  ].filter(Boolean)
}

const CURL_VALUE = /^(?:-[a-zA-Z]*[odHuAbcemTFwKxrEQYX]|--(?:output|header|data(?:-\w+)*|json|form(?:-\w+)?|user|user-agent|cookie|cookie-jar|referer|max-time|connect-timeout|retry(?:-\w+)*|write-out|upload-file|request|cacert|cert|key|proxy|resolve|limit-rate|url-query|post-data|post-file|body-data|output-document))$/
// -sX POST, -XPOST and -sSfd @file: the letters of curl's short flags, up to the one that takes a value
const CURL_TAKES = new Set('odHuUAbcemTFwKxrEQYXCDPtyz')
function curlShorts(args) {
  const out = new Map()
  for (let i = 0; i < args.length; i++) {
    if (!/^-[^-]/.test(args[i])) { if (CURL_VALUE.test(args[i])) i++; continue }
    const letters = args[i].slice(1)
    const at = [...letters].findIndex((c) => CURL_TAKES.has(c))
    for (const c of at < 0 ? letters : letters.slice(0, at)) out.set(c, '')
    if (at >= 0) out.set(letters[at], letters.slice(at + 1) || (args[++i] ?? ''))
  }
  return out
}
function webKind(prog, args) {
  const curl = ['curl', 'wget'].includes(prog)
  const short = prog === 'curl' ? curlShorts(args) : new Map()
  const named = args.findIndex((a) => /^-(?:me|cu)[a-z]*(?::|$)/i.test(a)) // -Method, or as much of it as PowerShell needs
  const method = named >= 0 ? args[named].split(':')[1] || args[named + 1] || 'unknown'
    : curl ? flagValue(args, '--request', '--method') ?? short.get('X') ?? null : null
  const sends = curl && !short.has('G') && !args.includes('--get') && (['d', 'F', 'T'].some((c) => short.has(c)) || args.some((a) => /^--(?:data|json|form|upload-file|post-|body-)/.test(a)))
  const places = args.filter((a, i) => !a.startsWith('-') && !(i && CURL_VALUE.test(args[i - 1])))
  const here = curl ? places.length > 0 && places.every((a) => LOCAL_HOST.test(a)) : onlyLocal(args)
  if (here || (asksHelp(args) && !args.some(isUrl))) return 'local'
  if (method && !/^(?:get|head|options)$/i.test(method)) return 'write'
  return sends || (!curl && args.some((a) => /^@[A-Za-z_]/.test(a))) ? 'write' : 'read'
}

function hubKind(args) { // gh, glab
  const a = args.filter((x, i) => !['-R', '--repo'].includes(x) && !['-R', '--repo'].includes(args[i - 1]))
  const [group, verb] = plain(a)
  if (asksHelp(a) || !group) return 'read'
  if (group === 'api') {
    const method = flagValue(a, '-X', '--method') ?? a.map((x) => /^-X(.+)$/.exec(x)?.[1]).find(Boolean)
    if (method) return /^(?:get|head)$/i.test(method) ? 'read' : 'write'
    const fields = a.some((x) => /^(?:-f|-F|--field|--raw-field|--input)/.test(x))
    // a query whose text can be read, and that says it is one
    const query = a.map((x) => /^(?:-[fF])?query=(.*)$/s.exec(x)?.[1]).find((x) => x !== undefined) ?? ''
    return !fields || (verb === 'graphql' && /^\s*(?:query\b|\{|fragment\b)/.test(query) && !/\bmutation\b/.test(query)) ? 'read' : 'write'
  }
  if (group === 'label' && verb === 'clone') return 'write'
  return ['search', 'status', 'version', 'completion', 'browse', 'co'].includes(group) || !verb || HUB_READ.test(verb) ? 'read' : 'write'
}

function packageKind(prog, given) { // npm, pnpm, yarn, bun
  const args = given.filter((_, i) => !['-w', '--workspace', '-F', '--filter', '--prefix', '-C', '--dir', '--cwd', '--registry', '--tag', '--otp', '--access', '--loglevel', '--userconfig', '--cache'].includes(given[i - 1]))
  const [sub, next] = plain(args)
  if (prog === 'yarn' && ['workspace', 'npm'].includes(sub)) return packageKind(sub === 'npm' ? 'npm' : prog, plain(args).slice(sub === 'npm' ? 1 : 2))
  if (!sub) return prog === 'bun' ? 'local' : 'read'
  if (/^(?:publish|unpublish|deprecate|access|owner|team|token|dist-tag|hook|org|star|unstar)$/.test(sub)) return onlyTries(args) || asksHelp(args) || /^(?:ls|list|get)$/.test(next ?? '') ? 'read' : 'write'
  if (/^(?:ci|i|install|add|update|up|upgrade|view|info|show|search|outdated|audit|ping|whoami|fund|create)$/.test(sub)) return 'read'
  if (/^(?:run|run-script|rum|urn)$/.test(sub)) return next ? scriptKind(next) : 'local'
  if (/^(?:t|tst|pack|init|ls|list|ll|la|config|cache|root|prefix|rebuild|prune|dedupe|link|unlink|uninstall|remove|rm|version|why|explain|bin|doctor|workspaces?|store|patch)$/.test(sub)) return 'local'
  return scriptKind(sub)
}

const SQL_ACTS = /\b(?:insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|call|do|copy|set|into|vacuum|reindex|refresh|nextval|setval|pg_terminate_backend|pg_cancel_backend)\b/i
const sqlReads = (sql) => { const all = sql.split(';').filter((s) => s.trim()); return all.length > 0 && all.every((s) => /^\s*(?:(?:select|show|explain|describe|with|values)\b|\\[dl])/i.test(s) && !SQL_ACTS.test(s)) }
function databaseKind(prog, args, { stdin, unseen, elsewhere }) {
  const host = flagValue(args, '-h', '--host', '-S') ?? args.map((a) => /^-h(.+)$/.exec(a)?.[1] ?? /\bhost(?:addr)?=(\S+)/.exec(a)?.[1]).find(Boolean) ?? null
  const places = [host, ...args.filter((a) => isUrl(a) || a.startsWith('$')), ...args.map((a) => /^(?:--[\w-]+=|-d)([a-z][\w+.-]*:\/\/.*)$/i.exec(a)?.[1])].filter((a) => a !== null && a !== undefined)
  const remote = elsewhere || places.some((a) => !LOCAL_HOST.test(a) && !a.startsWith('/'))
  // with no host on the line, psql and mysql go where their settings say
  if (!remote && (places.length || !['psql', 'mysql', 'mariadb'].includes(prog))) return 'local'
  const sql = [...stdin]
  let unread = unseen
  args.forEach((a, i) => {
    const attached = /^--(?:command|execute|eval|query)=(.*)$/s.exec(a)
    if (attached) sql.push(attached[1])
    else if (/^--(?:command|execute|eval|query)$|^-[a-zA-Z]*[ceQ]$/.test(a)) sql.push(args[i + 1] ?? '')
    else if (/^-[a-zA-Z]*f$|^--file/.test(a) || /^-\S*\s/.test(a)) unread = true
  })
  const reads = sql.length > 0 && !unread && sql.every(sqlReads)
  return remote ? (reads ? 'read' : 'write') : reads || (!sql.length && !unread) ? 'local' : 'unknown'
}

function dockerKind(args, elsewhere) {
  let i = 0
  let there = elsewhere
  while (i < args.length && args[i].startsWith('-')) {
    if (/^(?:-H|--host|-c|--context)(?:=|$)/.test(args[i])) there ||= !/^(?:unix:|npipe:|default$|desktop-)/.test(args[i].split('=')[1] ?? args[i + 1] ?? '')
    i += /^(?:-H|--host|-c|--context|--config|-l|--log-level)$/.test(args[i]) ? 2 : 1
  }
  const pos = plain(args.slice(i))
  const composed = pos[0] === 'compose' ? args.slice(i).filter((a, k, all) => !a.startsWith('-') && !isValue(all, k)) : []
  if (there) return /^(?:ps|images|logs|inspect|info|version|stats|top|events|history|search|diff)$/.test(pos[0] ?? 'info') ? 'read' : 'write'
  if (pos[0] === 'push' || pos[1] === 'push' || composed[1] === 'push' || args.includes('--push') || args.some((a) => /(?:^|[=,])(?:type=registry|push=true)(?:,|$)/.test(a))) return 'write'
  if (pos[0] === 'buildx' && pos[1] === 'imagetools' && pos[2] === 'create') return 'write'
  return /^(?:run|exec|compose|start|stack|service)$/.test(pos[0] ?? '') ? 'unknown' : /^(?:pull|search|login)$/.test(pos[0] ?? '') ? 'read' : 'local'
}

const cliKind = (prog, args) => {
  if (asksHelp(args) || onlyTries(args)) return 'read'
  // the value of a flag is not the verb, and a verb taken for such a value still counts
  if (args.some((a, i) => isValue(args, i) && ACT.test(a))) return 'write'
  const pos = args.filter((a, i) => !a.startsWith('-') && !isValue(args, i)).map((a) => (/^[\w-]+(?::[\w-]+)+$/.test(a) ? a.split(':').pop() : a))
  if (!pos.length) return prog === 'vercel' ? 'write' : 'read'
  if (copiesDown(prog === 'aws' ? pos.slice(1) : pos) || SETS_UP[prog]?.test(plain(args)[0] ?? '') || SETS_UP[prog]?.test(pos[0])) return 'read'
  if (GROUP_FIRST.has(prog)) {
    const reads = (p) => READ_NEXT.test(p) || (prog === 'aws' ? AWS_READ.test(p) : p === 'read')
    const verbs = pos.slice(1, prog === 'aws' ? 2 : 5)
    return (pos.length === 1 ? READ_FIRST.test(pos[0]) : verbs.some(reads) && !verbs.some((p) => ACT.test(p))) ? 'read' : 'write'
  }
  if (READ_FIRST.test(pos[0])) return WORKS_THERE.has(prog) && /^(?:build|dev|init)$/i.test(pos[0]) ? 'write' : 'read'
  return !ACT_FIRST.test(pos[0]) && READ_NEXT.test(pos[1] ?? '') ? 'read' : 'write'
}

// a method that sends, whatever object it is called on
const SENDING_METHOD = /^(?:send(?!keys)|upload|post|put|patch|publish|delete\w*async|executenonquery)/i

// One simple command → [{ kind, what }], more than one when it starts others.
function one(raw, ctx) {
  const { bodies, shell, elsewhere } = ctx
  const powershell = shell === 'powershell'
  const bare = (w) => nameOf(w).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '')
  let isValue = raw.isValue
  let wrapped = false
  const method = (raw.calls ?? []).map((w) => /\$[\w:]+(?:\.\w+)*\.(\w+)$/.exec(w)?.[1]).find((m) => SENDING_METHOD.test(m ?? ''))
  if (method) return [{ kind: 'write', what: `$….${method}(…)` }]
  const stdin = []
  let input = null
  let words = []
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i]
    if (w.startsWith('\u0001')) { if (w.length > 1) stdin.push(bodies[Number(w.slice(1))]); continue }
    const m = /^(?:\d*|&)(<<<|<>|>>|>\||>|<)(.*)$/.exec(w)
    if (!m) { words.push(w); continue }
    const target = m[2] || raw[++i]
    if (m[1] === '<<<' && target) stdin.push(target)
    if (m[1] === '<') input = target
  }
  for (;;) {
    const [w, second] = words
    if (w === undefined) return stdin.length ? [{ kind: 'unknown', what: 'input to a command Leg could not read' }] : []
    if (KEYWORDS.has(w) || /^[A-Za-z_]\w*\+?=/.test(w)) { words = words.slice(1); continue }
    // $x = …, where a single word is only a value
    const set = /^\$[\w:.]+(?:[-+*/]?=(.*))?$/s.exec(w)
    if (set && (set[1] !== undefined || /^[-+*/]?=$/.test(second ?? ''))) {
      words = set[1] === undefined ? words.slice(2) : [set[1], ...words.slice(1)].filter(Boolean)
      if (words.length === 1 && !/[\\/]/.test(words[0]) && !OUTWARD.has(bare(words[0]))) return []
      isValue = false
      continue
    }
    if (w === 'command' && /^-[vV]/.test(second ?? '')) return [] // only asks where it is
    const wrap = WRAPPERS[w.toLowerCase()]
    if (!wrap || words.length === 1) break
    let i = 1
    while (i < words.length && words[i].startsWith('-')) i += wrap[0].includes(words[i]) ? 2 : 1
    const rest = words.slice(i + wrap[1])
    if (!rest.length) break
    words = rest
    wrapped = true
  }
  const [program, ...args] = words
  const named = bare(program).replace(/(.)@[\w.^~-]+$/, '$1') // wrangler@latest
  const prog = ALIAS[named] ?? named
  const is = (kind) => [{ kind, what: tell([prog, ...args]) }]
  const nested = (text, as = shell) => judgeAll(String(text), { ...ctx, shell: as, depth: ctx.depth + 1 })
  const codeRuns = (code) => worst([{ kind: codeKind(code) }, ...startedIn(code).flatMap((c) => nested(c, 'bash')).filter((r) => r.kind === 'write')]).kind
  // the commands this one is asked to start, as words of its own or as one text
  const starts = (list) => {
    const at = list.findIndex((a) => !a.startsWith('@') && OUTWARD.has(bare(a))) // @scope/gh is a package
    return [...(at < 0 ? [] : one(list.slice(at), ctx)), ...list.filter((a) => /\s/.test(a) && OUTWARD.has(bare(a.trim().split(/\s+/)[0]))).flatMap((a) => nested(a))]
  }
  // what a pipe hands over, when the line says it
  const [feeder, ...fed] = raw.from ?? ['']
  const spoken = /^(?:echo|printf|write-output)$/.test(bare(feeder)) ? fed.filter((a) => !/^-[neE]+$/.test(a)).join(' ') : null
  const piped = /^(?:cat|type|get-content|gc)$/.test(bare(feeder)) ? plain(fed)[0] : input

  if (isValue || (powershell && /^\.[A-Za-z]\w*$/.test(program)) || (/^[\d.]+$/.test(program) && (powershell || !args.length))) return []
  // a program whose name is in a variable: what the line put there, or what the name says
  const variable = /^\$(?:env:)?\{?(\w+)\}?$/i.exec(program)?.[1]
  if (variable && ctx.vars.has(variable)) return nested(`${ctx.vars.get(variable)} ${given(args)}`)
  if (variable && args.length && OUTWARD.has(variable.toLowerCase())) return one([variable.toLowerCase(), ...args], ctx)
  if (!args.length && (variable || program === '$()')) return is('unknown')
  if (ctx.own.includes(program) && !OUTWARD.has(prog)) return starts(args)
  if (wrapped && /\s/.test(program)) return nested([program, given(args)].join(' '))
  if (powershell && prog === 'sls') return is('local') // Select-String
  if (SHELLS.has(prog)) {
    const windows = /^(?:pwsh|powershell|cmd)$/.test(prog)
    const as = windows ? 'powershell' : 'bash'
    if (windows && args.some((a) => /^-(?:e|ec|enc\w*)$/i.test(a))) return is('write') // encoded, so nobody can read it
    const at = args.findIndex((a) => (prog === 'cmd' ? /^\/[ck]$/i : /^-(?:[a-z]*c|command)$/i).test(a))
    if (at >= 0 && args[at + 1] !== undefined) return nested(windows ? args.slice(at + 1).join(' ').replace(/^\s*"([^"]*)"/, prog === 'cmd' ? '$1' : '$&') : args[at + 1], as)
    if (stdin.length) return stdin.flatMap((s) => nested(s, as))
    const file = plain(args)[0] ?? piped
    if (!file && spoken) return [...is('unknown'), ...nested(spoken, as)]
    return is(args.includes('-n') || asksHelp(args) ? 'local' : file ? fileKind(file) : 'unknown')
  }
  if (prog === 'eval' || prog === 'iex' || prog === 'invoke-expression') return [...(!args.length || args.some((a) => a.includes('$')) ? is('unknown') : []), ...nested(args.join(' '))]
  if (prog === 'source' || prog === '.') return is(/activate|env|rc$|profile/.test(args[0] ?? '') ? 'local' : fileKind(args[0] ?? ''))
  if (prog === 'find') {
    const each = args.flatMap((a, i) => { if (!/^-(?:exec|ok)(?:dir)?$/.test(a)) return []; const rest = args.slice(i + 1); const end = rest.findIndex((x) => x === ';' || x === '+'); return [end < 0 ? rest : rest.slice(0, end)] })
    return each.length ? each.flatMap((c) => one(c, ctx)) : is('local')
  }
  if (RUNTIMES.has(prog)) {
    const code = flagValue(args, '-e', '-p', '-pe', '-c', '--eval', '--print', '-r')
    if (args.some((a) => /^--test(?:$|[-=])/.test(a)) || args[0] === 'test' || args.some((a) => ['-v', '-V', '--version', '--check', '--help'].includes(a))) return is('local')
    if (code !== null && prog !== 'deno') return is(codeRuns(code))
    if (stdin.length) return is(worst(stdin.map((s) => ({ kind: codeRuns(s) }))).kind)
    if (spoken && !plain(args).length) return is(codeRuns(spoken))
    const mod = flagValue(args, '-m')
    if (mod === 'twine') return one(['twine', ...args.slice(args.indexOf(mod) + 1)], ctx)
    if (mod) return is(/^(?:pytest|unittest|venv|compileall|json\.tool|black|ruff|mypy|build|doctest|timeit)$/.test(mod) ? 'local' : mod === 'pip' ? 'read' : 'unknown')
    if (prog === 'bun') return is(packageKind(prog, args))
    const file = plain(args).find((a) => a !== 'run') ?? piped
    return is(file ? fileKind(file) : 'unknown')
  }
  if (prog === 'git') return [...is(gitKind(args)), ...gitStarts(args).flatMap((c) => nested(c, 'bash'))]
  if (prog === 'gh' || prog === 'glab') return is(hubKind(args))
  if (['curl', 'wget', 'invoke-restmethod', 'irm', 'invoke-webrequest', 'iwr'].includes(prog)) return is(webKind(prog, args))
  if (['http', 'https', 'xh', 'httpie'].includes(prog)) return is(onlyLocal(args) ? 'local' : args.some((a) => /^(?:post|put|patch|delete)$/i.test(a) || /^[\w.-]+:?=/.test(a)) ? 'write' : 'read')
  if (['npm', 'pnpm', 'yarn'].includes(prog)) {
    const [sub] = plain(args)
    return ['exec', 'dlx', 'x'].includes(sub) ? one(args.slice(args.indexOf(sub) + 1).filter((a, i) => i || a !== '--'), ctx) : is(packageKind(prog, args))
  }
  const db = { stdin: spoken ? [...stdin, spoken] : stdin, unseen: Boolean(input || (raw.from && !spoken)), elsewhere }
  if (DATABASES.has(prog)) return is(databaseKind(prog, args, db))
  if (/^(?:pg_dump|pg_restore|mysqldump|mongodump)$/.test(prog)) return is(prog === 'pg_restore' ? databaseKind(prog, args, db) : 'read')
  if (/^(?:prisma|drizzle-kit|knex|alembic|flyway|liquibase|sequelize|typeorm|dbmate|goose)$/.test(prog)) return is(/^(?:generate|format|validate|studio|check|status|history|current|info|introspect|new|create|make|revision|heads|branches|migrate:(?:make|status|list)|migration:(?:create|generate|show))$/.test(plain(args)[0] ?? '') ? 'local' : 'write')
  if (['docker', 'podman', 'docker-compose'].includes(prog)) {
    const kind = dockerKind(prog === 'docker-compose' ? ['compose', ...args] : args, elsewhere)
    return kind === 'unknown' ? [...is(kind), ...starts(args)] : is(kind)
  }
  if (prog === 'scp' || prog === 'rsync') return is(args.some((a) => /^(?:[^/\\:]{2,}:|rsync:)/.test(a) && !a.startsWith('-')) ? 'write' : 'local')
  if (MAILERS.has(prog)) return is(args.includes('-V') || (/^n(?:c|cat|etcat)$/.test(prog) && args.some((a) => /^-[a-y]*z/.test(a))) ? 'local' : 'write')
  if (prog === 'declick') { const pos = plain(args); return is(pos[0] === 'run' ? (READ_NEXT.test(pos[2] ?? '') || readsByName(pos[2] ?? '', args) ? 'read' : 'write') : /^(?:list|describe|web|help)$/.test(pos[0] ?? 'help') || pos[1] === 'tree' ? 'read' : 'write') }
  if (['make', 'just', 'task', 'rake', 'gradle', 'gradlew', 'mvn', 'mvnw', 'ant'].includes(prog)) return is(worst([...plain(args).filter((a) => !a.includes('=')), ...(plain(args).length ? [] : ['all'])].map((a) => ({ kind: scriptKind(/^gradlew?$/.test(prog) ? a.split(':').pop() : a) }))).kind)
  if (prog === 'dotnet' && plain(args)[0] === 'publish') return is(args.some((a) => /PublishProfile|PublishContainer|ContainerRegistry|WebPublishMethod/i.test(a)) ? 'write' : 'local')
  if (['cargo', 'go', 'dotnet', 'poetry', 'uv', 'pip', 'pip3', 'pipx', 'gem', 'bundle', 'composer', 'twine', 'hatch', 'flit', 'rustup', 'brew', 'apt', 'apt-get', 'winget', 'choco', 'scoop', 'corepack', 'nvm'].includes(prog)) {
    const pos = plain(args)
    if (pos.slice(0, 2).some((p) => /^(?:publish|push|upload|yank|owner)$/.test(p)) && !onlyTries(args)) return is('write')
    return is(/^(?:run|x|exec)$/.test(pos[0] ?? '') ? 'unknown' : /^(?:install|add|update|upgrade|fetch|get|search|download|sync|restore|tap)$/.test(pos[0] ?? '') ? 'read' : 'local')
  }
  if (REMOTE_CLI.has(prog)) return is(cliKind(prog, args))
  if (LOCAL.has(prog) || /^get-[a-z]+$/.test(prog)) return is('local')
  if (prog === 'start-process' || prog === 'start') return [...is('unknown'), ...starts(args.flatMap((a) => a.split(/[,\s]+/)).filter((a) => a && !/^-(?:file|arg|wait|nonew|pass|work|window|verb)/i.test(a)))]
  // a file of the project's own, a program nobody listed, or one whose name is in a variable
  const sends = plain(args).slice(0, 3).some((a) => /^(?:deploy|publish|release|migrate|rollback|promote|provision|send|upload)$/i.test(a) || (program.startsWith('$') && ACT.test(a)))
  return [...is(sends ? 'write' : fileKind(program)), ...starts(args)]
}

const HERE_STRING = /@(['"])\r?\n[\s\S]*?\r?\n\1@/
function judgeAll(src, { shell, depth = 0, elsewhere = false, own = [], vars = new Map() }) {
  if (depth > 6) return [{ kind: 'unknown', what: 'a command nested too deep to read' }]
  const powershell = shell === 'powershell'
  const { text, bodies } = powershell ? { text: src.replace(new RegExp(HERE_STRING, 'g'), "'…'"), bodies: [] } : takeBodies(src)
  const { cmds, inner, own: defined } = parse(text, powershell)
  const set = new Map(vars)
  for (const c of cmds) {
    const names = /^(?:export|local|declare|readonly)$/.test(c[0]) ? c.slice(1) : c
    if (names.every((w) => /^[A-Za-z_]\w*=/.test(w))) for (const w of names) set.set(w.split('=')[0], w.slice(w.indexOf('=') + 1))
    else if (/^\$\w+$/.test(c[0]) && c[1] === '=') set.set(c[0].slice(1), c.slice(2).join(' '))
  }
  const ctx = { bodies, shell, depth, own: [...own, ...defined], vars: set, elsewhere: elsewhere || ELSEWHERE.test(src) }
  return [...cmds.flatMap((c) => one(c, ctx)), ...inner.flatMap((t) => judgeAll(t, { ...ctx, depth: depth + 1 }))]
}
// Lines only PowerShell has: a variable that is set with its $, or a Verb-Noun to start with.
const LOOKS_POWERSHELL = /(?:^|[;\n{(|])\s*(?:\$[\w:.]+\s*[-+*/]?=(?!=)|(?:Get|Set|New|Remove|Select|Where|ForEach|Write|Test|Invoke|Start|Stop|Out|Join|Split|Copy|Move|ConvertTo|ConvertFrom|Measure|Sort|Format|Add|Import|Export)-[A-Z]\w+)/
// Which shell a line is for is known when the tool says it. When it does not, a
// quote after a backslash can mean two things, and the worse reading counts.
export function judgeCommand(src, shell = null) {
  const text = String(src ?? '')
  const unclear = /[\w.)]\\["']\s*(?:[;|&\n]|$)/.test(text) && !/\b(?:ba|z|da|k)?sh(?:\.exe)?["']?\s+-\w*c\b/.test(text)
  const ways = shell ? [shell] : HERE_STRING.test(text) || (LOOKS_POWERSHELL.test(text) && !HEREDOC.test(text)) ? ['powershell'] : unclear ? ['bash', 'powershell'] : ['bash']
  return worst(ways.flatMap((way) => judgeAll(text, { shell: way })))
}
export const commandKind = (src) => judgeCommand(src).kind

// ---- one tool call ------------------------------------------------------------------
const SHELL_TOOLS = new Set(['bash', 'powershell', 'monitor', 'run_terminal_command', 'run_command', 'exec_command', 'shell', 'shell_command', 'local_shell'])
const LOCAL_TOOLS = new Set(`read write edit multiedit notebookedit glob grep ls lsp todowrite todoread task agent skill toolsearch askuserquestion enterplanmode exitplanmode enterworktree exitworktree
  bashoutput killshell killbash taskcreate taskupdate taskget tasklist taskoutput taskstop structuredoutput listagents readnotifications workflow schedulewakeup reportfindings
  read_file write_file edit_file search_replace str_replace create_file delete_file move_file list_dir list_files view_image view_file write_stdin apply_patch update_plan wait todo_write search_tool
  write_to_file replace_file_content multi_replace_file_content grep_search find_by_name manage_task schedule ask_question finish
  get_command_or_subagent_output spawn_subagent spawn_agent wait_agent sendmessage send_message followup_task interrupt_agent list_agents list_agent_models sleep clock__curr_time`.split(/\s+/))
const READ_TOOLS = new Set(['webfetch', 'websearch', 'web_search', 'web_fetch', 'web_search_call', 'search_web', 'read_url_content', 'listmcpresourcestool', 'readmcpresourcetool', 'readmcpresourcedirtool'])
const given = (input) => (Array.isArray(input) ? input.map((a) => (/[^\w@%+=:,./\\-]/.test(a) ? `'${String(a).replace(/'/g, `'\\''`)}'` : a)).join(' ') : String(input ?? ''))
const strings = (v) => (v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [String(v ?? '')])
const textsIn = (input) => (input === undefined ? null : strings(input))
export function judgeTool(name, input) {
  const tool = String(name ?? '').toLowerCase()
  if (SHELL_TOOLS.has(tool)) return judgeCommand(given(input?.command ?? input?.cmd ?? input?.script), { bash: 'bash', monitor: 'bash', powershell: 'powershell' }[tool])
  if (tool === 'use_tool' && input?.tool_name) return judgeTool(`mcp__${String(input.tool_name).replace(/^mcp__/, '')}`, input.tool_input)
  const what = scrub(String(name ?? 'a tool with no name')).slice(0, 80)
  if (LOCAL_TOOLS.has(tool)) return { kind: 'local', what }
  if (READ_TOOLS.has(tool)) return { kind: 'read', what }
  // somebody else's tool: believed to be harmless only when its own name says it reads, and says nothing else
  return { kind: /^mcp__/.test(tool) && readsByName(String(name).split('__').pop(), textsIn(input)) && asksToRead(input) ? 'read' : 'write', what }
}
export const toolKind = (name, input) => judgeTool(name, input).kind

// ---- a record of calls ----------------------------------------------------------------
const jsonLines = (text) => String(text).split('\n').flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : [] } catch { return [] } })
// A line that was cut off, which may be the one that matters. Words the client
// printed in between are not.
const isTorn = (l) => { if (!/^\s*\{|\0/.test(l)) return false; try { JSON.parse(l); return false } catch { return true } }
const asText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('\n') : c == null ? '' : JSON.stringify(c))
const keyOf = (input) => createHash('sha256').update(typeof input === 'string' ? input : JSON.stringify(input ?? null)).digest('hex').slice(0, 16)
const args = (raw) => { if (raw && typeof raw === 'object') return raw; try { return JSON.parse(raw) ?? {} } catch { return {} } }
// The client's own words for a call it stopped before it started. Anything else
// that went wrong may have gone wrong on the way back.
const NEVER_RAN = /^(?:<tool_use_error>)?\s*(?:PreToolUse:|The server-side auto mode|This (?:Bash |PowerShell )?command (?:requires|contains|changes)|Claude Code did not run|Claude requested permissions|Permission (?:to use|for this)|The user doesn't want|InputValidationError|(?:Error: )?No such tool|aborted before dispatch)/

const READERS = {
  // `claude`: one JSON object a line. A long conversation is compacted by writing
  // old calls again after their results, so a result counts wherever it stands.
  claude(rows) {
    const calls = new Map()
    const results = new Map()
    for (const j of rows) {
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
  codex(rows) {
    const calls = new Map()
    const quiet = ['agent_message', 'reasoning', 'todo_list', 'error', 'file_change', 'user_message']
    for (const j of rows) {
      const at = j.timestamp ?? null
      const it = /^item\./.test(j.type ?? '') ? j.item : null
      if (it?.type && !quiet.includes(it.type)) {
        const judged = it.type === 'command_execution' ? judgeCommand(given(it.command)) : it.type === 'mcp_tool_call' ? judgeTool(`mcp__${it.server}__${it.tool}`, it.arguments) : it.type === 'web_search' ? { kind: 'read', what: it.type } : { kind: 'unknown', what: it.type }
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
  // `grok`: a chat history with the calls on the assistant's line. A command's
  // result starts with "exit: N"; one that moved to the background has none.
  grok(rows) {
    const calls = new Map()
    for (const j of rows) {
      for (const t of Array.isArray(j.tool_calls) ? j.tool_calls : []) calls.set(t.id, { ...judgeTool(t.name, args(t.arguments)), shell: SHELL_TOOLS.has(t.name), key: keyOf(t.arguments), at: j.timestamp ?? null, state: 'unfinished' })
      const c = j.type === 'tool_result' ? calls.get(j.tool_call_id) : null
      if (!c) continue
      const code = /^exit: (-?\d+)/.exec(asText(j.content))?.[1]
      c.state = c.shell ? (code === undefined ? 'unfinished' : code === '0' ? 'finished' : 'failed') : /^(?:error|failed)\b/i.test(asText(j.content)) ? 'failed' : 'finished'
    }
    return [...calls.values()].map((c) => ({ kind: c.kind, what: c.what, key: c.key, at: c.at, state: c.state }))
  },
  // `agy`: one numbered step a line. The calls of step 4 have their results at
  // step 5, 6 and so on, and a result can be written before the line of its call.
  agy(rows) {
    const steps = new Map(rows.map((j) => [j.step_index, j]))
    return [...steps.values()].sort((a, b) => a.step_index - b.step_index).flatMap((j) => agyCalls(j).map((t, i) => {
      const r = steps.get(j.step_index + 1 + i)
      if (r?.status === 'ERROR' && /^permission check failed\b/.test(r.error ?? '')) return null
      const judged = t.name === 'call_mcp_tool' ? judgeTool(`mcp__${t.args?.ServerName}__${t.args?.ToolName}`, t.args) : judgeTool(t.name, { command: t.args?.CommandLine })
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
  const names = [...js.matchAll(/\btools\s*(?:\.\s*([A-Za-z_]\w*)|\[\s*["'`]([\w-]+)["'`]\s*\]|\[[^\]]*\])\s*\(/g)].map((m) => m[1] ?? m[2] ?? 'shell')
  // a text that is added to, or has something filled in, is not the whole command
  const commands = [...js.matchAll(/\b(?:cmd|command)["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\$]|\\.)*`)(?!\s*[+.])/g)].map((m) => m[1].slice(1, -1).replace(/\\n/g, '\n').replace(/\\(.)/g, '$1'))
  const shells = names.filter((x) => SHELL_TOOLS.has(x.toLowerCase())).length
  return worst([
    ...commands.map((c) => judgeCommand(c)),
    ...names.filter((x) => !SHELL_TOOLS.has(x.toLowerCase())).map((x) => judgeTool(x)),
    ...(shells > commands.length ? [{ kind: SHELL_IN_CODE.test(js) ? 'write' : 'unknown', what: 'a command built inside a script' }] : []),
  ])
}

// Every outside-facing and local call in one record: { kind, what, state, at }.
// state: finished (a result came back), failed (it ran and said it went wrong),
// unfinished (no result, or still going in the background). `partial` is set when
// a line of the record was cut off, so there may be a call nobody sees here.
export function callsIn(agent, text, { since = null } = {}) {
  const read = READERS[agent]
  if (!read) return []
  const from = since ? Date.parse(since) : NaN
  const calls = read(jsonLines(text)).filter((c) => c && !(Number.isFinite(from) && c.at && Date.parse(c.at) < from))
  if (String(text).split('\n').some(isTorn)) calls.partial = true
  return calls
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

const readCalls = (agent, files, opts) => {
  const each = files.map((f) => callsIn(agent, readFileSync(f, 'utf8'), opts))
  const calls = each.flat()
  if (each.some((c) => c.partial)) calls.partial = true
  return calls
}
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
// a change Leg knows is what the question names first
const worstFirst = (calls) => [...calls].sort((a, b) => (b.kind === 'write') - (a.kind === 'write'))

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
  const open = worstFirst((calls ?? []).filter((c) => c.kind === 'write' || (c.kind === 'unknown' && !run.stays_here)))
  if (calls && !calls.partial && !open.length) return clean(calls.length)
  if (open.length) {
    const [first] = open
    const says = first.kind === 'write' ? `ran "${first.what}", which ${STATE_WORDS[first.state]}` : `ran "${first.what}", which Leg cannot judge`
    return { possible: true, looked: calls.length, calls: open.slice(0, 20).map(shown), why: `its agent ${says}${open.length > 1 ? `, and ${open.length - 1} more like it` : ''}${again}` }
  }
  if (run.network) return { possible: true, looked: null, calls: [], why: done ? 'its agent had network access and already finished once, so running it again could repeat what it did outside' : 'its agent had network access and did not finish, so what it did outside is unknown' }
  if (done || /^fake/.test(run.adapter ?? '') || ['plan', 'read-only'].includes(run.mode)) return clean(null)
  return { possible: true, looked: null, calls: [], why: 'its agent stopped early and Leg cannot read its record, so what it did outside is unknown' }
}

const pidAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch { return false } }
// Nothing is settled about a run whose agent still works, whatever was written
// down about it. A pid from before the last restart belongs to somebody else now,
// and so may the pid of a run whose end was seen. One that would not die has no outcome.
const endSeen = (r) => r.status === 'exited' || (r.status === 'failed' && Boolean(r.ended_at)) || (r.status === 'killed' && Boolean(r.outcome))
export const agentAlive = (r) => !endSeen(r) && !(Date.parse(r.updated_at ?? '') < Date.now() - uptime() * 1000) && pidAlive(r.agent_pid)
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
  }).map((r) => ({ run: r.run, name: `Run ${r.run}`, adapter: r.adapter,
    ...(agentAlive(r) ? { possible: true, looked: null, calls: [], why: `its agent (process ${r.agent_pid}) is still running though Leg lost track of it, so what it does can still change` } : outsideNow(card, r)) })).filter((r) => r.possible)]
}
export const lookWhy = (first) => `${first[0].name}: ${first[0].why}${first.length > 1 ? `. ${first.length - 1} more need${first.length > 2 ? '' : 's'} a look` : ''}.`
export const lookHow = (id) => `Look where it would show, then say what you saw in the inbox, or with: leg card found ${id} --happened yes|no --evidence "what you saw"`

// An answer starts the card again only when the card stopped for the question,
// and not while a terminal is at work on it.
export const carriesOn = (card) => card.status === 'paused' && card.paused_for === 'outside' && !Object.keys(card.terminals ?? {}).some((t) => isActive(readSession(t)))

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
  for (const { run, terminal } of open) {
    if (terminal) {
      const s = readSession(terminal)
      if (isActive(s) && pidAlive(s.pid)) throw new FoundError(`The terminal ${terminal} is still working, so this can still change. End it first.`)
      continue
    }
    const r = runs.find((x) => x.run === run)
    if (agentAlive(r)) throw new FoundError(`The agent of run ${run} (process ${r.agent_pid}) is still running, so this can still change. End it first.`)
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
    const all = new Set([at, ...leftBehind(s)])
    const files = [...all].filter((f) => existsSync(f))
    const calls = readCalls(s.agent, s.agent === 'claude' ? files.flatMap(claudeRecords) : files, opts)
    // claude writes a file at the first question, so one that is not in its folder was never asked anything
    if ([...all].some((f) => !existsSync(dirname(f)))) calls.partial = true
    return calls
  } catch { return null }
}

// The other conversations this agent had since it started: /clear and /new
// begin one, and the record of the one before stays where it was.
function leftBehind(s) {
  const from = Date.parse(s.leg_started_at ?? '') - 2000
  if (!Number.isFinite(from)) return []
  const told = (s.agent_sessions ?? []).filter((x) => x.agent === s.agent && x.transcript_path && Date.parse(x.at ?? '') >= from).map((x) => x.transcript_path)
  if (s.agent !== 'codex') return told
  // codex does not say that it began another one, so they are found by folder and time
  const until = Date.parse(s.ended_at ?? '') || Infinity
  const mine = [...rollouts({ codexHome: homeFor('codex', s.account ?? 'default'), cwd: s.cwd, sinceMs: from + 2000 })].filter((r) => Date.parse(r.meta.timestamp ?? '') <= until && r.path !== s.transcript_path)
  const others = mine.length ? new Set(listSessions().filter((o) => o.session_id !== s.session_id).flatMap((o) => [o.transcript_path, ...(o.agent_sessions ?? []).map((x) => x.transcript_path)])) : new Set()
  return [...told, ...mine.map((r) => r.path).filter((p) => !others.has(p))]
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
// agents of the same terminal stay in `done` and `answers`, and in `unread` when
// Leg could not read what they did, until a person has answered.
export function terminalOutside(s) {
  const calls = terminalCalls(s) ?? (neverAsked(s) ? [] : null)
  const writes = (calls ?? []).filter((c) => c.kind === 'write')
  // the same command, run again to the end, is how an agent recovers from an error
  const open = worstFirst((calls ?? []).filter((c, i) => (['write', 'unknown'].includes(c.kind) && c.state === 'unfinished')
    || (c.kind === 'write' && c.state === 'failed' && !calls.slice(i + 1).some((d) => d.kind === 'write' && d.key === c.key && d.state === 'finished'))))
  const list = (cs) => [...new Set(cs.map((c) => c.what))]
  const before = s.outside && !s.outside.found ? s.outside : null
  return {
    agent: s.agent, at: new Date().toISOString(), looked: calls && !calls.partial ? calls.length : null, found: null, answers: s.outside?.answers ?? [],
    ask: open.slice(0, 20).map(shown), unsure: [...new Set([...(before?.unsure ?? []), ...list((calls ?? []).filter((c) => c.kind === 'unknown' && c.state !== 'finished'))])].slice(-10),
    unread: [...new Set([...(before?.unread ?? []), ...(before && before.looked === null ? [before.agent] : [])])],
    done: [...new Set([...(s.outside?.done ?? []), ...list(writes.filter((c) => c.state === 'finished'))])].slice(-30),
  }
}
const unreadable = (o) => [...new Set([...(o.unread ?? []), ...(o.looked === null ? [o.agent] : [])])].join(' and ')
export const askWhy = (o) => (o.ask.length
  ? `${o.agent} ran "${o.ask[0].what}", which ${STATE_WORDS[o.ask[0].state]}${o.ask.length > 1 ? `, and ${o.ask.length - 1} more like it` : ''}`
  : `Leg cannot read what ${unreadable(o)} did outside this machine, and the next agent would not ask before it runs a command`)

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
  const unsure = o.unsure.filter((w) => !(o.found && o.ask.some((c) => c.what === w)))
  const lines = [
    o.done.length ? `- These already ran outside this machine, and finished: ${quoted(o.done)}. Do not run them again.` : null,
    ...o.answers.map(answerLine),
    unreadable(o) && !o.found ? `- Leg could not read what ${unreadable(o)} did outside this machine. Before you run anything that changes something there (a pull request, a release, a message, a payment), look whether it is already there and ask the person.` : null,
    unsure.length ? `- Leg cannot tell what these did, and they have no clean result: ${quoted(unsure)}. Check before you run one again.` : null,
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
  if (!s) return { agent: null, looked: null, ask: [], done: [], answers: [], unread: [] }
  const { agent, looked, ask, done, answers, unread } = terminalOutside(s)
  return { agent, looked, ask, done, answers, unread }
}
function terminalQuestion(id) {
  const o = terminalFacts(id)
  if (o.looked !== null && !o.ask.length && !o.unread.length) return null
  const why = !o.agent ? 'its record is gone, so what it did outside is unknown' : o.ask.length ? askWhy(o) : `Leg cannot read what ${unreadable(o)} did there, so what it did outside is unknown`
  return { run: id, name: `Terminal ${id.split('-').pop()}`, terminal: id, adapter: o.agent ?? 'unknown', looked: o.looked, calls: o.ask, why }
}
// Called where an agent is started, after the question is settled.
export function keepTerminals(card) {
  const open = openTerminals(card).filter((t) => !isActive(readSession(t)))
  return open.length ? { ...card.terminals, ...Object.fromEntries(open.map((t) => [t, { ...terminalFacts(t), clear: true }])) } : null
}
