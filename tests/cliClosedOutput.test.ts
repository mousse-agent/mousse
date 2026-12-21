import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { OUTPUT_CLOSED_EXIT_CODE } from '../src/cli/cliProcessGuard'

// A CLI command whose reader goes away (`Mousse --cli bridge attach … | head -c1`) ends quietly, and no uncaught error
// in CLI mode reaches Electron's error dialog. Real child processes with real pipes: the EPIPE comes from the OS.
//
// Inputs: which stream closes (stdout, stderr); whether the command prints until stopped (declared, with or without
// its own stop) or is one-shot; an uncaught error instead of a closed stream; and, as the control, no guard at all.

const GUARD_URL = pathToFileURL(resolve('src/cli/cliProcessGuard.ts')).href

// Runs in the child. Its first listener stands in for Electron's main process, which registers one before the app's
// code runs and shows "A JavaScript error occurred in the main process" only when it is the only listener
// (electron/lib/browser/init.ts). Events the parent checks go to fd 3, which stays open whatever the test closes.
const CHILD = `
const { writeSync } = await import('node:fs')
const [stream, kind, guarded] = process.argv.slice(1)
const tell = (event) => writeSync(3, event + '\\n')
process.on('uncaughtException', () => { if (process.listenerCount('uncaughtException') === 1) tell('dialog') })
const { guardCliProcess, readerMayLeave } = await import(${JSON.stringify(GUARD_URL)})
if (guarded === 'guarded') guardCliProcess((code) => { tell('exit ' + code); process.exit(code) })
const out = process[stream]
const timer = setInterval(() => out.write('x'.repeat(512) + '\\n'), 2)
if (kind === 'stops') readerMayLeave(() => { tell('stopped'); clearInterval(timer) })
if (kind === 'declared') readerMayLeave()
if (kind === 'crash') setTimeout(() => { throw new Error('the command broke') }, 0)
`

interface Outcome {
  code: number | null
  events: string[]
  stderr: string
}

/** Starts the child, closes `close` once it has printed there, and resolves when the child exits or shows a dialog. */
function run(stream: 'stdout' | 'stderr', kind: string, guarded: boolean, close: 'stdout' | 'stderr' | 'none'): Promise<Outcome> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', CHILD, stream, kind, guarded ? 'guarded' : 'bare'], {
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const events: string[] = []
    let stderr = ''
    const readFd3 = child.stdio[3] as NodeJS.ReadableStream
    readFd3.setEncoding('utf8')
    readFd3.on('data', (chunk: string) => {
      events.push(...chunk.split('\n').filter(Boolean))
      // Electron keeps running after its dialog: the control ends here instead of hanging.
      if (events.includes('dialog')) {
        child.kill('SIGKILL')
      }
    })
    if (close !== 'stderr') child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    if (close !== 'none') child[close]!.once('data', () => child[close]!.destroy())
    else child.stdout!.resume()
    if (close === 'stderr') child.stdout!.resume()
    child.once('error', fail)
    child.once('close', (code) => done({ code, events, stderr }))
  })
}

describe('a CLI command whose output closes', () => {
  it('control: with no guard, a closed stdout reaches the error dialog and the process keeps running', async () => {
    const outcome = await run('stdout', 'oneShot', false, 'stdout')
    expect(outcome.events).toContain('dialog')
    expect(outcome.code).toBeNull() // killed by the test, not exited
  })

  it.each([
    // The reader leaving is how a command that prints until stopped ends: told like Ctrl+C, it ends with its own code.
    { name: 'a declared command with a stop is stopped and exits 0', stream: 'stdout', kind: 'stops', events: ['stopped'], code: 0 },
    { name: 'a declared command without a stop exits 0 at once', stream: 'stdout', kind: 'declared', events: ['exit 0'], code: 0 },
    // Anything else had its output cut short.
    { name: 'a one-shot command exits non-zero', stream: 'stdout', kind: 'oneShot', events: [`exit ${OUTPUT_CLOSED_EXIT_CODE}`], code: OUTPUT_CLOSED_EXIT_CODE },
    { name: 'a closed stderr ends it the same way', stream: 'stderr', kind: 'oneShot', events: [`exit ${OUTPUT_CLOSED_EXIT_CODE}`], code: OUTPUT_CLOSED_EXIT_CODE }
  ] as const)('$name', async ({ stream, kind, events, code }) => {
    const outcome = await run(stream, kind, true, stream)
    expect(outcome.events).toEqual(events)
    expect(outcome.code).toBe(code)
    if (stream === 'stdout') expect(outcome.stderr).toBe('')
  })

  it('an uncaught error prints to stderr and exits 1 without the dialog', async () => {
    const outcome = await run('stdout', 'crash', true, 'none')
    expect(outcome.events).toEqual(['exit 1'])
    expect(outcome.code).toBe(1)
    expect(outcome.stderr).toContain('Error: the command broke')
  })
})
