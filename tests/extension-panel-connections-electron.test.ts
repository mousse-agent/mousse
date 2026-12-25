import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { CONTROL_NAMES } from './fixtures/pageCalls'
import { OFF_THE_DESKTOP } from './support/offTheDesktop'

/** One run of a real extension panel (tests/fixtures/extension-panel-connections) with declared hosts, that then tries every other way out. */
interface Evidence {
  /** The width of the panel's own picture, and what each address answered. */
  reached: Record<string, number | string>
  /** Every request the hosts got. */
  seen: string[]
  /** What became of each way out, each in a panel of its own. */
  ways: Record<string, string>
  /** Every made-up host Chromium's network log names. */
  names: string[]
}
let evidence: Evidence
let directory: string
beforeAll(async () => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-panel-connections-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    const common = { bundle: true, platform: 'node', logLevel: 'silent', external: ['electron'] } as const
    await build({ ...common, entryPoints: [resolve('tests/fixtures/extension-panel-connections/main.ts')], outfile: join(directory, 'main.mjs'), format: 'esm' })
    await build({ ...common, entryPoints: [resolve('src/preload/extensionPanelGuest.ts')], outfile: join(directory, 'extensionPanelGuest.cjs'), format: 'cjs' })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_PANEL_CONNECTIONS_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Evidence
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
  }
}, 60_000)
afterAll(() => {
  const resolvedTemp = realpathSync(tmpdir())
  if (directory && (resolve(directory).startsWith(resolvedTemp + '/') || resolve(directory).startsWith(resolvedTemp + '\\')))
    rmSync(directory, { recursive: true, force: true })
})

it('reaches the hosts its manifest declares, also from one to the other, and no other', () => {
  expect(evidence.reached).toEqual({
    own: 1,
    'first.example/text': 'from first.example',
    'first.example/to-second': 'from second.example',
    'first.example/to-other': 'refused',
    'other.example/text': 'refused'
  })
  expect(evidence.seen).toEqual(['first.example/text', 'first.example/to-second', 'second.example/text', 'first.example/to-other'])
})

it('lets nothing the page makes up leave the computer, not even as a name to look up', () => {
  // The control tried the same ways, and the log shows each: none of the panel's is in it.
  expect(evidence.names).toEqual(CONTROL_NAMES)
  expect(evidence.ways).toEqual({
    'hint-page': 'tried',
    'hint-frame': 'tried',
    'call-page': 'TypeError',
    'call-frame': 'TypeError',
    'call-numbered': 'ended',
    'call-named': 'ended',
    'call-script': 'ScriptRefused',
    'call-loaded': 'TypeError'
  })
})
