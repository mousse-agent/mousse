import { isLevel, type AccessChange, type AccessEnds, type AccessRow, type AccessView, type Level, type ProjectScope } from '../../shared/access'
import { connectDaemonClient, type DaemonClient } from '../daemonClient'
import { ACCESS_HELP } from '../help'
import { failureJson, formatTable, writeOutput } from '../output'
import { flagString, type ParsedArgs } from '../parseArgs'
import { bindDaemonProfile } from '../profileBinding'
import { NetEngineCliArgumentError, netEngineFailure } from './netEngine'

/** What an `access` command line asks for, checked before anything connects. Names are looked up when it runs. */
export type AccessCliRequest = { check: boolean } & (
  | { kind: 'list' }
  | { kind: 'set'; device: string; level?: Level; projects?: string }
  | { kind: 'remove'; device: string }
)
export interface AccessCliClient {
  request<T = unknown>(method: string, params?: unknown): Promise<T>
}

function invalid(message: string): never {
  throw new NetEngineCliArgumentError(message)
}

const FLAGS: Record<string, readonly string[]> = {
  list: [],
  set: ['check', 'projects'],
  remove: ['check']
}

/** Reads an `access` command line. */
export function prepareAccessCommand(args: ParsedArgs): AccessCliRequest {
  const sub = args.subcommand ?? 'list'
  if (!Object.hasOwn(FLAGS, sub)) invalid('Unknown access command. Use access help.')
  for (const key of args.flags.keys())
    if (!['profile', 'mode', ...FLAGS[sub]!].includes(key)) invalid(`access ${sub} does not take --${key}.`)
  const check = args.flags.has('check')
  const [device, level, ...more] = args.positional
  if (sub === 'list') {
    if (device !== undefined) invalid('access list takes nothing.')
    return { kind: 'list', check: false }
  }
  if (sub === 'remove') {
    if (!device || level !== undefined) invalid('access remove takes one device.')
    return { kind: 'remove', device, check }
  }
  const projects = args.flags.has('projects') ? flagString(args.flags, 'projects') || invalid('--projects needs a value.') : undefined
  if (!device || more.length || (level === undefined && projects === undefined)) invalid('access set takes a device and off, read or full.')
  if (level !== undefined && !isLevel(level)) invalid('A device is set to off, read or full.')
  return { kind: 'set', device, ...(level === undefined ? {} : { level }), ...(projects === undefined ? {} : { projects }), check }
}

/** The one of `items` named by its id or its name (any case). */
function named<T extends { name: string }>(items: readonly T[], id: (item: T) => string, asked: string, what: string): T {
  const found = items.find((item) => id(item) === asked)
  if (found) return found
  const same = items.filter((item) => item.name.toLowerCase() === asked.toLowerCase())
  if (same.length > 1) invalid(`More than one ${what} is called ${asked}. Use its id from mousse-cli access.`)
  return same[0] ?? invalid(`No ${what} is called ${asked}. mousse-cli access lists them.`)
}

/** `--projects`: `all`, or names and ids separated by commas; `none` stands for threads in no project. */
function scopeOf(view: AccessView, value: string): ProjectScope {
  if (value === 'all') return null
  const parts = value.split(',').map((part) => part.trim()).filter(Boolean)
  return [...new Set(parts.map((part) => (part === 'none' ? null : named(view.tickable, (item) => item.id, part, 'project').id)))]
}

const LEVEL_WORDS = { off: 'Off', read: 'Read-only', full: 'Full' } as const

export function accessText(view: AccessView): string {
  const projects = ({ level, projects: picked }: AccessRow): string =>
    level !== 'read' || picked === null
      ? ''
      : ` in ${picked.map((id) => (id === null ? 'threads in no project' : (view.tickable.find((item) => item.id === id)?.name ?? id))).join(', ') || 'no project'}`
  return formatTable([
    ['DEVICE', 'HERE IT IS', 'ID'],
    ...view.devices.map((row) => [row.name, `${LEVEL_WORDS[row.level]}${projects(row)}${row.fresh ? ' (nothing picked yet)' : ''}`, row.device])
  ])
}

const ENDS: ReadonlyArray<readonly [keyof AccessEnds, string]> = [
  ['turns', 'turn'],
  ['messages', 'waiting message'],
  ['goals', 'goal'],
  ['schedules', 'schedule'],
  ['terminals', 'terminal'],
  ['editors', 'editor connection']
]
/** "Stops 2 turns and 1 schedule." */
export function endsText(ends: AccessEnds): string {
  const parts = ENDS.filter(([key]) => ends[key]).map(([key, word]) => `${ends[key]} ${word}${ends[key] === 1 ? '' : 's'}`)
  if (!parts.length) return 'Stops nothing.'
  return `Stops ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ` : ''}${parts.at(-1)}.`
}

/** Runs one prepared command. */
export async function executeAccessCommand(request: AccessCliRequest, client: AccessCliClient, emit: (value: unknown, text: string) => void): Promise<number> {
  const view = await client.request<AccessView>('deviceAccess.list', {})
  if (request.kind === 'list') {
    emit(view, accessText(view))
    return 0
  }
  const { device } = named(view.devices, (item) => item.device, request.device, 'device')
  const change: AccessChange =
    request.kind === 'remove'
      ? { device, remove: true }
      : { device, ...(request.level === undefined ? {} : { level: request.level }), ...(request.projects === undefined ? {} : { projects: scopeOf(view, request.projects) }) }
  if (request.check) {
    const ends = await client.request<AccessEnds>('deviceAccess.ends', change)
    emit(ends, endsText(ends))
    return 0
  }
  const now = await (request.kind === 'remove' ? client.request<AccessView>('deviceAccess.remove', { device }) : client.request<AccessView>('deviceAccess.set', change))
  emit(now, accessText(now))
  return 0
}

export async function runAccess(args: ParsedArgs): Promise<void> {
  if (args.subcommand === 'help' || args.globals.help) {
    process.stdout.write(ACCESS_HELP)
    return
  }
  let client: DaemonClient | undefined
  try {
    const request = prepareAccessCommand(args)
    client = await connectDaemonClient({ homeDir: args.globals.homeDir || undefined })
    await bindDaemonProfile(client, args.globals.profile)
    process.exitCode = await executeAccessCommand(request, client.client, (value, text) => writeOutput(args.globals.mode, value, () => text))
  } catch (error) {
    const failure =
      error instanceof NetEngineCliArgumentError ? { code: 'bad_request', error: error.message, exitCode: 2 } : netEngineFailure(error)
    process.stderr.write(args.globals.mode === 'json' ? `${failureJson(failure, error)}\n` : `Error [${failure.code}]: ${failure.error}\n`)
    process.exitCode = failure.exitCode
  } finally {
    await client?.close()
  }
}
