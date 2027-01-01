// claude adapter — Claude Code headless (`claude -p --output-format json`).
// Facts and sources: docs/cli-contracts.md § claude.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { sanitizeEnv } from '../env.mjs'
import { resolveNpmCliEntry } from './resolve.mjs'
import { assertAllowed, firstExisting, onPath } from './common.mjs'

const adapter = {
  name: 'claude',
  stdin: 'pipe', // the prompt goes to stdin; argv stays short
  takesSessionId: true, // `--session-id <uuid>` names the conversation, and its transcript, up front
  modes: {
    default: 'acceptEdits',
    // claude 2.1.332 --permission-mode choices; the bypass mode is never allowed.
    allowed: ['acceptEdits', 'auto', 'plan', 'manual', 'dontAsk'],
  },
  forbiddenFlags: ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--permission-mode=bypassPermissions', 'bypassPermissions'],
  resolve() {
    let bin = (process.env.LEG_CLAUDE_BIN || process.env.BATON_CLAUDE_BIN) || firstExisting([
      join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude'),
    ], null)
    // Installed with npm on Windows, Claude Code puts only claude, claude.cmd
    // and claude.ps1 on PATH, and a shell-less spawn runs none of them. The
    // package's own bin is the native program ("bin": {"claude":
    // "bin/claude.exe"} in 2.1.332, read from a real install), so that is what
    // starts. POSIX npm links a runnable claude onto PATH, so POSIX is unchanged.
    if (!bin && process.platform === 'win32' && !onPath('claude')) {
      const entry = resolveNpmCliEntry('@anthropic-ai/claude-code', 'claude')
      if (entry && existsSync(entry)) bin = entry
    }
    bin ||= 'claude'
    return { bin, viaNode: /\.(mjs|cjs|js)$/.test(bin), entry: null }
  },
  argv(opts = {}) {
    const mode = assertAllowed(adapter, opts)
    const { bin, viaNode } = adapter.resolve()
    const args = ['-p', '--output-format', 'json', '--permission-mode', mode]
    if (opts.maxTurns) args.push('--max-turns', String(opts.maxTurns))
    if (opts.resume) args.push('--resume', opts.resume)
    else if (opts.sessionId) args.push('--session-id', opts.sessionId)
    if (opts.model) args.push('--model', opts.model)
    if (opts.allowedTools?.length) args.push('--allowedTools', opts.allowedTools.join(','))
    // The Agent tool is never denied: a lead without it degrades to solo (LESSONS 07-10).
    return viaNode ? { bin: process.execPath, args: [bin, ...args] } : { bin, args }
  },
  env(base) { return sanitizeEnv(base) },
  parseResult(text) {
    let j
    try { j = JSON.parse(text) } catch { return null }
    if (!j || typeof j !== 'object') return null
    return {
      session_id: j.session_id ?? null,
      last_message: typeof j.result === 'string' ? j.result : null,
      stop_reason: j.stop_reason ?? null,
      subtype: j.subtype ?? null,
      is_error: j.is_error ?? null,
      num_turns: j.num_turns ?? null,
      terminal_reason: j.terminal_reason ?? null,
      api_error_status: j.api_error_status ?? null,
      permission_denials: Array.isArray(j.permission_denials) ? j.permission_denials.length : null,
      raw: j,
    }
  },
}

export default adapter
