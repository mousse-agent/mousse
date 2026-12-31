import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { CONTROL_NAMES } from './fixtures/pageCalls'
import { OFF_THE_DESKTOP } from './support/offTheDesktop'

/** One run of a real applet page (tests/fixtures/applet-pictures) that shows pictures from the web and then tries to leak. */
interface Evidence {
  widths: Record<string, number>
  pixel: number[]
  css: number[]
  around: Record<string, string>
  links: [number, string]
  left: Record<string, string>
  leaked: string[]
  asked: string[]
  none: Record<string, number>
  /** What became of each way to ask for a name other than by a request, each in a page of its own. */
  ways: Record<string, string>
  /** Every made-up host Chromium's network log names. */
  names: string[]
}
let evidence: Evidence
let directory: string
beforeAll(async () => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-applet-pictures-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await build({ entryPoints: [resolve('tests/fixtures/applet-pictures/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_APPLET_PICTURES_DIRECTORY: directory }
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

it('draws the pictures its source names in markup, styles and a script, and leaves one that could not be read broken', () => {
  expect(evidence.widths).toEqual({ html: 8, gone: 0, script: 8 })
  expect(evidence.pixel).toEqual([0, 0, 255, 255])
  expect(evidence.css).toEqual([0, 255, 0])
})

it('asks for exactly those pictures, and nothing the page makes up loads or leaves the computer, not even as a name to look up', () => {
  expect([...evidence.asked].sort()).toEqual(['css', 'gone', 'html', 'script'].map((name) => `https://pictures.invalid/${name}.png`))
  expect(evidence.leaked).toEqual([])
  expect(evidence.around).toEqual({ document: 'SecurityError', script: 'SecurityError', open: 'SecurityError', leave: 'SecurityError' })
  // The control tried the same ways, and the log shows each; no name of an applet's page is in it, its own pictures' included.
  expect(evidence.names).toEqual([...CONTROL_NAMES, 'control-hint.invalid', 'control-image.invalid'].sort())
  expect(evidence.ways).toEqual({
    'hint-page': 'tried',
    'hint-frame': 'TypeError',
    'call-page': 'TypeError',
    'call-frame': 'SecurityError',
    'call-numbered': 'SecurityError',
    'call-named': 'SecurityError',
    'call-script': 'ended',
    'call-loaded': 'SecurityError'
  })
})

it('never shows another page: a link there does nothing, and a script that goes there ends the applet', () => {
  expect(evidence.links).toEqual([1, '#here'])
  expect(Object.keys(evidence.left)).toHaveLength(3)
  for (const outcome of Object.values(evidence.left)) expect(outcome, JSON.stringify(evidence.left)).toMatch(/^stayed$|tried to open another page/)
})

it('shows no picture from the web that Mousse did not list for it', () => {
  expect(evidence.none).toEqual({ html: 0, gone: 0, script: 0 })
})
