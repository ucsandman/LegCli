// leg hub: which other systems the inbox and the Health page may read.
//   leg hub [status] [--json]
//   leg hub connect dashclaw <url> | agent-comms <folder> | agnostic <folder> | declick [folder]
//   leg hub disconnect <source>
import { CONNECTABLE, DASHCLAW_KEY_ENV, connectSource, disconnectSource, hubFile } from './config.mjs'
import { SourceError } from './contract.mjs'
import { createHub } from './inbox.mjs'

const WORD = { ok: 'reading', stale: 'out of date', unavailable: 'not answering', unconfigured: 'not connected' }

export async function hubCommand(cmd, args, { out, die }) {
  try {
    if (!cmd || cmd === 'status') {
      const h = await createHub().health()
      if (args.json) { out(JSON.stringify(h, null, 2)); return 0 }
      for (const s of h.sources) {
        out(`${s.label.padEnd(24)} ${WORD[s.state].padEnd(14)} ${s.where ?? ''}${s.volume ? `  read ${s.volume.read} of ${s.volume.total}` : ''}`.trimEnd())
        if (s.error ?? s.note) out(`${' '.repeat(25)}${s.error ?? s.note}`)
      }
      out('\nRead from this terminal just now. A running board reads with the settings it was started with; its Health page shows those.')
      return 0
    }
    if (cmd === 'connect') {
      const [id, value] = args._
      if (!id) die(2, `usage: leg hub connect <${CONNECTABLE.join('|')}> <url or folder>`)
      const entry = connectSource(id, value)
      out(`Leg reads ${id} from ${entry.url ?? entry.path}. Saved in ${hubFile()}. It only reads.`)
      if (id === 'dashclaw') out(`Its key is never saved. Set ${DASHCLAW_KEY_ENV} where you start the board; DASHCLAW_API_KEY is not used.`)
      return 0
    }
    if (cmd === 'disconnect') {
      const id = args._[0] || die(2, `usage: leg hub disconnect <${CONNECTABLE.join('|')}>`)
      out(disconnectSource(id) ? `Leg no longer reads ${id}.` : `${id} was not connected.`)
      return 0
    }
  } catch (err) {
    if (err instanceof SourceError) die(2, err.message)
    throw err
  }
  return die(2, `unknown hub command "${cmd}" (status|connect|disconnect)`)
}
