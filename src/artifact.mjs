// artifact: what exactly was checked. A green test is a fact about the files it
// ran on, not about the card, so the test station records the git tree of the
// checkout beside its verdict, and anyone quoting the verdict later compares
// it with the tree that is there now. One changed byte is a different tree.
//
// The tree is written through a throwaway index and a throwaway object folder,
// so the checkout's own index, branch, objects and files are never touched,
// and a commit of the same content keeps the same tree.
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Leg's own bookkeeping changes on every run and is nobody's work product
const OWN = ['.leg', '.baton', '.context-handoffs', '.dashclaw-local']

function git(cwd, args, scratch, timeoutMs) {
  return new Promise((res, rej) => {
    execFile('git', args, { cwd, windowsHide: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, MSYS_NO_PATHCONV: '1', ...scratch } }, (err, out) => (err ? rej(err) : res(out.trim())))
  })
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
    const tree = await git(dir, ['write-tree'], scratch, timeoutMs)
    return /^[0-9a-f]{40,64}$/.test(tree) ? tree : null
  } catch { return null } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}

const TREE_LINE = /^tested tree ([0-9a-f]{40,64})$/m
export const treeLine = (tree) => (tree ? `tested tree ${tree}` : null)
export const treeIn = (body) => TREE_LINE.exec(String(body ?? ''))?.[1] ?? null
