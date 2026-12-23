import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import electron from 'electron'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'

// The real OS vault, in Electron processes of their own, as the service has it: DPAPI on Windows, and on Linux the
// keyring or, on a runner without one, Chromium's fixed password. A Mac test build is unsigned and uses no keychain.
let directory: string
type Answer = { protected: boolean; kept: { id: string; text: string }[]; wrote: boolean }
function run(action: string, userData = 'user-data'): Answer {
  const answer = join(directory, 'answer.json')
  rmSync(answer, { force: true })
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const flags = process.platform === 'linux' ? ['--no-sandbox'] : []
  const done = spawnSync(electron as unknown as string, [...flags, join(directory, 'main.mjs'), join(directory, userData), join(directory, 'cache'), answer, action], { env, encoding: 'utf8', timeout: 40_000 })
  expect(done.status, done.stderr).toBe(0)
  return JSON.parse(readFileSync(answer, 'utf8')) as Answer
}
const disk = () => (existsSync(join(directory, 'cache')) ? readdirSync(join(directory, 'cache')) : [])

beforeAll(async () => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-message-vault-'))
  await build({
    entryPoints: [resolve('tests/fixtures/message-vault/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm',
    logLevel: 'silent', external: ['electron'], banner: { js: "import { createRequire as r } from 'node:module'; const require = r(import.meta.url);" }
  })
}, 60_000)
afterAll(() => rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

it('keeps messages for the next start only where the OS protects the key, and never readable on disk', () => {
  const first = run('write')
  if (process.platform === 'win32') expect(first.protected).toBe(true)
  expect(first.wrote).toBe(first.protected)
  expect(disk()).toHaveLength(first.protected ? 2 : 0)
  for (const name of disk()) {
    const bytes = readFileSync(join(directory, 'cache', name))
    expect(bytes.includes('harbour') || bytes.includes('group.channel')).toBe(false)
  }
  expect(run('read').kept).toMatchObject(first.protected ? [{ id: 'group.channel', text: 'Lunch at the harbour' }] : [])
  // On Windows the vault is in the app's own folder: a copy of the messages alone does not open, and is destroyed.
  if (process.platform === 'win32') {
    expect(run('read', 'other-user-data').kept).toEqual([])
    expect(disk()).toEqual([])
  }
}, 120_000)
