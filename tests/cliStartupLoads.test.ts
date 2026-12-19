/**
 * Agents run mousse-cli for many small reads. Each command loads only its own code: the shipped bundle is split, and
 * the CLI picks a command before loading it. This runs the real bundle and records every file Node loads, so a static
 * import of a command module (or of anything that pulls in the daemon's packages) fails here.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { productBuild } from './support/build'

let entry = ''
let cliFolder = ''
let work = ''
let hook = ''

beforeAll(async () => {
  entry = (await productBuild()).entry
  cliFolder = join(entry, '..')
  work = mkdtempSync(join(tmpdir(), 'mousse-cli-loads-'))
  hook = join(work, 'record-loads.mjs')
  writeFileSync(hook, [
    "import { registerHooks } from 'node:module'",
    "import { writeFileSync } from 'node:fs'",
    'const loaded = []',
    'registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context) } })',
    "process.on('exit', () => writeFileSync(process.env.MOUSSE_TEST_LOADS, JSON.stringify(loaded)))"
  ].join('\n'))
}, 300_000)

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true })
})

/** Runs the CLI with `args` on an empty home and returns the files it loaded. */
function loadsOf(args: string[]): { files: string[]; status: number | null; stdout: string } {
  const record = join(work, `loads-${args.join('-')}.json`)
  const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_TEST_LOADS: record }
  for (const key of ['MOUSSE_HOME', 'MOUSSE_CLI', 'ELECTRON_RUN_AS_NODE']) delete env[key]
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, entry, '--home', join(work, 'home'), ...args], {
    env, encoding: 'utf8', timeout: 60_000, windowsHide: true
  })
  const urls = JSON.parse(readFileSync(record, 'utf8')) as string[]
  return { files: urls.filter((url) => url.startsWith('file:')).map((url) => fileURLToPath(url)), status: run.status, stdout: run.stdout }
}

const bundleBytes = () => readdirSync(cliFolder).filter((name) => name.endsWith('.js')).reduce((sum, name) => sum + statSync(join(cliFolder, name)).size, 0)

describe('mousse-cli startup', () => {
  // `login` is a retired command: it runs its module and fails before any daemon connection.
  it.each([['--version'], ['--help'], ['agents', '--help'], ['login']])('%s loads no package and a small part of the bundle', (...args) => {
    const { files, status, stdout } = loadsOf(args)
    if (args[0] !== 'login') {
      expect(status).toBe(0)
      expect(stdout.length).toBeGreaterThan(0)
    } else expect(status).toBe(1)
    expect(files.filter((file) => !file.startsWith(cliFolder + sep) && file.includes('node_modules'))).toEqual([])
    const loadedBytes = files.filter((file) => file.startsWith(cliFolder)).reduce((sum, file) => sum + statSync(file).size, 0)
    expect(loadedBytes).toBeLessThan(bundleBytes() / 20)
  })
})
