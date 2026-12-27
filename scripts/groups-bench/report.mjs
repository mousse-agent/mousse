// What every kind of run keeps: its name and folders, its steps, its logs and its report. Nothing here knows what is tested.
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { root, work } from './builds.mjs'
import { checkCancelled, Failed, Missing } from './lib.mjs'
import { outcome } from './session.mjs'

/** A log without folders of this computer, keys or other long secrets, and without the emulator's boot settings. */
export function redact(text, folder) {
  return text
    .replaceAll(folder, '<run>')
    .replaceAll(root, '<checkout>')
    .replaceAll(homedir(), '<home>')
    .replace(/^.*androidboot\..*\n?/gm, '')
    .replace(/[0-9a-f]{40,}|[\w+/]{60,}={0,2}/gi, '<long value>')
}

const say = (line) => console.log(line)

/**
 * A new run with a folder for its report (`out`) and one that is gone afterwards (`folder`). From here on Ctrl+C aborts
 * `ending`, so that the run ends in order, with a report.
 */
export function openRun() {
  const id = randomBytes(3).toString('hex')
  const started = new Date()
  const ending = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => ending.abort(new Failed('interrupted')))
  const out = join(work, 'runs', `${started.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${id}`)
  mkdirSync(out, { recursive: true })
  const folder = mkdtempSync(join(tmpdir(), `groups-bench-${id}-`))
  const logs = {}
  const report = { version: 4, run: id, result: 'failed', started: started.toISOString(), seconds: 0, problem: null, steps: [], record: [], cleanedUp: false }

  return {
    id, out, folder, ending, report, say,
    place: (name) => (mkdirSync(join(folder, name), { recursive: true, mode: 0o700 }), join(folder, name)),
    logTo: (name) => ((logs[name] = ''), (text) => (logs[name] += text)),

    /** Runs one step and reports it: what it was, how it was seen, how long it took and what was there. */
    async step(name, seenBy, act) {
      checkCancelled()
      const from = Date.now()
      const entry = { name, seenBy, ok: false, ms: 0 }
      report.steps.push(entry)
      try {
        const seen = await act()
        entry.ok = true
        if (Array.isArray(seen)) {
          entry.messages = seen
          if (seenBy === 'server record') report.record = seen
        }
      } catch (error) {
        entry.problem = error.message
        // Whatever runs beside it stops too.
        ending.abort(error)
        throw error
      } finally {
        entry.ms = Date.now() - from
        say(`${entry.ok ? 'ok  ' : 'FAIL'} ${(entry.ms / 1000).toFixed(1).padStart(5)} s  ${name} [${seenBy}]`)
      }
    },

    /** After `session`: removes the folder, writes the report and logs, says how it went and gives the exit status. */
    close({ error, trouble, fault, summary }) {
      if (error && !(error instanceof Failed) && !(error instanceof Missing)) logs.bench = String(error.stack)
      try {
        // Something that still runs may still use it.
        if (trouble.length) trouble.push(`the run's folder ${basename(folder)} was kept`)
        else rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch (failed) {
        trouble.push(`the run's folder ${basename(folder)} could not be removed (${failed.code})`)
      }
      Object.assign(report, outcome({ error, trouble: trouble.map((text) => redact(text, folder)), fault, unmet: report.unmet }))
      report.problem &&= redact(report.problem, folder)
      report.seconds = Math.round((Date.now() - started) / 1000)
      for (const step of report.steps) if (step.problem) step.problem = redact(step.problem, folder)
      for (const [name, text] of Object.entries(logs)) if (text) appendFileSync(join(out, name + '.log'), redact(text, folder))
      writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')

      for (const line of summary(report)) say(line)
      say(`Report: ${relative(process.cwd(), join(out, 'report.json'))}`)
      return { passed: 0, failed: 1, 'not run': 2 }[report.result]
    }
  }
}
