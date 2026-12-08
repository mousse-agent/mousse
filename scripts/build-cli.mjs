import { context } from 'esbuild'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { buildPackagedNativeReader } from './build-net-native-reader.mjs'
import { buildBrowserWorker, getBrowserWorkerBuildOptions } from './build-browser-worker.mjs'
import { buildPiRuntime } from './build-pi-runtime.mjs'
import { cachedBuild } from './cached-build.mjs'
import { asciiSourceEsbuildPlugin } from './ascii-source.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const entry = resolve(root, 'src/cli/index.ts')
const outfile = resolve(root, 'out/cli/index.js')

/** Shared esbuild options for one-file bundles built like the CLI (external packages, the same banner). */
export function getCliBuildOptions(projectRoot = root) {
  const out = resolve(projectRoot, 'out/cli/index.js')
  return {
    entryPoints: [resolve(projectRoot, 'src/cli/index.ts')],
    outfile: out,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: true,
    banner: {
      js: '#!/usr/bin/env node\nimport { fileURLToPath as __mousse_fileURLToPath } from "url";\nimport { dirname as __mousse_dirname } from "path";\nconst __filename = __mousse_fileURLToPath(import.meta.url);\nconst __dirname = __mousse_dirname(__filename);',
    },
    // Runtime deps stay external (resolved from node_modules).
    packages: 'external',
    // The daemon and every command load this file: keep its text at one byte per character in V8.
    plugins: [asciiSourceEsbuildPlugin()]
  }
}

/**
 * The mousse-cli and MMS daemon bundle (`out/cli/index.js`), split into chunks beside it. A command loads only its own
 * code and the packages that code imports: in one file, every package the daemon uses was imported before any
 * command ran, and `mousse-cli --version` took about as long to start as the daemon. The chunks sit in the same
 * folder as `index.js`, so `__dirname` and `import.meta.url` name the folder they always did.
 */
export function getCliBundleOptions(projectRoot = root, outdir = resolve(projectRoot, 'out/cli')) {
  const options = getCliBuildOptions(projectRoot)
  delete options.outfile
  return {
    ...options,
    outdir,
    splitting: true,
    entryNames: '[name]',
    chunkNames: 'chunk-[hash]',
    plugins: [...options.plugins, removeStaleChunksPlugin()]
  }
}

/**
 * Chunk names change with their contents: after each build, removes the chunks (and maps) that neither this build nor,
 * in watch mode, the one before it wrote. A development daemon keeps running the previous build until its active turn
 * ends, and it may still load a chunk of that build.
 */
function removeStaleChunksPlugin() {
  return {
    name: 'remove-stale-chunks',
    setup(build) {
      build.initialOptions.metafile = true
      const outdir = build.initialOptions.outdir
      let previous = new Set()
      build.onEnd((result) => {
        if (result.errors.length || !result.metafile || !outdir || !existsSync(outdir)) return
        const workingDir = build.initialOptions.absWorkingDir ?? process.cwd()
        const written = new Set(Object.keys(result.metafile.outputs).map((path) => resolve(workingDir, path)))
        for (const name of readdirSync(outdir)) {
          if (!/^chunk-[A-Z0-9]+\.js(\.map)?$/.test(name)) continue
          const path = resolve(outdir, name)
          if (!written.has(path) && !previous.has(path)) rmSync(path, { force: true })
        }
        previous = written
      })
    }
  }
}

/**
 * The Cursor host entry beside the CLI bundle (`out/cli/cursorHost.js`): the daemon starts it as a
 * child process, and it loads `@cursor/sdk` from node_modules.
 */
export function getCursorHostBuildOptions(projectRoot = root) {
  return {
    entryPoints: [resolve(projectRoot, 'src/mms/harness/hosts/cursorHost.ts')],
    outfile: resolve(projectRoot, 'out/cli/cursorHost.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: true,
    packages: 'external'
  }
}

/**
 * Pi's single-request worker beside the CLI bundle (`out/cli/piWorker.js`): the daemon starts it as a child process
 * for each Bedrock single request, and it loads pi-ai's Bedrock stream from node_modules.
 */
export function getPiWorkerBuildOptions(projectRoot = root) {
  return {
    entryPoints: [resolve(projectRoot, 'src/mms/harness/pi/worker.ts')],
    outfile: resolve(projectRoot, 'out/cli/piWorker.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: true,
    packages: 'external'
  }
}

/**
 * The thread database worker (`docs/thread-storage.md`), one self-contained file beside each bundle that starts it:
 * `out/cli/threadDbWorker.js` for the daemon run from the CLI bundle, `out/main/threadDbWorker.js` for the one run from
 * the app's. It imports Node built-ins only, so it loads the same from a packaged app's unpacked files.
 */
export function getThreadDbWorkerBuildOptions(projectRoot = root, outDir = 'out/cli') {
  return {
    entryPoints: [resolve(projectRoot, 'src/mms/data/threadDb/threadDbWorkerMain.ts')],
    outfile: resolve(projectRoot, outDir, 'threadDbWorker.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: false
  }
}

/**
 * The usage history worker (`src/mms/usageHistory/usageHistoryReader.ts`), beside each bundle that starts it like the
 * thread database worker. It reads the agents' logs off the daemon's main thread; Node built-ins only.
 */
export function getUsageHistoryWorkerBuildOptions(projectRoot = root, outDir = 'out/cli') {
  return {
    entryPoints: [resolve(projectRoot, 'src/mms/usageHistory/usageHistoryWorkerMain.ts')],
    outfile: resolve(projectRoot, outDir, 'usageHistoryWorker.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: false
  }
}

/** A self-contained worker beside both daemon bundles, including the multicast DNS library. */
export function getLanFrontWorkerBuildOptions(projectRoot = root, outDir = 'out/cli') {
  return {
    entryPoints: [resolve(projectRoot, 'src/mms/netEngine/helper/frontWorkerMain.ts')],
    outfile: resolve(projectRoot, outDir, 'lanFrontWorker.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20'
  }
}

/** The ChatGPT token helper on its own (`out/cli/chatgpt-token.js`): Node built-ins only. */
export function getChatgptTokenBuildOptions(projectRoot = root) {
  return {
    entryPoints: [resolve(projectRoot, 'src/cli/fastpath/chatgptTokenMain.ts')],
    outfile: resolve(projectRoot, 'out/cli/chatgpt-token.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: false
  }
}

/**
 * The editor proxy on its own (`out/cli/ssh-proxy.js`): Node built-ins only. The launchers run it with
 * `ELECTRON_RUN_AS_NODE=1` for `mousse-cli net ssh-proxy`, which an editor starts on every reconnect.
 */
export function getSshProxyBuildOptions(projectRoot = root) {
  return {
    entryPoints: [resolve(projectRoot, 'src/cli/fastpath/sshProxyMain.ts')],
    outfile: resolve(projectRoot, 'out/cli/ssh-proxy.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: false
  }
}

/**
 * A bot dispatch's active-time supervisor on its own (`out/cli/bot-supervisor.js`): Node built-ins only.
 * The daemon starts it detached with `ELECTRON_RUN_AS_NODE=1` for each bot process (Bot Phase 1 §5.9).
 */
export function getBotSupervisorBuildOptions(projectRoot = root) {
  return {
    entryPoints: [resolve(projectRoot, 'src/cli/fastpath/botSupervisorMain.ts')],
    outfile: resolve(projectRoot, 'out/cli/bot-supervisor.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: false
  }
}

/**
 * One-shot CLI build, or watch mode for development.
 * @param {{ watch?: boolean, onRebuild?: (error: Error | null) => void, log?: boolean, reuse?: boolean }} [opts]
 */
export async function buildCli(opts = {}) {
  const { watch = false, onRebuild, log = true, reuse = false } = opts
  buildPackagedNativeReader()
  // Pi's agent runs from out/pi-runtime (a copy of the pinned bundle plus Mousse's extension).
  await buildPiRuntime(root)
  mkdirSync(dirname(outfile), { recursive: true })
  const options = getCliBundleOptions(root)

  if (!watch) {
    const worker = await buildBrowserWorker(root, { reuse })
    const cli = await cachedBuild(options, { projectRoot: root, name: 'cli', reuse })
    await cachedBuild(getCursorHostBuildOptions(root), { projectRoot: root, name: 'cursor-host', reuse })
    await cachedBuild(getPiWorkerBuildOptions(root), { projectRoot: root, name: 'pi-worker', reuse })
    await cachedBuild(getChatgptTokenBuildOptions(root), { projectRoot: root, name: 'chatgpt-token', reuse })
    await cachedBuild(getSshProxyBuildOptions(root), { projectRoot: root, name: 'ssh-proxy', reuse })
    await cachedBuild(getBotSupervisorBuildOptions(root), { projectRoot: root, name: 'bot-supervisor', reuse })
    await cachedBuild(getThreadDbWorkerBuildOptions(root, 'out/cli'), { projectRoot: root, name: 'thread-db-worker-cli', reuse })
    await cachedBuild(getThreadDbWorkerBuildOptions(root, 'out/main'), { projectRoot: root, name: 'thread-db-worker-main', reuse })
    await cachedBuild(getUsageHistoryWorkerBuildOptions(root, 'out/cli'), { projectRoot: root, name: 'usage-history-worker-cli', reuse })
    await cachedBuild(getUsageHistoryWorkerBuildOptions(root, 'out/main'), { projectRoot: root, name: 'usage-history-worker-main', reuse })
    await cachedBuild(getLanFrontWorkerBuildOptions(root, 'out/cli'), { projectRoot: root, name: 'lan-front-worker-cli', reuse })
    await cachedBuild(getLanFrontWorkerBuildOptions(root, 'out/main'), { projectRoot: root, name: 'lan-front-worker-main', reuse })
    if (log) console.log(`${cli.reused ? 'Reused' : 'Built'} ${outfile}`)
    return { cliReused: cli.reused, workerReused: worker.reused }
  }

  const frontOptions = getLanFrontWorkerBuildOptions(root)
  const desktopFront = getLanFrontWorkerBuildOptions(root, 'out/main').outfile
  let frontBuilt = false
  let buildingFrontForCli = false
  const frontContext = await context({
    ...frontOptions,
    plugins: [{
      name: 'lan-front-worker-rebuild',
      setup(api) {
        api.onEnd((result) => {
          if (result.errors.length) return
          mkdirSync(dirname(desktopFront), { recursive: true })
          copyFileSync(frontOptions.outfile, desktopFront)
          // If the CLI also rebuilt, its callback fires once both bundles are ready.
          if (frontBuilt && !buildingFrontForCli) onRebuild?.(null)
          frontBuilt = true
        })
      }
    }]
  })

  const ctx = await context({
    ...options,
    plugins: [
      ...options.plugins,
      {
        name: 'cli-rebuild-notify',
        setup(api) {
          api.onEnd(async (result) => {
            let err =
              result.errors.length > 0
                ? new Error(result.errors.map((e) => e.text).join('\n'))
                : null
            if (!err) {
              buildingFrontForCli = true
              try {
                await frontContext.rebuild()
              } catch (error) {
                err = error
              } finally {
                buildingFrontForCli = false
              }
            }
            if (!err && log) console.log(`[cli] rebuilt ${outfile}`)
            if (err && log) console.error('[cli] rebuild failed:', err.message)
            onRebuild?.(err)
          })
        }
      }
    ]
  })
  // The host rarely changes; it is built once when watching starts.
  await cachedBuild(getCursorHostBuildOptions(root), { projectRoot: root, name: 'cursor-host' })
  await cachedBuild(getPiWorkerBuildOptions(root), { projectRoot: root, name: 'pi-worker' })
  await cachedBuild(getChatgptTokenBuildOptions(root), { projectRoot: root, name: 'chatgpt-token' })
  await cachedBuild(getSshProxyBuildOptions(root), { projectRoot: root, name: 'ssh-proxy' })
  await cachedBuild(getBotSupervisorBuildOptions(root), { projectRoot: root, name: 'bot-supervisor' })
  await cachedBuild(getThreadDbWorkerBuildOptions(root, 'out/cli'), { projectRoot: root, name: 'thread-db-worker-cli' })
  await cachedBuild(getThreadDbWorkerBuildOptions(root, 'out/main'), { projectRoot: root, name: 'thread-db-worker-main' })
  await cachedBuild(getUsageHistoryWorkerBuildOptions(root, 'out/cli'), { projectRoot: root, name: 'usage-history-worker-cli' })
  await cachedBuild(getUsageHistoryWorkerBuildOptions(root, 'out/main'), { projectRoot: root, name: 'usage-history-worker-main' })
  const browserOptions = getBrowserWorkerBuildOptions(root)
  let browserContext
  try {
    await frontContext.watch()
    await ctx.watch()
    browserContext = await context({
      ...browserOptions,
      plugins: [...browserOptions.plugins, {
        name: 'browser-worker-rebuild-notify',
        setup(api) {
          api.onEnd((result) => {
            const error = result.errors.length ? new Error(result.errors.map((item) => item.text).join('\n')) : null
            if (error && log) console.error('[browser-worker] rebuild failed:', error.message)
            onRebuild?.(error)
          })
        }
      }]
    })
    await browserContext.watch()
  } catch (error) {
    await browserContext?.dispose()
    await Promise.all([ctx.dispose(), frontContext.dispose()])
    throw error
  }
  if (log) console.log(`[cli] watching → ${outfile}`)
  return { dispose: async () => {
    // A CLI build in flight may still be waiting for the front build.
    await ctx.dispose()
    await Promise.all([frontContext.dispose(), browserContext.dispose()])
  } }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const watch = process.argv.includes('--watch')
  await buildCli({ watch })
  if (!watch) {
    // one-shot
  }
}
