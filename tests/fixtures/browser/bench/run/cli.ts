import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { arch, release, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { BENCH_TASKS } from '../tasks'
import { startBenchServer } from '../server'
import type { BenchBackend, TaskRecord } from '../score'
import { writeRun, type BenchRun } from '../report'
import { defaultClaudeProjects, runModelTask, type ModelRunOptions } from './model'
import { runOwnChromeScripted } from './ownChrome'

const HELP = `Browser engine bench: runs fixture pages through Mousse's browser tools and scores each from the page's own state.

Usage: node scripts/browser-bench.mjs [options]
  --driver scripted|model|all   scripted steps (default) or a real model in a running Mousse
  --backend own-chrome|sidebar|both   (default both)
  --tasks id1,id2               only these tasks (default every task)
  --out DIR                     results folder (default <tmp>/mousse-bench/results/<time>)
Model runs (--driver model|all) drive a running Mousse:
  --cli "CMD ARGS"              its CLI (default "node out/cli/index.js"); own-chrome runs start threads with it
  --home DIR                    its home (passed to the CLI as --home)
  --cdp-port N                  DevTools port of its window (default 9364); sidebar runs start threads there
  --provider ID --model ID      (default claude-subscription, claude-sonnet-5-5)
  --permission MODE             thread permission mode (default auto)
  --timeout-min N               per task (default 10)
  --claude-projects DIR         Claude Code session logs (default ~/.claude/projects)
`

interface Options {
  driver: 'scripted' | 'model' | 'all'
  backends: BenchBackend[]
  tasks?: string[]
  out: string
  model: Omit<ModelRunOptions, 'scratch'>
}

function parse(argv: string[], repoRoot: string): Options {
  const value = (name: string) => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : undefined }
  if (argv.includes('--help') || argv.includes('-h')) { process.stdout.write(HELP); process.exit(0) }
  const driver = (value('--driver') ?? 'scripted') as Options['driver']
  if (!['scripted', 'model', 'all'].includes(driver)) throw new Error(`unknown --driver ${driver}`)
  const backend = value('--backend') ?? 'both'
  if (!['own-chrome', 'sidebar', 'both'].includes(backend)) throw new Error(`unknown --backend ${backend}`)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const cli = (value('--cli') ?? `${JSON.stringify(process.execPath)} ${JSON.stringify(join(repoRoot, 'out', 'cli', 'index.js'))}`).match(/"[^"]*"|\S+/g)!.map((part) => part.replace(/^"|"$/g, ''))
  const home = value('--home')
  return {
    driver,
    backends: backend === 'both' ? ['own-chrome', 'sidebar'] : [backend as BenchBackend],
    ...(value('--tasks') ? { tasks: value('--tasks')!.split(',').map((id) => id.trim()).filter(Boolean) } : {}),
    out: resolve(value('--out') ?? join(tmpdir(), 'mousse-bench', 'results', stamp)),
    model: {
      cli: home ? [...cli, '--home', resolve(home)] : cli,
      cdpPort: Number(value('--cdp-port') ?? 9364),
      provider: value('--provider') ?? 'claude-subscription',
      model: value('--model') ?? 'claude-sonnet-5-5',
      permission: value('--permission') ?? 'auto',
      claudeProjects: value('--claude-projects') ?? defaultClaudeProjects(),
      timeoutMs: Number(value('--timeout-min') ?? 10) * 60_000
    }
  }
}

/** The sidebar runs in Electron: the attached backend needs a real webview. Its result comes back as a file. */
async function runSidebarScripted(repoRoot: string, scratch: string, pagesDir: string, tasks: string[] | undefined): Promise<{ records: TaskRecord[]; browser: string }> {
  // Inside the checkout (ignored), so the bundle's packages resolve from its node_modules.
  const buildDir = join(repoRoot, '.mousse-dev', 'bench-build')
  mkdirSync(buildDir, { recursive: true })
  const main = join(buildDir, 'sidebar-main.mjs')
  await build({
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'warning',
    packages: 'external',
    banner: { js: "import { fileURLToPath as __benchFileURLToPath } from 'node:url'; import { dirname as __benchDirname } from 'node:path'; const __filename = __benchFileURLToPath(import.meta.url); const __dirname = __benchDirname(__filename);" },
    entryPoints: [join(repoRoot, 'tests', 'fixtures', 'browser', 'bench', 'run', 'sidebarMain.ts')],
    outfile: main,
    external: ['electron']
  })
  const out = join(scratch, 'sidebar-scripted.json')
  const env: NodeJS.ProcessEnv = { ...process.env, BENCH_OUT: out, BENCH_PAGES: pagesDir, BENCH_SCRATCH: scratch, BENCH_TASKS: tasks?.join(',') ?? '' }
  delete env.ELECTRON_RUN_AS_NODE
  const code = await new Promise<number>((done, fail) => {
    const child = spawn(electron as unknown as string, [main], { cwd: repoRoot, env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true })
    // A fixture that never loads (a missing package) never exits by itself.
    const timer = setTimeout(() => child.kill(), 40 * 60_000)
    child.once('error', fail)
    child.once('exit', (exit) => { clearTimeout(timer); done(exit ?? 1) })
  })
  if (!existsSync(out)) throw new Error(`sidebar bench wrote no result (exit ${code})`)
  const result = JSON.parse(readFileSync(out, 'utf8')) as { records?: TaskRecord[]; browser?: string; error?: string }
  if (!result.records) throw new Error(`sidebar bench failed: ${result.error}`)
  return { records: result.records, browser: result.browser ?? 'Electron' }
}

export async function runCli(argv: string[], repoRoot: string): Promise<void> {
  const options = parse(argv, repoRoot)
  const pagesDir = join(repoRoot, 'tests', 'fixtures', 'browser', 'bench', 'pages')
  const tasks = options.tasks ? BENCH_TASKS.filter((task) => options.tasks!.includes(task.id)) : BENCH_TASKS
  if (!tasks.length) throw new Error(`no such task: ${options.tasks?.join(', ')}; tasks are ${BENCH_TASKS.map((task) => task.id).join(', ')}`)
  const scratch = join(options.out, 'scratch')
  mkdirSync(scratch, { recursive: true })
  const git = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' })
  const run: BenchRun = {
    kind: 'mousse-browser-bench',
    version: 1,
    meta: {
      commit: git.stdout.trim() || 'unknown',
      mousseVersion: (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version,
      platform: `${process.platform} ${arch()} ${release()}`,
      browsers: {},
      models: [],
      startedAt: new Date().toISOString()
    },
    records: []
  }
  const save = () => writeRun(options.out, run)
  if (options.driver !== 'model') {
    for (const backend of options.backends) {
      const result = backend === 'own-chrome'
        ? await runOwnChromeScripted(tasks, pagesDir)
        : await runSidebarScripted(repoRoot, scratch, pagesDir, options.tasks)
      run.meta.browsers[backend] = result.browser
      run.records.push(...result.records)
      save()
    }
  }
  if (options.driver !== 'scripted') {
    run.meta.models.push(`${options.model.provider}/${options.model.model}`)
    const server = await startBenchServer({ pagesDir })
    try {
      for (const backend of options.backends) {
        for (const task of tasks) {
          const record = await runModelTask(task, backend, server, { ...options.model, scratch })
          run.records.push(record)
          // The app's browser, as its session replies name it.
          const version = record.calls.map((call) => /"browserVersion":"([^"]+)"/.exec(call.text)?.[1]).find(Boolean)
          if (version && !run.meta.browsers[`${backend} (app)`]) run.meta.browsers[`${backend} (app)`] = version
          process.stdout.write(`${backend} model ${task.id}: ${record.truthCheck.ok ? 'met' : 'not met'}, claimed ${record.claim.done ? 'done' : 'not done'}${record.falseDone ? ' FALSE DONE' : ''}${record.error ? ` (${record.error.slice(0, 160)})` : ''}\n`)
          save()
        }
      }
    } finally {
      await server.close()
    }
  }
  const paths = save()
  process.stdout.write(`Wrote ${paths.md}\nWrote ${paths.json}\n`)
}
