/**
 * A daemon that goes down one way (`argv[3]`), for tests/run/restartCauseProcess.test.ts. It boots a run engine on the
 * profile in `argv[2]`, starts a run, prints `running <runId>`, then:
 * - `disk-full`: a real SQLite "database or disk is full" error (a database capped at a few pages) is thrown uncaught;
 * - `crash`: any other error is thrown uncaught;
 * - `requested`: a stop request starts the shutdown, which is forced past its deadline before it drains;
 * - `abrupt`: the process kills itself, with no shutdown at all.
 * The uncaught failures go through the daemon's own handlers (`createProcessFailureHandlers`), whose shutdown records why
 * (`noteDaemonStopCause`) and never drains, as a shutdown that runs out of time.
 */
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { createProcessFailureHandlers, noteDaemonStopCause } from '../../src/cli/daemonDiagnostics'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'

const [profileHome, mode] = process.argv.slice(2) as [string, string]

async function main(): Promise<void> {
  const store = new RunStore(new ProfileDatabase({ profileHome }))
  const engine = new RunEngine({ store })
  engine.reconcileOnBoot()
  const sent = await engine.dispatch({ kind: 'send', starter: 'local', threadId: 'thread-1', clientRequestId: 'req-1', source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('send rejected')
  engine.markStarting(sent.runId)
  engine.markRunning(sent.runId)
  // The daemon's lifecycle as the service sees it: its open profiles, here this one engine.
  const state = { mms: { noteStopCause: (cause: Parameters<RunEngine['noteEnding']>[0]) => engine.noteEnding(cause) } }
  const handlers = createProcessFailureHandlers({
    logLine: (line) => process.stderr.write(`${line}\n`),
    // A shutdown that records why and never drains: the deadline ends the process first.
    shutdown: async (reason) => { noteDaemonStopCause(state, reason) },
    flushSync: () => undefined,
    exit: (code) => process.exit(code),
    shutdownTimeoutMs: 10
  })
  process.on('uncaughtException', handlers.onUncaughtException)
  process.stdout.write(`running ${sent.runId}\n`)

  if (mode === 'disk-full') {
    const tiny = new DatabaseSync(join(profileHome, 'tiny.db'))
    tiny.exec('PRAGMA page_size = 1024; PRAGMA max_page_count = 4; CREATE TABLE t(x BLOB)')
    let failure: unknown
    try {
      for (let index = 0; index < 100; index += 1) tiny.prepare('INSERT INTO t VALUES (?)').run(Buffer.alloc(1024))
    } catch (error) {
      failure = error
    }
    if (!failure) throw new Error('the capped database never filled')
    setTimeout(() => { throw failure })
  } else if (mode === 'crash') {
    setTimeout(() => { throw new Error('something broke') })
  } else if (mode === 'requested') {
    noteDaemonStopCause(state, 'stop-request')
    // Forced past the deadline: the process ends before anything drained (`ended_at` stays unset).
    process.exit(0)
  } else if (mode === 'abrupt') {
    process.kill(process.pid, 'SIGKILL')
  } else {
    throw new Error(`unknown mode ${mode}`)
  }
}

void main()
