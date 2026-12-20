import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'

/** The other process: its own ProjectManager and ThreadDataStore over the same home, as another daemon session has. */
const CHILD = `
import { ProjectManager } from './src/mms/data/ProjectManager'
import { ThreadDataStore } from './src/mms/data/ThreadDataStore'
const [projectId, iterations, tag, scenario, ids] = process.argv.slice(2)
const projects = new ProjectManager()
const store = new ThreadDataStore(projects)
projects.setThreadStore(store)
if (scenario === 'modes') {
  // Sets each named thread to Ask, as another window's permission change does.
  for (const id of ids.split(',')) store.updateThreadMeta(id, { permissionMode: 'ask' })
  process.stdout.write('{}')
  process.exit(0)
}
const made: string[] = []
const renamed: Record<string, string> = {}
// The lifecycle store's own per-task gates refuse a second process for a moment ("gate is busy"); retried here, as
// this test is about the thread list.
const retry = <T>(run: () => T): T => {
  for (let attempt = 0; ; attempt += 1) {
    try { return run() } catch (error) {
      if (attempt > 400 || ((error as { code?: string })?.code !== 'busy' && !/busy/i.test(String((error as Error)?.message)))) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
}
for (let i = 0; i < Number(iterations); i += 1) {
  if (i % 2 === 0 || made.length === 0) made.push(retry(() => store.createThread(tag + '-' + i, projectId)).id)
  else {
    const id = made[Math.floor(Math.random() * made.length)]
    const name = tag + '-renamed-' + i
    retry(() => store.updateThreadMeta(id, { name }))
    renamed[id] = name
  }
  if (i % 7 === 0) retry(() => store.listAllThreads())
}
process.stdout.write(JSON.stringify({ made, renamed }))
`

describe('two processes changing one project at once', () => {
  let root: string
  let childScript: string
  const previousHome = process.env.MOUSSE_HOME

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mousse-two-processes-'))
    process.env.MOUSSE_HOME = join(root, 'home')
    childScript = join(root, 'child.mjs')
    const bundle = await build({
      stdin: { contents: CHILD, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' },
      bundle: true, platform: 'node', format: 'esm', write: false, target: 'node22',
      banner: { js: "import { createRequire as __mousseRequire } from 'node:module'; const require = __mousseRequire(import.meta.url);" }
    })
    writeFileSync(childScript, bundle.outputFiles[0].contents)
  }, 120_000)

  afterAll(() => {
    if (previousHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = previousHome
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* left for the OS */ }
  })

  const runChild = (args: string[]): { exited: Promise<number | null>; out: () => string; err: () => string } => {
    const child = spawn(process.execPath, [childScript, ...args], {
      env: { ...process.env, MOUSSE_HOME: join(root, 'home'), MOUSSE_THREAD_DB_WORKER: 'inline', ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    return { exited: new Promise((resolve) => child.on('exit', resolve)), out: () => out, err: () => err }
  }

  // Review repro: a conditional mode change compared against this process's cached revision and wrote over the other's.
  it("refuses a conditional change made from a stale cache once another process changed the thread's mode", async () => {
    const projects = new ProjectManager()
    const a = new ThreadDataStore(projects)
    projects.setThreadStore(a)
    const project = projects.openProject(join(root, 'conditional'))
    const thread = a.createThread('Conditional', project.id)
    a.listAllThreads()
    const shown = thread.settingsRevision ?? 0
    const other = runChild([project.id, '0', 'B', 'modes', thread.id])
    expect(await other.exited, other.err()).toBe(0)
    let refusal: { code?: string; details?: { revision?: number; permissionMode?: string } } | undefined
    try {
      a.updateThreadMeta(thread.id, { permissionMode: 'full' }, { ifRevision: shown })
    } catch (error) {
      refusal = error as typeof refusal
    }
    expect(refusal).toMatchObject({ code: 'thread_settings_changed', details: { revision: shown + 1, permissionMode: 'ask' } })
    const now = new ThreadDataStore(new ProjectManager()).getThread(thread.id)!
    expect(now.permissionMode).toBe('ask')
    expect(now.settingsRevision).toBe(shown + 1)
  }, 120_000)
})
