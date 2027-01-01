// outside: what an agent may already have done beyond this machine, and the
// rule that nothing of that kind is done twice by accident.
//
// Starting another agent on the same step repeats the step. That is free for
// work inside the checkout and for a call that only reads, and it is not free
// for a comment, a release, a payment or a message. So before Leg starts an
// agent on a card it reads what the earlier ones did, from the record each
// client keeps of its own calls, and stops for a person when one of them wrote
// something outside, or cannot be shown not to have. Harmless is what has to be
// known here: a command, a verb or a method nobody listed is "unknown", and waits.
//
// The evidence that settles it is at the destination, not here. A person looks
// there, says what they saw (`recordFound`), and the next agent is told.
//
// What this cannot see: a command it takes for harmless and that is not, such as
// a test that posts somewhere. docs/hub.md lists it with the others.
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { uptime } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { homeFor } from './accounts.mjs'
import { contentHash } from './fsx.mjs'
import { stationIndex } from './pipeline.mjs'
import { staysHere } from './preferences.mjs'
import { scrub } from './redact.mjs'
import { updateRun } from './runner.mjs'
import { runOwner } from './ownership.mjs'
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
  return texts !== null && !texts.some((t) => acts(t) || (/^\s*(?:select\b|with\b[\s\S]*\bselect\b)/i.test(t) && callsOwn(t)))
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
const READ_FIRST = /^(?:login|logout|get|list|ls|describe|show|view|status|logs?|plan|diff|validate|versions?|whoami|help|inspect|search|info|top|explain|cluster-info|api-resources|ps|history|outputs?|preview|checks?|pull|template|fmt|init|tail|head|cat|stat|du|lint|build|dev|watch|download|verify|completion|scan|wait|listen|synth|port-forward|proxy)$/i
const AWS_READ = /^(?:scan|query|filter-[\w-]+|wait|presign|select-object-content)$/
// a copy from a bucket to this machine
const copiesDown = ([verb, from, to]) => /^(?:cp|sync|rsync)$/.test(verb ?? '') && /^(?:s3|gs):/.test(from ?? '') && Boolean(to) && !/^(?:s3|gs):/.test(to)
// the part of a remote tool that only sets up this machine
const SETS_UP = {
  gcloud: /^(?:config|auth)\b/, aws: /^(?:configure|sso)\b/, kubectl: /^(?:config|kustomize)\b/, oc: /^(?:config|kustomize)\b/, helm: /^(?:repo|create|package|dep(?:endency)?|env|plugin)\b/,
  terraform: /^workspace (?:select|list|show)\b/, tofu: /^workspace (?:select|list|show)\b/, firebase: /^emulators:/, wrangler: /^types\b/, sls: /^package\b/, serverless: /^package\b/,
  supabase: /^(?:start|stop|gen|init|login)\b|^(?:migration (?:new|list)|db (?:reset|diff|start|lint)|functions (?:new|serve))\b/,
}
const ALIAS = { 'netlify-cli': 'netlify', 'firebase-tools': 'firebase', 'aws-cdk': 'cdk', 'eas-cli': 'eas' }
const READ_NEXT = /^(?:current-[\w-]+|whoami|get|list|ls|describe|show|view|status|logs?|history|versions?|info|tail|pull|diff|inspect|search|(?:get|list|describe|head|batch-get|search|lookup|read|fetch|find)-[\w-]+|[\w-]+-list)$/i
const WORKS_THERE = new Set(['eas', 'sst', 'railway', 'amplify']) // their build, dev and init run on the other side
const HUB_READ = /^(?:set-default|view|list|ls|status|diff|checks|checkout|download|watch|verify|clone|get|[\w-]+-list)$/i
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

// A program of the project's own can be called test or date. One from the
// system, or from where a package manager puts its tools, is the real one.
const INSTALLED = /^(?:\/(?:usr|bin|sbin|opt|mingw64)\/|(?:[A-Za-z]:|\/[a-z])?[\\/](?:Windows|Program Files)|.*(?:^|[\\/])(?:node_modules[\\/]\.bin|\.?venv[\\/](?:bin|Scripts)|vendor[\\/]bin|\.cargo[\\/]bin|\.local[\\/]bin)[\\/])/i
const isOwn = (program) => program.startsWith('@') || (/[\\/]/.test(program) && !INSTALLED.test(program))
const NAMES_A_SEND = (a) => /(?:^|[=,:_-])(?:deploy|publish|release|upload|push)(?:$|[,:_-])/i.test(a)
// sed runs a program with its e command, or with the e behind a substitution
function sedRuns(script) {
  let runs = false
  const rest = script.replace(/(^|[;{}\n\d$,!\s/])[sy]([^\w\s\\;])(?:\\.|(?!\2)[^\\])*\2(?:\\.|(?!\2)[^\\])*\2([\w]*)/g, (_, before, d, flags) => { runs ||= /e/.test(flags); return before }).replace(/\/(?:\\.|[^/\\])*\/[IM]*/g, '')
  return runs || /(?:^|[;{}\n])[\d$,~+!\s]*e(?:\s|$)/.test(rest)
}
// A folder another machine serves: \\server\share, //server/share, or where a
// share is usually mounted. Writing there is not work on this machine.
const SHARE = /^(?:\\\\(?![.?]\\|wsl)[\w.$-]+[\\/]|\/\/(?!wsl)[\w.$-]+\/|\/(?:mnt\/[^/]{2,}|net|Volumes)\/)/i
const WRITES_FILES = new Set('cp mv rm rmdir mkdir touch ln tee dd rsync install del copy move ren md rd new-item remove-item copy-item move-item rename-item clear-content set-content add-content out-file tee-object expand-archive compress-archive'.split(' '))
function landsElsewhere(prog, args) {
  if (!WRITES_FILES.has(prog)) return false
  if (!/^(?:cp|copy|copy-item|rsync)$/.test(prog)) return args.some((a) => SHARE.test(a))
  const named = args.findIndex((a) => /^-(?:des[a-z]*|t)$/i.test(a) || a === '--target-directory') // where the copy goes
  const to = named >= 0 ? args[named + 1] : args.find((a) => a.startsWith('--target-directory='))?.split('=')[1] ?? plain(args).at(-1)
  return SHARE.test(to ?? '')
}
// what some of the programs in LOCAL can do besides
const REACHES = {
  openssl: (args) => /^(?:s_client|s_time|ocsp)$/.test(args[0] ?? ''),
  ffmpeg: (args) => args.some((a, i) => /[a-z]:\/\//i.test(a) && args[i - 1] !== '-i' && !LOCAL_HOST.test(a)),
  sed: (args) => args.some((a) => /^-(?:[nErsuz]*f|-file)/.test(a) || sedRuns(a.replace(/^--expression=/, ''))),
  rg: (args) => args.some((a) => /^--(?:pre|hostname-bin)(?:=|$)/.test(a)),
  sort: (args) => args.some((a) => /^--compress-program/.test(a)),
  zip: (args) => args.some((a) => /^(?:-TT|--unzip-command)/.test(a)),
  cmake: (args) => args.includes('-P') || args.some(NAMES_A_SEND),
  ninja: (args) => args.some(NAMES_A_SEND),
  tox: (args) => args.some(NAMES_A_SEND),
  awk: (args) => args.some((a) => /^(?:-f|--file)/.test(a) || /\bsystem\s*\(|(?<!\|)\|&?\s*["']|["']\s*\|&?\s*getline|\/inet/.test(a)),
  sqlite3: (args, said) => [...args, ...said].some((a) => /(?:^|\s)\.(?:shell|system|load)\b|(?:^|\s)\.(?:output|once|import)\b[^\n]*\|/.test(a)),
  // name:path is a file on another machine, unless it is a drive
  tar: (args) => args.some((a) => /^(?:-I|-F|--(?:to-command|checkpoint-action|rsh-command|use-compress-program|info-script|new-volume-script))/.test(a) || /^(?:--file=)?[\w.@-]{2,}:/.test(a)),
}
REACHES.gawk = REACHES.awk

const SHELL_IN_CODE = /\b(?:gh|glab) (?:pr|mr|issue|release|repo) (?:create|merge|comment|edit|close|delete)\b|\b(?:npm|pnpm|yarn|cargo) publish\b|\bgit push\b[^\n'"`]*(?:--force|-f\b)/
// modules that only work here, or that the two patterns below know; any other one may reach out
const KNOWN_MODULES = new Set(`assert buffer child_process crypto events fs module os path perf_hooks process querystring readline stream string_decoder timers url util v8 vm worker_threads zlib
  argparse ast asyncio base64 bisect collections configparser contextlib copy csv dataclasses datetime decimal difflib enum fnmatch functools glob gzip hashlib heapq html http inspect io itertools json logging
  math operator pathlib pickle platform pprint queue random re shutil signal socket sqlite3 statistics string struct subprocess sys tarfile tempfile textwrap threading time timeit tokenize traceback types typing
  unicodedata unittest urllib uuid xml zipfile zoneinfo numpy pandas matplotlib PIL yaml toml tomllib scipy openpyxl lxml bs4 cheerio typescript acorn marked esbuild vite sharp https net tls requests axios undici`.split(/\s+/))
const RUNS = /\b(?:exec\w*|spawn\w*|system|popen|subprocess|child_process|check_output|check_call|Deno\.Command)\b/i
// the same in PHP, Ruby and Perl, where most of it needs no module
const REACHES_BARE = /`|%x\W|\bmail\b|http|curl|sock|(?<!File\.)\bopen\b|popen|system|exec|passthru|\bNet\b|LWP|ftp|\brequire|\binclude|\beval\b|\bfopen\b|file_(?:get|put)_contents|stream_|\buse\s+(?!strict|warnings|utf8|feature|v?5)/i
const REACHES_OUT = /\b(?:fetch|https?|http2|requests|axios|urllib|urlretrieve|socket|net|tls|dgram|dns|websocket|eventsource|xmlhttprequest|undici|exec\w*|spawn\w*|posix_spawn\w*|startfile|system|popen|subprocess|child_process|create_subprocess_\w+|open_connection|create_connection|create_datagram_endpoint|(?:http|smtp|socket|datagram|syslog)handler|__import__|importlib|eval|import\(|require\((?!['"])|require\(['"]\.)|\bFunction\s*\(|\b(?:from|import)\s*(?:['"]\.|\.)|\bprocess\.binding\b/i
const RUNS_IT = /\b(?:exec\w*|spawn\w*|create_subprocess_\w+|system|popen|run|call|check_output|check_call|Command)\s*\(/gi
// An address that is not a web page: a bucket, a database, a queue. sqlite:// and file:// are files here.
const PLACE_IN_CODE = /\b(?!(?:https?|file|sqlite|data|node|git)\b)([a-z][a-z0-9]*(?:\+[a-z0-9]+)*:\/\/[^\s'"`)]+)/gi
// r'\\server\share', or the same with every backslash doubled
const SHARE_IN_CODE = /\br(['"])\\\\[\w.$-]{2,}\\\w|['"]\\\\\\\\[\w.$-]{2,}\\\\/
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
// The modules a piece of code asks for by name.
const modulesIn = (code) => [
  ...[...code.matchAll(/(?:\brequire\(|\bfrom|\bimport\s*\(?)\s*['"]([^'"]+)['"]/g)].map((m) => m[1]),
  ...[...code.matchAll(/(?:^|[;:\n])[ \t]*(?:from\s+([A-Za-z_][\w.]*)\s+import\b|import\s+([A-Za-z_][\w., \t]*))/g)].flatMap((m) => (m[1] ?? m[2]).split(',').map((x) => x.trim().split(/[\s.]/)[0])),
]
// Code handed to an interpreter on its command line or on stdin.
function codeKind(code, lang = 'node') {
  const urls = code.match(/https?:\/\/[^\s'"`)]+/gi) ?? []
  const here = urls.length > 0 && urls.every((u) => LOCAL_HOST.test(u))
  const others = modulesIn(code).filter((m) => m && !/^(?:node:|[./])/.test(m) && !KNOWN_MODULES.has(m))
  if (SHELL_IN_CODE.test(code)) return 'write'
  if (!here && /\bmethod\b['"`]?\s*[:=]\s*['"`]?(?:post|put|patch|delete)\b|\b(?:requests|axios|got|httpx|session|client|http|ky|superagent)\.(?:post|put|patch|delete)\b|smtplib|nodemailer|sendmail|urlopen\([^)]*data\s*=/i.test(code)) return 'write'
  if (!here && others.length && /\.\s*(?:create|send|delete|publish|post|charge|refund|upload|deploy)\w*\s*\(/i.test(code)) return 'write'
  if (['php', 'ruby', 'perl'].includes(lang)) return REACHES_BARE.test(code) ? 'unknown' : 'local'
  if (here) return others.length || RUNS.test(code) || /\b(?:from|import|require\()\s*['"]?\./.test(code) ? 'unknown' : 'local'
  const places = (code.match(PLACE_IN_CODE) ?? []).some((u) => !/^sqlite/i.test(u) && !LOCAL_HOST.test(u))
  return others.length || places || SHARE_IN_CODE.test(code) || REACHES_OUT.test(code) ? 'unknown' : 'local'
}

// What an interpreter was asked to run. Its own flags end where its script
// begins, and everything behind that belongs to the script.
const TAKES = {
  node: new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists', '-C', '--conditions', '--title', '--input-type', '--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination', '--test-concurrency', '--test-timeout', '--watch-path', '--tsconfig', '-P', '--project', '-O']),
  python: new Set(['-W', '-X', '--check-hash-based-pycs']), ruby: new Set(['-I', '-r', '-C', '-E']), perl: new Set(['-I']), php: new Set(['-d', '-c', '-z', '-S', '-t']),
}
const CODE_FLAG = { node: /^(?:-e|-p|-pe|-ep|--eval|--print)$/, python: /^-[bBdEiIOPqRsSuvx]*c$/, ruby: /^-[a-zA-Z]*e$/, perl: /^-[a-zA-Z]*[eE]$/, php: /^-r$/ }
const ONLY_LOOKS = { node: /^(?:-c|--check)$/, python: /^$/, ruby: /^-c$/, perl: /^-c$/, php: /^-l$/ }
const langOf = (prog) => (/^py/.test(prog) ? 'python' : ['ruby', 'perl', 'php'].includes(prog) ? prog : 'node')
function runtimeArgs(lang, args) {
  const out = { flags: [], code: [], mod: null, script: null, rest: [] }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const code = /^--(?:eval|print)=(.*)$/s.exec(a)?.[1]
    if (code !== undefined) out.code.push(code)
    else if (CODE_FLAG[lang].test(a)) { if (!CODE_FLAG[lang].test(args[i + 1] ?? '')) out.code.push(args[++i] ?? '') }
    else if (lang === 'python' && a === '-m') return { ...out, mod: args[i + 1] ?? '', rest: args.slice(i + 2) }
    else if (a === '-' || (out.code.length && !a.startsWith('-'))) return out
    else if (a === '--') return { ...out, script: args[i + 1] ?? null }
    else if (a.startsWith('-')) { out.flags.push(a); if (TAKES[lang].has(a)) i++ }
    else return { ...out, script: a, rest: args.slice(i + 1) }
  }
  return out
}
// a shell: the text it was given, or the file it was pointed at
function shellArgs(prog, args) {
  const power = /^(?:pwsh|powershell)$/.test(prog)
  const takes = power ? /^-(?:ex\w*|ep|v\w*|w\w*|inp\w*|o\w*|conf\w*|ps\w*|set\w*|cust\w*)$/i : /^(?:[-+][oO]|--rcfile|--init-file)$/
  const runs = prog === 'cmd' ? /^\/{1,2}[ck]/i : power ? /^-c(?:ommand)?$/i : /^-[a-zA-Z]*c$/
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (runs.test(a)) return { flags: args.slice(0, i), text: [prog === 'cmd' ? a.replace(runs, '') : '', ...args.slice(i + 1)].filter(Boolean) }
    if (power && /^-f(?:ile)?$/i.test(a)) return { flags: args.slice(0, i), script: args[i + 1] ?? '' }
    if (takes.test(a)) i++
    else if (!/^[-+]/.test(a) && !(prog === 'cmd' && a.startsWith('/'))) return power && !/\.ps1$/i.test(a) ? { flags: args.slice(0, i), text: args.slice(i) } : { flags: args.slice(0, i), script: a }
  }
  return { flags: args }
}
// a file that is a test by its name is as local as the command that runs them all
const TEST_FILE = /[._-](?:test|spec)\.[cm]?[jt]sx?$|(?:^|[\\/])test_\w+\.py$|_(?:test|spec)\.(?:py|rb)$/i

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
const asksHelp = (all) => { const args = ownArgs(all); return args.includes('--help') || (args.at(-1) === '-h' && !isValue([...args.slice(0, -1), 'x'], args.length - 1)) || ['help', '--version'].includes(args[0]) }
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
// what an address, a quoted command or an envelope of a letter does besides asking
const CURL_ACTS = /^--(?:(?:expand-)?(?:data|json|form)|upload-file|post-|body-|quote|postquote|prequote|mail-)/
function webKind(prog, given) {
  const next = prog === 'curl' ? given.findIndex((a) => a === '--next' || a === '-:') : -1
  if (next >= 0) return worst([given.slice(0, next), given.slice(next + 1)].map((a) => ({ kind: webKind(prog, a) }))).kind
  const args = given
  const curl = ['curl', 'wget'].includes(prog)
  const short = prog === 'curl' ? curlShorts(args) : new Map()
  const named = args.findIndex((a) => /^-(?:me|cu)[a-z]*(?::|$)/i.test(a)) // -Method, or as much of it as PowerShell needs
  const method = named >= 0 ? args[named].split(':')[1] || args[named + 1] || 'unknown'
    : curl ? flagValue(args, '--request', '--method') ?? short.get('X') ?? null : null
  const sends = curl && !short.has('G') && !args.includes('--get') && (['d', 'F', 'T', 'Q'].some((c) => short.has(c)) || args.some((a) => CURL_ACTS.test(a)))
  // a file nobody reads here can name any address and any method
  const told = prog === 'curl' && (short.has('K') || args.some((a) => /^--config(?:=|$)/.test(a)))
  const places = args.filter((a, i) => !a.startsWith('-') && !(i && CURL_VALUE.test(args[i - 1])))
  const here = curl ? places.length > 0 && places.every((a) => LOCAL_HOST.test(a)) : onlyLocal(args)
  if (told) return sends || method ? 'write' : 'unknown'
  if (here || (asksHelp(args) && !args.some(isUrl))) return 'local'
  if (method && !/^(?:get|head|options)$/i.test(method)) return 'write'
  return sends || (!curl && args.some((a) => /^@[A-Za-z_]/.test(a))) ? 'write' : 'read'
}

// HTTPie and xh: a field, a file, a form or anything on stdin makes it a POST.
function httpKind(args, body) {
  if (onlyLocal(args)) return 'local'
  const words = plain(args)
  const method = words.find((a) => /^(?:get|head|options|post|put|patch|delete)$/i.test(a) || /^[A-Z]{3,}$/.test(a))
  if (method && !/^(?:get|head|options)$/i.test(method)) return 'write'
  const sends = words.some((a) => /^[\w.[\]-]+(?::?=(?!=)|@|=@|:=@)/.test(a) && !isUrl(a)) || args.some((a) => /^(?:-f|--form|--multipart|--raw)(?:=|$)/.test(a))
  return sends || (body && !method && !args.includes('--ignore-stdin')) ? 'write' : 'read'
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
  if (/^(?:config|auth|alias)$/.test(group) || (group === 'extension' && verb !== 'exec')) return 'read' // this machine's own settings
  return ['search', 'status', 'version', 'completion', 'browse', 'co'].includes(group) || !verb || HUB_READ.test(verb) ? 'read' : 'write'
}

function packageKind(prog, given) { // npm, pnpm, yarn, bun
  const args = given.filter((_, i) => !['-w', '--workspace', '-F', '--filter', '--prefix', '-C', '--dir', '--cwd', '--registry', '--tag', '--otp', '--access', '--loglevel', '--userconfig', '--cache'].includes(given[i - 1]))
  const [sub, next] = plain(args)
  if (prog === 'yarn' && ['workspace', 'npm'].includes(sub)) return packageKind(sub === 'npm' ? 'npm' : prog, plain(args).slice(sub === 'npm' ? 1 : 2))
  if (!sub) return prog === 'bun' ? 'local' : 'read'
  if (/^(?:publish|unpublish|deprecate|access|owner|team|token|dist-tag|hook|org|star|unstar)$/.test(sub)) return onlyTries(args) || asksHelp(args) || /^(?:ls|list|get)$/.test(next ?? '') ? 'read' : 'write'
  if (/^(?:ci|i|install|add|update|up|upgrade|view|info|show|search|outdated|audit|ping|whoami|fund|create)$/.test(sub)) return 'read'
  if (given.some((a, i) => /^--(?:publish|deploy|push|upload)(?:=|$)/.test(a) && !/^(?:never|false|no|0)$/.test(a.split('=')[1] ?? given[i + 1] ?? ''))) return 'write'
  if (/^(?:run|run-script|rum|urn)$/.test(sub)) return next ? scriptKind(next) : 'local'
  if (/^(?:t|tst|pack|init|ls|list|ll|la|config|cache|root|prefix|rebuild|prune|dedupe|link|unlink|uninstall|remove|rm|version|why|explain|bin|doctor|workspaces?|store|patch)$/.test(sub)) return 'local'
  return scriptKind(sub)
}

const SQL_ACTS = /\b(?:insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|call|do|copy|set|into|vacuum|reindex|refresh|nextval|setval|pg_terminate_backend|pg_cancel_backend)\b/i
// Functions that only compute or look. Anything else a query calls may be somebody's own, and may act.
const SQL_KNOWN = new Set(`count sum avg min max coalesce nullif greatest least lower upper initcap length char_length octet_length substring substr replace trim ltrim rtrim btrim split_part concat concat_ws left right
  lpad rpad repeat reverse position strpos regexp_match regexp_matches regexp_replace regexp_split_to_array regexp_split_to_table format quote_ident quote_literal md5 encode decode now date time timestamp interval age
  extract date_trunc date_part to_char to_date to_timestamp to_number make_date make_interval clock_timestamp current_timestamp datediff date_add date_sub date_format unix_timestamp from_unixtime strftime julianday
  datetime getdate dateadd year month day hour minute second abs round floor ceil ceiling trunc mod power sqrt ln log exp sign random rand cast convert try_cast isnull ifnull iif if row_number rank dense_rank ntile lag lead
  first_value last_value nth_value percentile_cont percentile_disc mode stddev stddev_pop stddev_samp variance var_pop corr array_agg string_agg group_concat listagg json_agg jsonb_agg json_object_agg jsonb_object_agg
  json_build_object jsonb_build_object json_build_array jsonb_build_array row_to_json to_json to_jsonb json_extract json_extract_path_text jsonb_extract_path_text json_array_elements jsonb_array_elements
  jsonb_array_elements_text json_array_elements_text json_array_length jsonb_array_length json_each jsonb_each jsonb_each_text jsonb_object_keys json_object_keys jsonb_typeof json_typeof jsonb_pretty array_length array_to_string
  string_to_array unnest cardinality array_position generate_series generate_subscripts bool_and bool_or every bit_and bit_or in exists any all some not and or on using as over filter partition by from where select values when
  then else case between like ilike is having union intersect except limit offset with join lateral group order within distinct row table array recursive materialized explain varchar char character numeric decimal nvarchar bit
  varbit int float double precision current_database current_schema current_schemas current_setting current_user session_user version has_table_privilege has_schema_privilege has_database_privilege has_column_privilege
  obj_description col_description to_regclass to_regtype to_regproc txid_current`.split(/\s+/))
const PG_LOOKS = /^pg_(?:size_\w+|\w+_size|get_\w+|is_\w+|stat_get_\w+|postmaster_start_time|encoding_to_char|\w+_is_visible|backend_pid|blocking_pids|current_\w+|last_\w+|typeof)$/
const callsOwn = (sql) => [...sql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, ' ').replace(/'(?:[^']|'')*'/g, "''").replace(/\b(?:as|with|recursive)\s+"?\w+"?\s*\(/gi, '(').matchAll(/([A-Za-z_][\w.]*)"?\s*\(/g)]
  .map((m) => m[1].toLowerCase().replace(/^pg_catalog\./, '')).some((f) => !SQL_KNOWN.has(f) && !PG_LOOKS.test(f))
// A line of psql's own starts with a backslash and ends with the line; only the
// ones that list things are reads, and one behind a query decides where it goes.
const PSQL_LISTS = /^\s*\\(?:d[A-Za-z]*|l|list)\+?(?:\s[^\\]*)?$/
const sqlReads = (sql) => {
  const all = sql.split(/;|\n(?=[ \t]*\\)|(?<=^[ \t]*\\[^\n]*)\n/m).filter((s) => s.trim())
  return all.length > 0 && all.every((s) => PSQL_LISTS.test(s) || (/^\s*(?:select|show|explain|describe|with|values)\b/i.test(s) && !/\\/.test(s.replace(/'(?:[^']|'')*'/g, "''")) && !SQL_ACTS.test(s) && !callsOwn(s)))
}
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

const DOCKER_LOCAL = /^(?:ps|images?|build|buildx|builder|logs|inspect|info|version|stats|top|events|history|diff|rm|rmi|kill|stop|pause|unpause|rename|tag|cp|commit|save|load|import|export|volume|network|system|container|context|wait|port|logout)$/
const COMPOSE_LOCAL = /^(?:down|ps|logs|config|convert|build|stop|rm|images|ls|top|version|kill|pause|unpause|port|events|pull|cp)$/
function dockerKind(args, elsewhere) {
  let i = 0
  let there = elsewhere
  while (i < args.length && args[i].startsWith('-')) {
    const host = /^(?:-[Hc]=?|--(?:host|context)(?:=|$))(.*)$/.exec(args[i])
    if (host) there ||= !/^(?:unix:|npipe:|default$|desktop-)/.test(host[1] || (args[i + 1] ?? ''))
    i += /^(?:-H|--host|-c|--context|--config|-l|--log-level)$/.test(args[i]) ? 2 : 1
  }
  const pos = plain(args.slice(i))
  const composed = pos[0] === 'compose' ? args.slice(i).filter((a, k, all) => !a.startsWith('-') && !isValue(all, k)) : []
  if (there) return /^(?:ps|images|logs|inspect|info|version|stats|top|events|history|search|diff)$/.test(pos[0] ?? 'info') ? 'read' : 'write'
  if (pos[0] === 'push' || pos[1] === 'push' || composed[1] === 'push' || args.includes('--push') || args.some((a) => /(?:^-o|^|[=,])(?:type=registry|push=true)(?:,|$)/.test(a))) return 'write'
  if (pos[0] === 'buildx' && pos[1] === 'imagetools' && pos[2] === 'create') return 'write'
  if (pos[0] === 'compose') return !composed[1] || COMPOSE_LOCAL.test(composed[1]) ? 'local' : 'unknown'
  if (!pos.length || /^(?:pull|search|login)$/.test(pos[0])) return 'read'
  return DOCKER_LOCAL.test(pos[0]) && !/^(?:run|exec|start|restart|create|attach|update|bake)$/.test(/^(?:container|buildx)$/.test(pos[0]) ? pos[1] ?? '' : '') ? 'local' : 'unknown'
}

// what ACT does not hold because it can name a thing too, where a verb may stand
const ACT_HERE = /^(?:apply|up|down|install|release|rollout|promote|redeploy|provision|bootstrap|init|taint|untaint|refresh|ship)$/i
const PUBLISHES_BARE = new Set(['vercel', 'surge']) // with no verb at all
const cliKind = (prog, args) => {
  const passesOn = /^(?:run|exec|ssh)$/.test(args[0] ?? '') && args.length > 2 // what follows is for another program
  if ((!passesOn && asksHelp(args)) || onlyTries(args) || (args.length === 1 && /^-[vV]$/.test(args[0]))) return 'read'
  if (prog === 'aws' && LOCAL_HOST.test(flagValue(args, '--endpoint-url') ?? '')) return 'local'
  if (prog === 'wrangler' && args.includes('--local') && !args.includes('--remote')) return 'local'
  // the value of a flag is not the verb, and a verb taken for such a value still counts
  // where no plain word before it says what is asked
  if (!(READ_FIRST.test(args[0]) && !WORKS_THERE.has(prog)) && args.some((a, i) => isValue(args, i) && (ACT.test(a) || ACT_HERE.test(a)))) return 'write'
  const pos = args.filter((a, i) => !a.startsWith('-') && !isValue(args, i)).map((a) => (/^[\w-]+(?::[\w-]+)+$/.test(a) ? a.split(':').pop() : a))
  // a word that was taken for the value of a flag may be the verb, or what it works on
  if (!pos.length) return PUBLISHES_BARE.has(prog) ? 'write' : plain(args).length ? 'unknown' : 'read'
  const there = prog === 'supabase' && args.some((a) => /^--(?:linked|db-url|project-ref)/.test(a))
  if (copiesDown(prog === 'aws' ? pos.slice(1) : pos) || (!there && [plain(args), pos].some((p) => SETS_UP[prog]?.test(p.slice(0, 2).join(' '))))) return 'read'
  if (GROUP_FIRST.has(prog)) {
    const reads = (p) => READ_NEXT.test(p) || (prog === 'aws' ? AWS_READ.test(p) : p === 'read')
    const verbs = pos.slice(1, prog === 'aws' ? 2 : 5)
    return (pos.length === 1 ? READ_FIRST.test(pos[0]) : verbs.some(reads) && !verbs.some((p) => ACT.test(p))) ? 'read' : 'write'
  }
  if (READ_FIRST.test(pos[0])) return WORKS_THERE.has(prog) && /^(?:build|dev|init)$/i.test(pos[0]) ? 'write' : 'read'
  return !ACT_FIRST.test(pos[0]) && READ_NEXT.test(pos[1] ?? '') ? 'read' : 'write'
}

// A method that sends, whatever object it is called on; the ones that only work
// on what is in memory or on this disk; and the types whose own methods do.
const SENDING_METHOD = /^(?:send(?!keys)|upload|post|put|patch|publish|delete\w*async|executenonquery)/i
const QUIET_METHOD = /^(?:new|to\w*|get(?!response|\w*async)\w*|is\w+|has\w*|contains\w*|(?:last)?indexof\w*|startswith|startnew|endswith|trim\w*|split|substring|replace|pad\w+|insert|remove\w*|add\w*|clear|sort|reverse|join|concat|format|equals|compare\w*|clone|copy\w*|append\w*|read\w*|write\w*|close|dispose|flush|match\w*|exists|(?:try)?parse\w*|count|where|foreach|item|peek|push|pop|enqueue|dequeue|union\w*|except\w*|intersect\w*|kill|wait\w*|stop|reset|refresh|movenext|escape|unescape\w*|from\w+|computehash|select\w*|createelement|setattribute|load\w*|save|sendkeys)$/i
const QUIET_TYPE = /^(?:System\.)?(?:IO\.[\w.]+|Math|regex|Text\.[\w.]+|datetime(?:offset)?|timespan|convert|guid|environment|console|string|char|u?int\d*|long|double|decimal|bool(?:ean)?|array|version|bitconverter|enum|uri|random|gc|buffer|tuple|pscustomobject|psobject|Collections\.[\w.]+|Linq\.Enumerable|Diagnostics\.\w+|Security\.Cryptography\.\w+|Globalization\.\w+|Threading\.Thread|Drawing\.[\w.]+|Windows\.Forms\.\w+|Management\.Automation\.[\w.]+|Xml\.[\w.]+|Runtime\.[\w.]+|Web\.HttpUtility|Net\.WebUtility)$/i
function methodKind(word) {
  const own = /\[([\w.]+)[^\]]*(?:\[[^\]]*\])?\]+::(\w+)$/.exec(word)
  const name = own?.[2] ?? /\.(\w+)$/.exec(word)?.[1]
  if (!name) return null
  const what = (own ? '[' + own[1] + ']::' : '$….') + name + '(…)'
  if (!own && SENDING_METHOD.test(name)) return { kind: 'write', what }
  return /^new$/i.test(name) || (own ? QUIET_TYPE.test(own[1]) && !/^start$/i.test(name) : QUIET_METHOD.test(name)) ? null : { kind: 'unknown', what }
}
const SHARE_IN_CALL = /::(?:Copy|Move|Replace|Write\w*|Append\w*|Create\w*|Delete)\([^)]*['"]\\\\(?![.?]\\)\w/i
// a type of PowerShell's that opens a connection, where it is named as one
const OPENS_CONNECTION = /(?:New-Object\s+(?:-\w+\s+)?["']?|\[)(?:System\.)?(?:Net\.(?!WebUtility|Dns\b|IP|ServicePoint|SecurityProtocol|NetworkInformation)[\w.]+|[\w.]*(?:WebClient|HttpClient|TcpClient|UdpClient|SmtpClient|WebSocket)\b)/i

// What each of these only does here, or only fetches. The verbs of all of them
// share one list, because none of these words sends anything with any of them.
const TOOLS = new Set(['cargo', 'go', 'dotnet', 'poetry', 'uv', 'pip', 'pip3', 'pipx', 'gem', 'bundle', 'composer', 'twine', 'hatch', 'flit', 'rustup', 'brew', 'apt', 'apt-get', 'winget', 'choco', 'scoop', 'corepack', 'nvm'])
const TOOL_LOCAL = /^(?:b|build|c|check|t|test|bench|clippy|fmt|format|lint|validate|docs?|clean|cleanup|autoremove|tree|metadata|new|init|version|list|ls|show|info|env|config|cache|lock|remove|rm|uninstall|freeze|hash|inspect|debug|vet|mod|work|fix|sln|solution|pack|package|nextest|expand|llvm-cov|deny|vendor|locate-project|verify-project|generate-lockfile|pkgid|help|self|about|venv|python|pip|tool|use|alias|current|default|which|target|component|toolchain|override|licenses|why|why-not|depends|dump-autoload|dumpautoload|archive|contents|specification|dependency|platform|doctor|deps|leaves|services|pin|unpin|link|unlink|ensurepath|user-secrets|dev-certs|workload|outdated|audit|enable|disable|prepare|msbuild)$/
const TOOL_READ = /^(?:install|i|add|update|upgrade|reinstall|fetch|get|search|download|sync|restore|tap|untap|require|inject|source|create-project|wheel|index)$/
const DOTNET_SENDS = /PublishProfile|PublishContainer|ContainerRegistry|WebPublishMethod|DeployOnBuild=true|^[-/]{1,2}t(?:arget)?:.*(?:publish|deploy|push)/i
function toolVerb(prog, args) {
  const pos = plain(args)
  const [verb, next] = pos
  if (!verb) return 'local'
  if (prog === 'dotnet') {
    if (args.some((a) => DOTNET_SENDS.test(a))) return 'write'
    if (verb === 'publish') return 'local' // into a folder
    if (verb === 'nuget') return /^(?:push|delete)$/.test(next ?? '') ? 'write' : /^(?:locals|list|add|remove|update|enable|disable|config|why|verify|search)$/.test(next ?? '') ? 'local' : 'unknown'
    if (verb === 'ef') return /^(?:migrations|dbcontext)$/.test(next ?? '') ? 'local' : 'unknown'
  }
  const known = TOOL_LOCAL.test(verb) || TOOL_READ.test(verb)
  if (pos.slice(0, known ? 1 : 2).some((p) => /^(?:publish|push|upload|yank|owner|deploy|release)$/.test(p)) || (known && /^(?:publish|push|upload|yank)$/.test(next ?? '') && !TOOL_READ.test(verb))) return onlyTries(args) ? 'read' : 'write'
  return !known || next === 'run' ? 'unknown' : TOOL_READ.test(verb) ? 'read' : 'local'
}
// "poetry run pytest" is pytest: how many words come before the other program, and the flags that take a value
const STARTS_ANOTHER = { poetry: 0, uv: 0, bundle: 0, pipx: 0, hatch: 0, composer: 0, nvm: 1, rustup: 1 }
const RUN_TAKES = /^(?:--with(?:-\w+)?|--python|-p|--project|--directory|--extra|--group|--only-group|--env-file|--package|--index(?:-url)?|--default-index|--spec|--pip-args|-C)$/
const RUN_PLAIN = /^(?:--no-[\w-]+|--frozen|--locked|--isolated|--active|--offline|--dev|--all-extras|--quiet|-q|--verbose|-v|--)$/

// One simple command → [{ kind, what }], more than one when it starts others.
function one(raw, ctx) {
  const { bodies, shell, elsewhere } = ctx
  const powershell = shell === 'powershell'
  const bare = (w) => nameOf(w).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '')
  let isValue = raw.isValue
  let wrapped = false
  const methods = (raw.calls ?? []).map(methodKind).filter(Boolean)
  if (methods.length) return [...methods, ...one(Object.assign([...raw], { from: raw.from, isValue: raw.isValue }), ctx)]
  const stdin = []
  let input = null
  let words = []
  let leaves = false
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i]
    if (w.startsWith('\u0001')) { if (w.length > 1) stdin.push(bodies[Number(w.slice(1))]); continue }
    const m = /^(?:\d*|&)(<<<|<>|>>|>\||>|<)(.*)$/.exec(w)
    if (!m) { words.push(w); continue }
    const target = m[2] || raw[++i]
    if (/^\/dev\/(?:tcp|udp)\/(?!localhost\/|127\.)/.test(target ?? '') || (m[1] !== '<' && m[1] !== '<<<' && SHARE.test(target ?? ''))) leaves = true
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
  const is = (kind) => [{ kind: kind === 'local' && (leaves || landsElsewhere(prog, args)) ? 'unknown' : kind, what: tell([prog, ...args]) }]
  const nested = (text, as = shell) => judgeAll(String(text), { ...ctx, shell: as, depth: ctx.depth + 1 })
  const codeRuns = (code) => worst([{ kind: codeKind(code, langOf(prog)) }, ...startedIn(code).flatMap((c) => nested(c, 'bash')).filter((r) => r.kind === 'write')]).kind
  // the commands this one is asked to start, as words of its own or as one text
  const starts = (list) => {
    const at = list.findIndex((a) => !a.startsWith('@') && OUTWARD.has(bare(a))) // @scope/gh is a package
    return [...(at < 0 ? [] : one(list.slice(at), ctx)), ...list.filter((a) => /\s/.test(a) && OUTWARD.has(bare(a.trim().split(/\s+/)[0]))).flatMap((a) => nested(a))]
  }
  // what a pipe hands over, when the line says it
  const [feeder, ...fed] = raw.from ?? ['']
  const spoken = /^(?:echo|printf|write-output)$/.test(bare(feeder)) ? fed.filter((a) => !/^-[neE]+$/.test(a)).join(' ') : null
  const piped = /^(?:cat|type|get-content|gc)$/.test(bare(feeder)) ? plain(fed)[0] : input

  if (isValue || (powershell && /^\.[A-Za-z]\w*$/.test(program)) || (powershell ? /^(?:-|\[|[\d.]+,?$)/.test(program) : /^[\d.]+$/.test(program) && !args.length)) return leaves ? [{ kind: 'unknown', what: 'text sent to another machine' }] : [] // a value, a type or an operator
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
    const { flags, text, script } = shellArgs(prog, args)
    if (windows && flags.some((a) => /^-(?:e|ec|enc\w*)$/i.test(a))) return is('write') // encoded, so nobody can read it
    if (text?.length) return nested(windows ? text.join(' ').replace(/^\s*"([^"]*)"/, prog === 'cmd' ? '$1' : '$&') : text[0], as)
    if (script) return is(flags.includes('-n') ? 'local' : fileKind(script))
    if (stdin.length) return stdin.flatMap((s) => nested(s, as))
    if (piped) return is(fileKind(piped))
    if (spoken) return [...is('unknown'), ...nested(spoken, as)]
    return is(flags.some((a) => /^--(?:version|help)$/.test(a)) ? 'local' : 'unknown')
  }
  if (prog === 'eval' || prog === 'iex' || prog === 'invoke-expression') return [...(!args.length || args.some((a) => a.includes('$')) ? is('unknown') : []), ...nested(args.join(' '))]
  if (prog === 'source' || prog === '.') return is(/activate|env|rc$|profile/.test(args[0] ?? '') ? 'local' : fileKind(args[0] ?? ''))
  if (prog === 'find') {
    const each = args.flatMap((a, i) => { if (!/^-(?:exec|ok)(?:dir)?$/.test(a)) return []; const rest = args.slice(i + 1); const end = rest.findIndex((x) => x === ';' || x === '+'); return [end < 0 ? rest : rest.slice(0, end)] })
    return each.length ? each.flatMap((c) => one(c, ctx)) : is('local')
  }
  if (prog === 'fd') {
    const at = args.findIndex((a) => /^(?:-x|-X|--exec|--exec-batch)$/.test(a))
    const tied = args.some((a) => /^(?:-[xX].|--exec=|--exec-batch=)/.test(a))
    return at >= 0 && args[at + 1] ? one(args.slice(at + 1).filter((a) => a !== ';'), ctx) : is(tied ? 'unknown' : 'local')
  }
  if (prog === 'c8' || prog === 'nyc') { // they measure the program behind them
    const at = args.findIndex((a) => !a.startsWith('-') && (OUTWARD.has(bare(a)) || RUNTIMES.has(bare(a)) || TOOLS.has(bare(a)) || LOCAL.has(bare(a))))
    return at >= 0 ? one(args.slice(at), ctx) : is(!plain(args).length || /^(?:report|merge|instrument|check-coverage)$/.test(plain(args)[0]) ? 'local' : 'unknown')
  }
  if (prog === 'firebase' && args.includes('emulators:exec')) {
    const scripts = args.filter((a) => /\s/.test(a) && !a.startsWith('-'))
    return scripts.length ? scripts.flatMap((a) => nested(a)) : is('unknown')
  }
  if (prog === 'copy-item' && args.some((a) => /^-tos/i.test(a))) return is('write')
  if (prog === 'import-module' && args.some((a) => /[\\/]|\.ps[md]?1$/i.test(a))) return is(fileKind(args.find((a) => /[\\/]|\.ps[md]?1$/i.test(a))))
  if (RUNTIMES.has(prog)) {
    const [sub, next] = plain(args)
    if (prog === 'deno') {
      if (!sub || /^(?:test|lint|fmt|check|cache|info|doc|types|compile|bench|coverage|init|add|remove|install|uninstall|outdated)$/.test(sub)) return is('local')
      if (sub === 'task') return is(next ? scriptKind(next) : 'local')
      if (sub === 'eval') return is(codeRuns(next ?? ''))
      return is(/^(?:publish|deploy)$/.test(sub) ? 'write' : fileKind((sub === 'run' ? next : sub) ?? ''))
    }
    const lang = langOf(prog)
    const { flags, code, mod, script, rest } = runtimeArgs(lang, args)
    if (code.length) return is(codeRuns(code.join('\n')))
    if (mod === 'twine' || mod === 'pip') return one([mod, ...rest], ctx)
    if (mod !== null) return is(/^(?:pytest|unittest|venv|compileall|py_compile|json\.tool|black|ruff|mypy|build|doctest|timeit)$/.test(mod) ? 'local' : 'unknown')
    if (lang === 'node' && flags.includes('--test')) return is('local')
    if (script && flags.some((a) => ONLY_LOOKS[lang].test(a))) return is('local')
    if (prog === 'bun') return sub === 'x' ? one(args.slice(args.indexOf('x') + 1), ctx) : is(packageKind(prog, args))
    const installed = /(?:^|[\\/])node_modules[\\/]/.test(script ?? '') && LOCAL.has(nameOf(script).replace(/\.[cm]?js$/, ''))
    if (script) return is(installed || TEST_FILE.test(script) ? 'local' : fileKind(script))
    if (stdin.length) return is(worst(stdin.map((s) => ({ kind: codeRuns(s) }))).kind)
    if (spoken) return is(codeRuns(spoken))
    if (piped) return is(fileKind(piped))
    return is(flags.some((a) => /^(?:-v|-V+|--version|-h|--help)$/.test(a)) ? 'local' : 'unknown')
  }
  if (prog === 'git') return [...is(gitKind(args)), ...gitStarts(args).flatMap((c) => nested(c, 'bash'))]
  if (prog === 'gh' || prog === 'glab') return is(hubKind(args))
  if (['curl', 'wget', 'invoke-restmethod', 'irm', 'invoke-webrequest', 'iwr'].includes(prog)) return is(webKind(prog, args))
  if (['http', 'https', 'xh', 'httpie'].includes(prog)) return is(httpKind(args, Boolean(stdin.length || input || raw.from)))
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
  // nc that only knocks, or only listens
  if (MAILERS.has(prog)) return is(args.includes('-V') || (/^n(?:c|cat|etcat)$/.test(prog) && args.some((a) => /^-[a-zA-Z]*[zl]/.test(a))) ? 'local' : 'write')
  if (prog === 'declick') { const pos = plain(args); return is(pos[0] === 'run' ? (READ_NEXT.test(pos[2] ?? '') || readsByName(pos[2] ?? '', args) ? 'read' : 'write') : /^(?:list|describe|web|help)$/.test(pos[0] ?? 'help') || pos[1] === 'tree' ? 'read' : 'write') }
  if (['make', 'just', 'task', 'rake', 'gradle', 'gradlew', 'mvn', 'mvnw', 'ant'].includes(prog)) return is(args.some((a) => /^(?:-[PD])?(?:push|publish|deploy|upload|release)=(?!0|false|no|off)/i.test(a)) ? 'write' : worst([...plain(args).filter((a) => !a.includes('=')), ...(plain(args).length ? [] : ['all'])].map((a) => ({ kind: scriptKind(/^gradlew?$/.test(prog) ? a.split(':').pop() : a) }))).kind)
  if (TOOLS.has(prog)) {
    const [verb] = plain(args)
    const at = args.indexOf(verb) + 1
    if (STARTS_ANOTHER[prog] !== undefined && /^(?:run|exec)$/.test(verb ?? '')) {
      let i = at
      let odd = false
      while (i < args.length && args[i].startsWith('-') && !/^(?:-m|--module)$/.test(args[i])) { if (RUN_TAKES.test(args[i])) i++; else odd ||= !RUN_PLAIN.test(args[i]); i++ }
      const other = args[i] && args[i].startsWith('-') ? ['python', '-m', ...args.slice(i + 1)] : args.slice(i + STARTS_ANOTHER[prog])
      return [...(odd || !other.length ? is('unknown') : []), ...(other.length ? one(other, ctx) : [])]
    }
    const kind = toolVerb(prog, args)
    return kind === 'unknown' ? [...is(kind), ...starts(args)] : is(kind)
  }
  if (REMOTE_CLI.has(prog)) return is(cliKind(prog, args))
  if (prog === 'trap') return args[0] && !args[0].startsWith('-') ? nested(args[0]) : []
  if (LOCAL.has(prog) && !isOwn(program)) return is(REACHES[prog]?.(args, db.stdin) ? 'unknown' : 'local')
  if (/^get-[a-z]+$/.test(prog)) return is('local')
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
  const opens = powershell && (OPENS_CONNECTION.test(src) || SHARE_IN_CALL.test(src)) ? [{ kind: 'unknown', what: SHARE_IN_CALL.test(src) ? 'a file PowerShell writes on another machine' : 'a connection PowerShell opens itself' }] : []
  return [...opens, ...cmds.flatMap((c) => one(c, ctx)), ...inner.flatMap((t) => judgeAll(t, { ...ctx, depth: depth + 1 }))]
}
// Lines only PowerShell has: a variable that is set with its $, or a Verb-Noun to start with.
const LOOKS_POWERSHELL = /(?:^|[;\n{(|])\s*(?:\$[\w:.]+\s*[-+*/]?=(?!=)|(?:Get|Set|New|Remove|Select|Where|ForEach|Write|Test|Invoke|Start|Stop|Out|Join|Split|Copy|Move|ConvertTo|ConvertFrom|Measure|Sort|Format|Add|Import|Export)-[A-Z]\w+|\$[\w:.]+\(|\[[\w.]+\]::)/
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
  if (run.status === 'uncertain') return { possible: true, looked: null, calls: [], why: run.reason || 'The launch outcome is unknown.' }
  const outcome = run.outcome ?? run.verdict?.outcome ?? null
  const done = outcome === 'completed'
  const clean = (looked) => ({ possible: false, why: null, looked, calls: [] })
  if (run.unread) return { possible: true, looked: null, calls: [], why: 'Leg cannot read its own record of it, so what its agent did outside is unknown' }
  if (run.status === 'failed' && !run.agent_pid) return clean(0) // the agent was never started
  const calls = callsOf(card, run)
  const again = done ? ', and the step already finished once, so running it again could repeat that' : ''
  const open = worstFirst((calls ?? []).filter((c) => c.kind === 'write' || (c.kind === 'unknown' && !run.stays_here)))
  if (calls && !calls.partial && !open.length) return clean(calls.length)
  if (open.length) {
    const [first] = open
    const says = first.kind === 'write' ? `ran "${first.what}", which ${STATE_WORDS[first.state]}` : `ran "${first.what}", which Leg cannot judge`
    return { possible: true, looked: calls.length, ...(calls.partial ? { partial: true } : {}), calls: open.slice(0, 20).map(shown), why: `its agent ${says}${open.length > 1 ? `, and ${open.length - 1} more like it` : ''}${again}` }
  }
  if (run.network) return { possible: true, looked: null, calls: [], why: done ? 'its agent had network access and already finished once, so running it again could repeat what it did outside' : 'its agent had network access and did not finish, so what it did outside is unknown' }
  if (done || /^fake/.test(run.adapter ?? '') || ['plan', 'read-only'].includes(run.mode)) return clean(null)
  return { possible: true, looked: null, calls: [], why: 'its agent stopped early and Leg cannot read its record, so what it did outside is unknown' }
}

const pidAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch (err) { return err.code !== 'ESRCH' } }
// Nothing is settled about a run whose agent still works, whatever was written
// down about it. A pid from before the last restart belongs to somebody else now,
// and so may the pid of a run whose end was seen. One that would not die has no outcome.
const endSeen = (r) => r.status === 'exited' || (r.status === 'failed' && Boolean(r.ended_at)) || (r.status === 'killed' && Boolean(r.outcome))
export const agentAlive = (r) => !endSeen(r) && Boolean(r.agent_pid) && !(Date.parse(r.updated_at ?? '') < Date.now() - uptime() * 1000)
  && !['gone', 'reused'].includes(runOwner(r, 'agent'))
// Which rules a written verdict was made with. Raise it when a command can be
// judged differently, and what an older Leg wrote down is worked out again.
export const RULES = 3
const seen = new Map() // a run that ended does not change, and the board asks often
function outsideNow(card, run) {
  if (run.unread || run.status === 'uncertain') return outsideOf(card, run)
  if (run.outside?.rules === RULES) return run.outside
  const key = `${card.card_id}/${run.run}/${run.updated_at ?? ''}`
  if (!seen.has(key)) { if (seen.size > 2000) seen.clear(); seen.set(key, outsideOf(card, run)) }
  // the record can be gone by now, and then what was read in time stands
  if (run.outside && run.outside.looked !== null && seen.get(key).looked === null) return run.outside
  return seen.get(key)
}

// Is all of a question about commands Leg cannot judge, read from a whole
// record? Then "commands here stay on this machine" answers it, for the project.
// The writes come first in `calls`, so a cut-off list still shows one.
const onlyUnjudged = (q) => q.looked !== null && !q.partial && q.calls.length > 0 && q.calls.every((c) => c.kind === 'unknown')

// The runs a person has to look into before an agent may be started where this
// card stands: each one that stopped part-way, and each one that finished the
// very step that would now be done again. → [{ run, why }]
export function lookFirst(card, { runs = readRuns(card.card_id) } = {}) {
  const at = stationIndex(card.pipeline ?? [], card.station)
  const asked = openTerminals(card).map(terminalQuestion).filter(Boolean)
  const questions = [...asked, ...runs.filter((r, i) => {
    if (r.found) return false
    if (['launching', 'running'].includes(r.status) && runOwner(r, 'supervisor') === 'live') return false
    if ((r.outcome ?? r.verdict?.outcome) !== 'completed') return true
    // finished, and its verdict is still on its way to the card: nothing is started again
    if (i === runs.length - 1 && (!r.settled_at || (r.verdict && card.applied_run !== r.run && r.verdict.station === card.station && r.verdict.leg === card.leg))) return false
    const station = r.station ?? r.verdict?.station
    return !station || stationIndex(card.pipeline ?? [], station) >= at
  }).map((r) => ({ run: r.run, name: `Run ${r.run}`, adapter: r.adapter,
    ...(agentAlive(r) ? { possible: true, looked: null, calls: [], why: `its agent (process ${r.agent_pid}) is still running though Leg lost track of it, so what it does can still change` } : outsideNow(card, r)) })).filter((r) => r.possible).map((r) => ({ ...r, unjudged: onlyUnjudged(r) && !runs.find((x) => x.run === r.run).network }))]
  return questions.some((q) => q.unjudged) && staysHere(card.repo) ? questions.filter((q) => !q.unjudged) : questions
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
  const runs = readRuns(id)
  const open = lookFirst(card, { runs })
  for (const { run, terminal } of open) {
    if (terminal) {
      const s = readSession(terminal)
      if (isActive(s) && pidAlive(s.pid)) throw new FoundError(`The terminal ${terminal} is still working, so this can still change. End it first.`)
      continue
    }
    const r = runs.find((x) => x.run === run)
    if (!r || ['launching', 'running', 'uncertain'].includes(r.status)) throw new FoundError('The executor may still be working. Confirm it stopped before recording an answer.')
    if (agentAlive(r)) throw new FoundError(`The agent of run ${run} (process ${r.agent_pid}) is still running, so this can still change. End it first.`)
    if (r.unread && !['broken', 'missing'].includes(r.unread)) throw new FoundError(`The record of run ${run} cannot be read (${r.unread}), so an answer cannot be saved on it. Close what holds the file and try again.`)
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
    const snapshot = runs.find((x) => x.run === r.run)
    updateRun(id, r.run, (cur) => {
      const latest = readRuns(id).find((x) => x.run === r.run)
      if (!latest || contentHash(latest) !== contentHash(snapshot) || cur?.found) throw new FoundError('The run changed. Review the current evidence first.')
      if (snapshot.unread === 'broken') {
        const dir = join(cardDir(id), 'runs', String(r.run))
        copyFileSync(join(dir, 'run.json'), join(dir, 'run.broken.' + Date.now() + '.json'), constants.COPYFILE_EXCL)
      }
      mine = true
      return { ...(cur ?? { card_id: id, run: r.run, status: 'failed', receipt_problem: snapshot.unread, ended_at: at, settled_at: at }), found }
    })
    return mine
  }).map((r) => r.name)
}

// What the next agent is told about it, one line per run that was looked into.
export function foundLines(id, { runs = readRuns(id) } = {}) {
  const from = Object.values(readCard(id)?.terminals ?? {}).flatMap((t) => [
    ...(t.done ?? []).map((what) => `- A terminal that worked on this ran "${what}", and it finished. Do not run it again.`),
    ...(t.ran?.length ? [`- ${ranLine(t.ran.map((w) => `"${w}"`).join(', '))}`] : []),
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
// came back, `unsure` is what Leg cannot judge and has no clean result, and
// `ran` is what it cannot judge and ended well. Earlier
// agents of the same terminal stay in `done` and `answers`, and in `unread` when
// Leg could not read what they did, until a person has answered.
export function terminalOutside(s) {
  const calls = terminalCalls(s) ?? (neverAsked(s) ? [] : null)
  const writes = (calls ?? []).filter((c) => c.kind === 'write')
  // the same command, run again to the end, is how an agent recovers from an error
  const endedWell = (c) => calls.slice(calls.indexOf(c) + 1).some((d) => d.key === c.key && d.state === 'finished')
  const unknown = (calls ?? []).filter((c) => c.kind === 'unknown')
  const open = worstFirst((calls ?? []).filter((c) => (['write', 'unknown'].includes(c.kind) && c.state === 'unfinished') || (c.kind === 'write' && c.state === 'failed' && !endedWell(c))))
  const list = (cs) => [...new Set(cs.map((c) => c.what))]
  const before = s.outside && !s.outside.found ? s.outside : null
  return {
    agent: s.agent, at: new Date().toISOString(), looked: calls && !calls.partial ? calls.length : null, found: null, answers: s.outside?.answers ?? [],
    ask: open.slice(0, 20).map(shown), unsure: [...new Set([...(before?.unsure ?? []), ...list(unknown.filter((c) => c.state !== 'finished' && !endedWell(c)))])].slice(-10),
    ran: [...new Set([...(s.outside?.ran ?? []), ...list(unknown.filter((c) => c.state === 'finished'))])].slice(-10),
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

const ranLine = (list) => `These finished, and Leg cannot tell whether they changed something outside this machine: ${list}. If one could have, look there before you run it again.`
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
    o.ran?.length ? `- ${ranLine(quoted(o.ran))}` : null,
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
  const { agent, looked, ask, unsure, ran, done, answers, unread } = terminalOutside(s)
  // nobody watches a card, so what went wrong and cannot be judged is asked here too
  const wrong = unsure.filter((w) => !ask.some((c) => c.what === w)).map((what) => ({ kind: 'unknown', what, state: 'failed', at: null }))
  return { agent, looked, ask: [...ask, ...wrong].slice(0, 20), ran, done, answers, unread }
}
function terminalQuestion(id) {
  const o = terminalFacts(id)
  if (o.looked !== null && !o.ask.length && !o.unread.length) return null
  const why = !o.agent ? 'its record is gone, so what it did outside is unknown' : o.ask.length ? askWhy(o) : `Leg cannot read what ${unreadable(o)} did there, so what it did outside is unknown`
  return { run: id, name: `Terminal ${id.split('-').pop()}`, terminal: id, adapter: o.agent ?? 'unknown', looked: o.looked, calls: o.ask, why,
    // what a terminal does can still change while it works
    unjudged: !isActive(readSession(id)) && !o.unread.length && onlyUnjudged({ looked: o.looked, calls: o.ask }) }
}
// Called where an agent is started, after the question is settled.
export function keepTerminals(card) {
  const open = openTerminals(card).filter((t) => !isActive(readSession(t)))
  return open.length ? { ...card.terminals, ...Object.fromEntries(open.map((t) => [t, { ...terminalFacts(t), clear: true }])) } : null
}
