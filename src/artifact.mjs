// artifact: what exactly was checked. A green test is a fact about the files it
// ran on, not about the card, so the test station records the git tree of the
// checkout beside its verdict, and anyone quoting the verdict later compares
// it with the tree that is there now. One changed byte is a different tree.
//
// The tree is written through a throwaway index and a throwaway object folder,
// so the checkout's own index, branch, objects and files are never touched,
// and a commit of the same content keeps the same tree. (A clean filter the
// repository configures, such as Git LFS, runs as it does for any `git add`.)
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Leg's own bookkeeping changes on every run and is nobody's work product
const OWN = ['.leg', '.baton', '.context-handoffs', '.dashclaw-local']

function git(cwd, args, scratch, timeoutMs) {
  return new Promise((res, rej) => {
    execFile('git', args, { cwd, windowsHide: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 128 * 1024 * 1024, env: { ...process.env, MSYS_NO_PATHCONV: '1', ...scratch } }, (err, out) => (err ? rej(err) : res(out.trim())))
  })
}

// A repository inside the checkout, submodule or not, is one commit id in the
// tree: an edit inside it that nobody committed would not show.
async function nestedEdits(dir, scratch, timeoutMs) {
  const nested = (await git(dir, ['ls-files', '--stage', '-z'], scratch, timeoutMs)).split('\0').filter((l) => l.startsWith('160000 ')).map((l) => join(dir, l.slice(l.indexOf('\t') + 1)))
  for (const n of nested) if (existsSync(join(n, '.git')) && await git(n, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], {}, timeoutMs)) return true
  return false
}

// → the 40-character tree id, or null when it cannot be read. Null is never
// equal to anything: a tree nobody could read confirms nothing.
export async function treeOf(dir, { timeoutMs = 20000 } = {}) {
  if (!dir || !existsSync(dir)) return null
  let tmp = null
  try {
    tmp = await mkdtemp(join(tmpdir(), 'leg-tree-'))
    const objects = resolve(dir, await git(dir, ['rev-parse', '--git-path', 'objects'], {}, timeoutMs))
    const scratch = { GIT_INDEX_FILE: join(tmp, 'index'), GIT_OBJECT_DIRECTORY: join(tmp, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects }
    await mkdir(scratch.GIT_OBJECT_DIRECTORY)
    await git(dir, ['read-tree', 'HEAD'], scratch, timeoutMs)
    await git(dir, ['add', '-A'], scratch, timeoutMs)
    // dropped afterwards: `add` refuses an exclude that names an ignored folder
    await git(dir, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...OWN], scratch, timeoutMs)
    if (await nestedEdits(dir, scratch, timeoutMs)) return null
    const tree = await git(dir, ['write-tree'], scratch, timeoutMs)
    return /^[0-9a-f]{40,64}$/.test(tree) ? tree : null
  } catch { return null } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}

// What git itself compares to decide whether a checkout moved: the commit, the
// changed paths, and the size and time of each of those files, plus the files
// git was told not to look at. Two cheap reads, against writing every file of
// the checkout into a tree again. → null when that is not enough to tell.
async function movedMark(dir, timeoutMs) {
  const [out, files] = await Promise.all([
    git(dir, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=all', '--ignore-submodules=none', '-z'], {}, timeoutMs),
    git(dir, ['ls-files', '-v', '-z'], {}, timeoutMs),
  ])
  // assume-unchanged is a lower-case tag, skip-worktree an S
  const paths = files.split('\0').filter((l) => /^[a-zS] /.test(l)).map((l) => l.slice(2))
  const rows = out.split('\0')
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const before = { 1: 8, 2: 9, u: 10, '?': 1 }[r[0]] // fields in front of the path
    if (before) paths.push(r.split(' ').slice(before).join(' '))
    if (r[0] === '?' && r.endsWith('/')) return null // an untracked repository: git does not look inside
    if (r[0] === '2') i++ // a rename carries its old path in a row of its own
  }
  const stats = await Promise.all(paths.map((p) => stat(join(dir, p)).then((x) => `${x.size}:${x.mtimeMs}`, () => 'gone')))
  return createHash('sha256').update(JSON.stringify([out, stats])).digest('hex')
}

// treeOf for a page that polls. Each checkout is looked at once in half a
// minute however many ask, and its tree is only written again after it moved.
const recent = new Map() // dir -> { at, mark, tree, read }
export function recentTree(dir, { maxAgeMs = 30000, now = Date.now(), timeoutMs = 20000 } = {}) {
  const hit = recent.get(dir)
  if (hit && now - hit.at < maxAgeMs) return hit.read
  const next = { at: now, mark: null, tree: null, read: null }
  next.read = (async () => {
    if (!dir || !existsSync(dir)) return null
    next.mark = await movedMark(dir, timeoutMs).catch(() => null)
    next.tree = next.mark && hit?.mark === next.mark && hit.tree ? hit.tree : await treeOf(dir, { timeoutMs })
    return next.tree
  })()
  recent.set(dir, next)
  if (recent.size > 500) recent.delete(recent.keys().next().value)
  return next.read
}

// The first line of a green check's record is Leg's and is always there; the
// rest is the output of the check, which can say anything.
const TREE_LINE = /^tested tree ([0-9a-f]{40,64})(?:\n|$)/
export const treeLine = (tree) => `tested tree ${tree ?? 'unknown'}`
export const treeIn = (body) => TREE_LINE.exec(String(body ?? ''))?.[1] ?? null
