import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isElectronMainProcess } from '../../../cli/cliLaunch'
import { killProcessTree } from '../../execution/processTree'
import {
  APPLET_PREVIEW_DIR_ARGUMENT,
  APPLET_PREVIEW_HOST_SWITCH,
  APPLET_PREVIEW_REQUEST_FILE,
  APPLET_PREVIEW_RESULT_FILE,
  type AppletPreviewHostResult,
  type AppletPreviewRequest
} from '../../../shared/appletPreview'

/**
 * What a preview gave: the host's result, or why there is none (a line the agent reads). `applet`: the applet's own
 * fault, not this computer's.
 */
export type AppletPreviewOutcome = { result: AppletPreviewHostResult } | { unavailable: string; applet?: true }

/** How to start the preview host: the program, its arguments and its environment. */
export interface AppletPreviewLaunch {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
}

/** A preview waits this long for the one before it, then says it is busy. */
const QUEUE_MS = 15_000
/** The whole render, host start included; the host ends itself a little later than the daemon would kill it. */
const DEADLINE_MS = 25_000
/** Bytes of result read back, a screenshot included. */
const RESULT_LIMIT = 24 * 1024 * 1024

/**
 * The Chromium switches the host starts with. On Linux it always runs the headless platform, so it needs no display,
 * and it is given a screen as tall as its window: that screen can otherwise be 1×1 px, and as no window is larger than
 * its screen, the page would have no size to draw in and no picture could be taken.
 */
export const appletPreviewSwitches = (platform: NodeJS.Platform): string[] =>
  platform === 'linux' ? ['--ozone-platform=headless', '--disable-gpu', '--ozone-override-screen-size=1920,4400'] : []

/** Environment the host keeps: what Chromium needs to start and sandbox its pages, never credentials or loader flags. */
const KEPT_ENV = ['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME', 'LANG', 'XDG_RUNTIME_DIR', 'CHROME_DEVEL_SANDBOX'] as const

/**
 * The preview host is the app's own binary in its preview mode (`APPLET_PREVIEW_HOST_SWITCH`), started the way this
 * daemon was: in development the app's entry script comes first. A daemon on plain Node has no Electron to start, so
 * it cannot preview.
 */
export function appletPreviewLaunch(
  host: { electronMain: boolean; execPath: string; argv: readonly string[]; defaultApp: boolean; platform: NodeJS.Platform; env: NodeJS.ProcessEnv; exists?: (path: string) => boolean } = {
    electronMain: isElectronMainProcess(),
    execPath: process.execPath,
    argv: process.argv,
    defaultApp: Boolean((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp),
    platform: process.platform,
    env: process.env
  }
): AppletPreviewLaunch | { unavailable: string } {
  if (!host.electronMain) return { unavailable: 'Preview is not available here: this Mousse service runs on plain Node, without the app to render with.' }
  // In development the daemon runs the CLI's script (`electron out/cli/index.js service run`); the preview mode is in
  // the app's, beside it.
  let entry = host.defaultApp ? host.argv[1] : undefined
  if (entry && basename(entry) === 'index.js' && basename(dirname(entry)) === 'cli') {
    entry = join(dirname(dirname(entry)), 'main', 'index.js')
    if (!(host.exists ?? existsSync)(entry)) return { unavailable: 'Preview is not available here: the app is not built beside this service.' }
  }
  const env: NodeJS.ProcessEnv = {}
  for (const key of KEPT_ENV) if (host.env[key] !== undefined) env[key] = host.env[key]
  return {
    command: host.execPath,
    args: [
      ...(entry ? [entry] : []),
      APPLET_PREVIEW_HOST_SWITCH,
      ...appletPreviewSwitches(host.platform)
    ],
    env
  }
}

/**
 * Renders applet previews for every turn of this daemon, one at a time, each in a fresh preview host process that
 * exits when it is done. Nothing starts until the first preview and nothing stays running after one: the host is a
 * cold start each time (about 1.5 s), so it holds no memory between previews and no page carries over.
 */
export class AppletPreviewService {
  private tail: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly launch: () => AppletPreviewLaunch | { unavailable: string } = () => appletPreviewLaunch(),
    private readonly limits: { queueMs: number; deadlineMs: number } = { queueMs: QUEUE_MS, deadlineMs: DEADLINE_MS }
  ) {}

  async preview(request: AppletPreviewRequest, signal?: AbortSignal): Promise<AppletPreviewOutcome> {
    const launch = this.launch()
    if ('unavailable' in launch) return launch
    const before = this.tail
    let release!: () => void
    const done = new Promise<void>((resolve) => (release = resolve))
    this.tail = before.then(() => done)
    try {
      const cancelled = new Promise<'cancelled'>((resolve) => signal?.addEventListener('abort', () => resolve('cancelled'), { once: true }))
      const turn = signal?.aborted ? 'cancelled' : await Promise.race([before.then(() => 'go' as const), delay(this.limits.queueMs).then(() => 'busy' as const), cancelled])
      if (turn === 'busy') return { unavailable: 'Preview is busy with other previews. Try again later.' }
      if (turn === 'cancelled' || signal?.aborted) return { unavailable: 'The preview was cancelled.' }
      return await this.run(launch, request, signal)
    } finally {
      release()
    }
  }

  /**
   * One render in a folder of its own: the request goes in as a file, the host keeps its user data there and writes its
   * result there. The answer waits until the host has gone (a stopped one included, up to 5 s), so the next preview
   * never runs beside it. The folder is removed then, whatever happened; Chromium may hold a file for a moment after
   * its process ends on Windows, so removal retries in the background. Folders a daemon that stopped mid-preview left
   * behind are removed by the next preview.
   */
  private async run(launch: AppletPreviewLaunch, request: AppletPreviewRequest, signal?: AbortSignal): Promise<AppletPreviewOutcome> {
    sweepAbandonedFolders()
    let directory: string | undefined
    try {
      directory = mkdtempSync(join(tmpdir(), RUN_FOLDER_PREFIX))
      writeFileSync(join(directory, APPLET_PREVIEW_REQUEST_FILE), JSON.stringify(request), { mode: 0o600 })
      const { outcome, gone } = this.render(launch, directory, signal)
      const answer = await outcome
      await Promise.race([gone, delay(5000)])
      return answer
    } catch (error) {
      return { unavailable: `Preview could not prepare its folder (${error instanceof Error ? error.message : String(error)}).` }
    } finally {
      if (directory) void rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }).catch(() => {})
    }
  }

  private render(launch: AppletPreviewLaunch, directory: string, signal?: AbortSignal): { outcome: Promise<AppletPreviewOutcome>; gone: Promise<void> } {
    let child: ChildProcess
    try {
      child = spawn(launch.command, [...launch.args, `${APPLET_PREVIEW_DIR_ARGUMENT}${directory}`], {
        env: launch.env,
        stdio: 'ignore',
        windowsHide: true,
        // A process group of its own, so its renderers end with it.
        detached: process.platform !== 'win32'
      })
    } catch (error) {
      return { outcome: Promise.resolve({ unavailable: `Preview could not start a renderer on this computer (${error instanceof Error ? error.message : String(error)}).` }), gone: Promise.resolve() }
    }
    const gone = new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
      child.once('error', () => resolve())
    })
    const outcome = new Promise<AppletPreviewOutcome>((resolve) => {
      let settled = false
      const finish = (answer: AppletPreviewOutcome) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (child.exitCode === null && child.signalCode === null && child.pid) killProcessTree(child.pid)
        resolve(answer)
      }
      const onAbort = () => finish({ unavailable: 'The preview was cancelled.' })
      const timer = setTimeout(() => finish({ unavailable: `Preview did not finish in ${Math.round(this.limits.deadlineMs / 1000)} s and was stopped.` }), this.limits.deadlineMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      child.on('error', (error) => finish({ unavailable: `Preview could not start a renderer on this computer (${error.message}).` }))
      child.on('exit', (code) => {
        const file = join(directory, APPLET_PREVIEW_RESULT_FILE)
        let value: AppletPreviewHostResult | { error: string; applet?: true }
        try {
          if (statSync(file).size > RESULT_LIMIT) {
            finish({ unavailable: 'The preview returned more than it may.' })
            return
          }
          value = JSON.parse(readFileSync(file, 'utf8')) as AppletPreviewHostResult | { error: string; applet?: true }
        } catch {
          finish({ unavailable: `Preview could not start a renderer on this computer (it exited with code ${code}).` })
          return
        }
        // A fault of the applet's (too much memory) is said as it is; any other failure is this computer's.
        if ('error' in value) finish(value.applet ? { unavailable: String(value.error).slice(0, 300), applet: true } : { unavailable: `The preview failed: ${String(value.error).slice(0, 300)}` })
        else finish({ result: value })
      })
    })
    return { outcome, gone }
  }
}

/** Every preview's folder starts with this, so one a stopped daemon left behind can be told apart and removed. */
const RUN_FOLDER_PREFIX = 'mousse-applet-preview-run-'
/** Older than this, a preview folder belongs to no running preview (each ends within 30 s). */
const ABANDONED_MS = 10 * 60_000

function sweepAbandonedFolders(): void {
  try {
    const now = Date.now()
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith(RUN_FOLDER_PREFIX)) continue
      const folder = join(tmpdir(), name)
      try {
        if (now - statSync(folder).mtimeMs > ABANDONED_MS) void rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 }).catch(() => {})
      } catch {
        /* Gone already. */
      }
    }
  } catch {
    /* The temporary directory cannot be listed: nothing to sweep. */
  }
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.())

let shared: AppletPreviewService | undefined
/** The daemon's one preview service, made at the first preview. */
export function appletPreviewService(): AppletPreviewService {
  shared ??= new AppletPreviewService()
  return shared
}
