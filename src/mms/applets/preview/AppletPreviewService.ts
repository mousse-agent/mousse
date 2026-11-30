import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

/** What a preview gave: the host's result, or why this computer cannot render one (a line the agent reads). */
export type AppletPreviewOutcome = { result: AppletPreviewHostResult } | { unavailable: string }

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

/** Environment the host keeps: what Chromium needs to start and sandbox its pages, never credentials or loader flags. */
const KEPT_ENV = ['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME', 'LANG', 'XDG_RUNTIME_DIR', 'CHROME_DEVEL_SANDBOX'] as const

/**
 * The preview host is the app's own binary in its preview mode (`APPLET_PREVIEW_HOST_SWITCH`), started the way this
 * daemon was: in development the app's entry script comes first. A daemon on plain Node has no Electron to start, so
 * it cannot preview. On Linux the host always runs Chromium's headless platform: it never needs a display.
 */
export function appletPreviewLaunch(
  host: { electronMain: boolean; execPath: string; argv: readonly string[]; defaultApp: boolean; platform: NodeJS.Platform; env: NodeJS.ProcessEnv } = {
    electronMain: isElectronMainProcess(),
    execPath: process.execPath,
    argv: process.argv,
    defaultApp: Boolean((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp),
    platform: process.platform,
    env: process.env
  }
): AppletPreviewLaunch | { unavailable: string } {
  if (!host.electronMain) return { unavailable: 'Preview is not available here: this Mousse service runs on plain Node, without the app to render with. Publish without it.' }
  const env: NodeJS.ProcessEnv = {}
  for (const key of KEPT_ENV) if (host.env[key] !== undefined) env[key] = host.env[key]
  return {
    command: host.execPath,
    args: [
      ...(host.defaultApp && host.argv[1] ? [host.argv[1]] : []),
      APPLET_PREVIEW_HOST_SWITCH,
      ...(host.platform === 'linux' ? ['--ozone-platform=headless', '--disable-gpu'] : [])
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
      const turn = await Promise.race([before.then(() => 'go' as const), delay(this.limits.queueMs).then(() => 'busy' as const)])
      if (turn === 'busy') return { unavailable: 'Preview is busy with other previews. Try again, or publish without it.' }
      if (signal?.aborted) return { unavailable: 'The preview was cancelled.' }
      return await this.run(launch, request, signal)
    } finally {
      release()
    }
  }

  /**
   * One render in a folder of its own: the request goes in as a file, the host keeps its user data there and writes its
   * result there. The folder is removed once the host has gone, whatever happened (Chromium may hold a file for a
   * moment after its process ends on Windows, so removal retries in the background).
   */
  private async run(launch: AppletPreviewLaunch, request: AppletPreviewRequest, signal?: AbortSignal): Promise<AppletPreviewOutcome> {
    let directory: string
    try {
      directory = mkdtempSync(join(tmpdir(), 'mousse-applet-preview-'))
      writeFileSync(join(directory, APPLET_PREVIEW_REQUEST_FILE), JSON.stringify(request), { mode: 0o600 })
    } catch (error) {
      return { unavailable: `Preview could not prepare its folder (${error instanceof Error ? error.message : String(error)}). Publish without it.` }
    }
    try {
      return await this.render(launch, directory, signal)
    } finally {
      void rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }).catch(() => {})
    }
  }

  private render(launch: AppletPreviewLaunch, directory: string, signal?: AbortSignal): Promise<AppletPreviewOutcome> {
    return new Promise((resolve) => {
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
        resolve({ unavailable: `Preview could not start a renderer on this computer (${error instanceof Error ? error.message : String(error)}). Publish without it.` })
        return
      }
      let settled = false
      const finish = (outcome: AppletPreviewOutcome) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (child.exitCode === null && child.signalCode === null && child.pid) killProcessTree(child.pid)
        resolve(outcome)
      }
      const onAbort = () => finish({ unavailable: 'The preview was cancelled.' })
      const timer = setTimeout(() => finish({ unavailable: `Preview did not finish in ${Math.round(this.limits.deadlineMs / 1000)} s and was stopped. Publish without it, or simplify the applet and try again.` }), this.limits.deadlineMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      child.on('error', (error) => finish({ unavailable: `Preview could not start a renderer on this computer (${error.message}). Publish without it.` }))
      child.on('exit', (code) => {
        const file = join(directory, APPLET_PREVIEW_RESULT_FILE)
        let value: AppletPreviewHostResult | { error: string }
        try {
          if (statSync(file).size > RESULT_LIMIT) {
            finish({ unavailable: 'The preview returned more than it may. Publish without it.' })
            return
          }
          value = JSON.parse(readFileSync(file, 'utf8')) as AppletPreviewHostResult | { error: string }
        } catch {
          finish({ unavailable: `Preview could not start a renderer on this computer (it exited with code ${code}). Publish without it.` })
          return
        }
        if ('error' in value) finish({ unavailable: `The preview failed: ${String(value.error).slice(0, 300)} Publish without it.` })
        else finish({ result: value })
      })
    })
  }
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.())

let shared: AppletPreviewService | undefined
/** The daemon's one preview service, made at the first preview. */
export function appletPreviewService(): AppletPreviewService {
  shared ??= new AppletPreviewService()
  return shared
}
