import { readdirSync, readFileSync, readlinkSync } from 'node:fs'

/**
 * What a service leaves running when it dies hard on Linux: agents that do not notice, the shells of killed agents,
 * background commands. The next service ends them before any thread goes on, so no two agents work in one worktree.
 *
 * They are known by the id systemd gives each run of a unit, which everything started from that run inherits. What a
 * person starts from Mousse (a terminal, an editor) never gets it (`programEnvironment`), nor does what another service
 * starts. systemd itself does not end them: Electron moves the service and all it starts out of the unit, and an
 * AppImage's unit ends only the service (`KILL_MODE`). A service no unit started has no id, and nothing it left is ended.
 */

/** What systemd tells the process it starts: the id of this run, and that process's own pid. */
export const SYSTEMD_RUN = ['INVOCATION_ID', 'SYSTEMD_EXEC_PID'] as const

/**
 * The id of this run of the unit that started this process. A process further down (a service an agent of another
 * service started) has none, and forgets the one it inherited: what it starts is its own.
 */
export function systemdRunId(env: NodeJS.ProcessEnv = process.env, pid = process.pid): string | undefined {
  if (!env.SYSTEMD_EXEC_PID) return undefined
  if (env.SYSTEMD_EXEC_PID !== String(pid)) for (const name of SYSTEMD_RUN) delete env[name]
  return /^[0-9a-f]{32}$/u.test(env.INVOCATION_ID ?? '') ? env.INVOCATION_ID : undefined
}

function leftBehind(runId: string): number[] {
  return readdirSync('/proc').filter((name) => /^\d+$/u.test(name) && Number(name) !== process.pid && belongs(`/proc/${name}`, runId)).map(Number)
}

function belongs(proc: string, runId: string): boolean {
  try {
    if (!readFileSync(`${proc}/environ`, 'latin1').split('\0').includes(`INVOCATION_ID=${runId}`)) return false
    // Not a program that serves a mount, as the AppImage's does: killed, it leaves a dead one. It ends once nothing uses it.
    return !readdirSync(`${proc}/fd`).some((fd) => opened(`${proc}/fd/${fd}`) === '/dev/fuse')
  } catch {
    // It ended meanwhile, or is another user's.
    return false
  }
}

function opened(fd: string): string | undefined {
  try { return readlinkSync(fd) } catch { return undefined }
}

/** Ends what the run `runId` left: asked first, killed after `graceMs`. Returns how many processes there were. */
export async function endLeftBehind(runId: string, graceMs = 2_000): Promise<number> {
  const asked = new Set<number>()
  const killAt = Date.now() + graceMs
  for (;;) {
    const left = leftBehind(runId)
    const kill = Date.now() >= killAt
    if (!left.length || Date.now() >= killAt + 1_000) return asked.size
    for (const pid of left) {
      if (asked.has(pid) && !kill) continue
      asked.add(pid)
      try { process.kill(pid, kill ? 'SIGKILL' : 'SIGTERM') } catch { /* it ended */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
