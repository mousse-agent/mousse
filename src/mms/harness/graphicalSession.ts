import { execFile } from 'node:child_process'

/**
 * The desktop session's display variables, as they are now (Linux). Mousse's service can start before
 * the desktop has told the systemd user manager about its display (a service started at boot), and it
 * outlives logouts and logins, so the variables it inherited may be missing or name a display and an
 * X authority file that no longer exist. The user manager's environment
 * (`systemctl --user show-environment`) holds the current session's; agents and MCP servers start
 * with those, so a GUI tool they run (cua-driver) reaches the desktop.
 */

/** One display, read together: a manager that names a display decides all three. */
export const DISPLAY_VARIABLES = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY'] as const
/** Which desktop the session runs; taken from the manager when it names them. */
export const SESSION_VARIABLES = ['XDG_CURRENT_DESKTOP', 'XDG_SESSION_DESKTOP', 'XDG_SESSION_TYPE'] as const
/** Set only when missing: the session bus and the runtime folder (where a Wayland socket is) stay where they were. */
const FILL_VARIABLES = ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'] as const
/** What a process with a minimal environment (an MCP server) needs to reach the desktop. */
const DESKTOP_VARIABLES = [...DISPLAY_VARIABLES, ...SESSION_VARIABLES, ...FILL_VARIABLES] as const

/** The manager's values of the variables above, present only when it names a display. */
export type GraphicalSession = Readonly<Record<string, string>>

const READ_TIMEOUT_MS = 2_000
/** A reading is reused this long, so a burst of turns asks once. */
const READING_TTL_MS = 2_000

/** Decodes `$'…'`, the quoting `systemctl show-environment` uses for values with special characters. */
function unquote(value: string): string | undefined {
  if (!value.startsWith("$'")) return value
  if (!value.endsWith("'") || value.length < 3) return undefined
  const body = value.slice(2, -1)
  const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' }
  let out = ''
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!
    if (c !== '\\') {
      out += c
      continue
    }
    const next = body[++i]
    if (next === undefined) return undefined
    if (next === 'x' && /^[0-9A-Fa-f]{2}$/u.test(body.slice(i + 1, i + 3))) {
      out += String.fromCharCode(parseInt(body.slice(i + 1, i + 3), 16))
      i += 2
    } else if (escapes[next] !== undefined) out += escapes[next]
    else return undefined
  }
  return out
}

/** `NAME=value` lines of `systemctl --user show-environment`; lines it cannot read are skipped. */
export function parseManagerEnvironment(output: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const line of output.split('\n')) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line)
    if (!match) continue
    const value = unquote(match[2]!)
    if (value !== undefined) env[match[1]!] = value
  }
  return env
}

/** The graphical part of a manager environment; undefined when it names no display (no desktop session now). */
export function graphicalSessionOf(manager: Readonly<Record<string, string>>): GraphicalSession | undefined {
  if (!manager.DISPLAY && !manager.WAYLAND_DISPLAY) return undefined
  const session: Record<string, string> = {}
  for (const name of [...DISPLAY_VARIABLES, ...SESSION_VARIABLES, ...FILL_VARIABLES]) if (manager[name]) session[name] = manager[name]
  return session
}

/**
 * Brings `env`'s display variables to `session`'s, in place; returns whether anything changed. Without a
 * session `env` stays as it is. A display the session does not name is removed (it belongs to an earlier
 * session); `XAUTHORITY` is kept when the session names none and the X display is the same one. The
 * desktop names follow the session; the session bus is only filled in.
 */
export function applyGraphicalSession(env: NodeJS.ProcessEnv, session: GraphicalSession | undefined): boolean {
  if (!session) return false
  let changed = false
  const set = (name: string, value: string | undefined) => {
    if (env[name] === value) return
    if (value === undefined) delete env[name]
    else env[name] = value
    changed = true
  }
  const sameDisplay = env.DISPLAY === session.DISPLAY
  set('DISPLAY', session.DISPLAY)
  set('WAYLAND_DISPLAY', session.WAYLAND_DISPLAY)
  if (session.XAUTHORITY) set('XAUTHORITY', session.XAUTHORITY)
  else if (!sameDisplay) set('XAUTHORITY', undefined)
  for (const name of SESSION_VARIABLES) if (session[name]) set(name, session[name])
  for (const name of FILL_VARIABLES) if (!env[name] && session[name]) set(name, session[name])
  return changed
}

/** The variables a process started with a minimal environment needs to reach the desktop: `env`'s after `session`. */
export function desktopVariables(env: NodeJS.ProcessEnv, session: GraphicalSession | undefined): Record<string, string> {
  const merged = { ...env }
  applyGraphicalSession(merged, session)
  const picked: Record<string, string> = {}
  for (const name of DESKTOP_VARIABLES) if (merged[name]) picked[name] = merged[name]!
  return picked
}

/** Runs `systemctl --user show-environment`; resolves with its output or rejects. */
export type ManagerReader = () => Promise<string>

const readManager: ManagerReader = () =>
  new Promise((resolve, reject) => {
    execFile('systemctl', ['--user', 'show-environment'], { timeout: READ_TIMEOUT_MS, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout))
    ).stdin?.end()
  })

/** Reads the session from the user manager; undefined off Linux, without systemd, or with no display. Never throws. */
export async function readGraphicalSession(options: { platform?: NodeJS.Platform; read?: ManagerReader } = {}): Promise<GraphicalSession | undefined> {
  if ((options.platform ?? process.platform) !== 'linux') return undefined
  try {
    return graphicalSessionOf(parseManagerEnvironment(await (options.read ?? readManager)()))
  } catch {
    return undefined
  }
}

let shared: { at: number; reading: Promise<GraphicalSession | undefined> } | undefined
let unavailable = false

/**
 * The current session, read once per `READING_TTL_MS` across the daemon (one reading at a time).
 * A machine without `systemctl` is not asked again.
 */
export function currentGraphicalSession(now: number = Date.now()): Promise<GraphicalSession | undefined> {
  if (process.platform !== 'linux' || unavailable) return Promise.resolve(undefined)
  if (shared && now - shared.at < READING_TTL_MS) return shared.reading
  const reading = readGraphicalSession({
    read: () => readManager().catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') unavailable = true
      throw error
    })
  })
  shared = { at: now, reading }
  return reading
}

/** Test seam: forget the shared reading. */
export function resetGraphicalSession(): void {
  shared = undefined
  unavailable = false
}

/**
 * The daemon's own environment brought to the current session, then the session: everything Mousse
 * starts afterwards from `process.env` (terminals, servers, new agent homes) gets the display.
 */
export async function syncProcessGraphicalSession(): Promise<GraphicalSession | undefined> {
  const session = await currentGraphicalSession()
  applyGraphicalSession(process.env, session)
  return session
}

/** `desktopVariables` of the daemon's environment and the current session; empty off Linux. */
export async function currentDesktopVariables(): Promise<Record<string, string>> {
  if (process.platform !== 'linux') return {}
  return desktopVariables(process.env, await currentGraphicalSession())
}
