import { ME, type ProjectScope } from '../../shared/accessByPerson'
import { isLevel, isPersonName, type PeopleChange, type PeopleView, type PersonDevice, type PersonEnds, type PersonRow, type Whose } from '../../shared/people'
import { connectDaemonClient, type DaemonClient } from '../daemonClient'
import { PEOPLE_HELP } from '../help'
import { failureJson, formatTable, writeOutput } from '../output'
import { flagString, type ParsedArgs } from '../parseArgs'
import { bindDaemonProfile } from '../profileBinding'
import { NetEngineCliArgumentError, netEngineFailure } from './netEngine'

/** What a `people` command line asks for, checked before anything connects. Names are looked up when it runs. */
export type PeopleCliRequest = { check: boolean } & (
  | { kind: 'list' }
  | { kind: 'place'; device: string; to: string | NewPersonArgs }
  | { kind: 'change'; person: string; name?: string; level?: PersonRow['level']; projects?: string }
  | { kind: 'remove'; device: string }
)
interface NewPersonArgs {
  name: string
  level: PersonRow['level']
  projects?: string
}
export interface PeopleCliClient {
  request<T = unknown>(method: string, params?: unknown): Promise<T>
}

function invalid(message: string): never {
  throw new NetEngineCliArgumentError(message)
}

const FLAGS: Record<string, readonly string[]> = {
  list: [],
  mine: ['check'],
  place: ['check', 'new', 'level', 'projects'],
  change: ['check', 'name', 'level', 'projects'],
  remove: ['check']
}

/** Reads a `people` command line. */
export function preparePeopleCommand(args: ParsedArgs): PeopleCliRequest {
  const sub = args.subcommand ?? 'list'
  if (!Object.hasOwn(FLAGS, sub)) invalid('Unknown people command. Use people help.')
  for (const key of args.flags.keys())
    if (!['profile', 'mode', ...FLAGS[sub]!].includes(key)) invalid(`people ${sub} does not take --${key}.`)
  const text = (flag: string): string | undefined => {
    if (!args.flags.has(flag)) return undefined
    return flagString(args.flags, flag) || invalid(`--${flag} needs a value.`)
  }
  const personName = (flag: string): string | undefined => {
    const value = text(flag)?.trim()
    return value === undefined || isPersonName(value) ? value : invalid(`--${flag} is a name of up to 64 characters.`)
  }
  const check = args.flags.has('check')
  const level = text('level')
  if (level !== undefined && !isLevel(level)) invalid('--level is off, read or full.')
  const projects = text('projects')
  const [first, second, ...more] = args.positional
  const takes = (count: number, words: string): void => {
    if (args.positional.length !== count || more.length) invalid(`people ${sub} takes ${words}.`)
  }
  switch (sub) {
    case 'mine':
      takes(1, 'one device')
      return { kind: 'place', device: first!, to: ME, check }
    case 'place': {
      const name = personName('new')
      takes(name ? 1 : 2, name ? 'one device with --new' : 'a device and a person, or a device and --new <name>')
      if (!name && (level !== undefined || projects !== undefined)) invalid('--level and --projects go with --new. people change sets them for somebody already here.')
      if (!name) return { kind: 'place', device: first!, to: second!, check }
      return { kind: 'place', device: first!, to: { name, level: level ?? 'read', ...(projects === undefined ? {} : { projects }) }, check }
    }
    case 'change': {
      takes(1, 'one person')
      const name = personName('name')
      if (name === undefined && level === undefined && projects === undefined) invalid('people change needs --name, --level or --projects.')
      return { kind: 'change', person: first!, ...(name === undefined ? {} : { name }), ...(level === undefined ? {} : { level }), ...(projects === undefined ? {} : { projects }), check }
    }
    case 'remove':
      takes(1, 'one device')
      return { kind: 'remove', device: first!, check }
    default:
      takes(0, 'nothing')
      return { kind: 'list', check: false }
  }
}

/** The one of `items` a person named by its id or its name (any case). */
function named<T>(items: readonly T[], id: (item: T) => string, name: (item: T) => string, asked: string, what: string): T {
  const found = items.find((item) => id(item) === asked)
  if (found) return found
  const same = items.filter((item) => name(item).toLowerCase() === asked.toLowerCase())
  if (same.length > 1) invalid(`More than one ${what} is called ${asked}. Use its id from mousse-cli people.`)
  return same[0] ?? invalid(`No ${what} is called ${asked}. mousse-cli people lists them.`)
}

/** `whose` for what was typed as a person: "me", the id or name of somebody here. */
export const personCalled = (view: PeopleView, asked: string): PersonRow =>
  named(view.people, (person) => person.id, (person) => person.name, asked, 'person')

const devicesOf = (view: PeopleView): PersonDevice[] => [...view.people.flatMap((person) => person.devices), ...view.unplaced]

/** `--projects`: `all`, or names and ids separated by commas; `none` stands for threads in no project. */
function scopeOf(view: PeopleView, value: string): ProjectScope {
  if (value === 'all') return null
  const parts = value.split(',').map((part) => part.trim()).filter(Boolean)
  return [...new Set(parts.map((part) => (part === 'none' ? null : named(view.tickable, (item) => item.id, (item) => item.name, part, 'project').id)))]
}

const LEVEL_WORDS = { off: 'Off', read: 'Read-only', full: 'Full' } as const

export function peopleText(view: PeopleView): string {
  const projects = (person: PersonRow): string =>
    person.level !== 'read' || person.projects === null
      ? ''
      : ` in ${person.projects.map((id) => (id === null ? 'threads in no project' : (view.tickable.find((item) => item.id === id)?.name ?? id))).join(', ') || 'no project'}`
  const rows = [
    ...view.people.flatMap((person) => {
      const who = [person.name, person.id, `${LEVEL_WORDS[person.level]}${projects(person)}`]
      return person.devices.length ? person.devices.map((device, at) => [...(at ? ['', '', ''] : who), device.name, device.device]) : [[...who, '', '']]
    }),
    ...view.unplaced.map((device) => ['?', '', LEVEL_WORDS[device.level], device.name, device.device])
  ]
  const text = formatTable([['PERSON', 'ID', 'ACCESS', 'DEVICE', 'DEVICE ID'], ...rows])
  return view.unplaced.length ? `${text}\nWhose is a device marked ?: say it with people mine <device>, or people place <device> --new <name>.` : text
}

const ENDS: ReadonlyArray<readonly [keyof PersonEnds, string]> = [
  ['turns', 'turn'],
  ['messages', 'waiting message'],
  ['goals', 'goal'],
  ['schedules', 'schedule'],
  ['terminals', 'terminal'],
  ['editors', 'editor connection']
]
/** "Stops 2 turns and 1 schedule." */
export function endsText(ends: PersonEnds): string {
  const parts = ENDS.filter(([key]) => ends[key]).map(([key, word]) => `${ends[key]} ${word}${ends[key] === 1 ? '' : 's'}`)
  if (!parts.length) return 'Stops nothing.'
  return `Stops ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ` : ''}${parts.at(-1)}.`
}

/** Runs one prepared command. */
export async function executePeopleCommand(request: PeopleCliRequest, client: PeopleCliClient, emit: (value: unknown, text: string) => void): Promise<number> {
  const view = await client.request<PeopleView>('people.list', {})
  if (request.kind === 'list') {
    emit(view, peopleText(view))
    return 0
  }
  const device = (asked: string): string => named(devicesOf(view), (item) => item.device, (item) => item.name, asked, 'device').device
  const scope = (projects: string | undefined) => (projects === undefined ? {} : { projects: scopeOf(view, projects) })
  const [method, change] = ((): [string, PeopleChange] => {
    if (request.kind === 'remove') return ['people.remove', { device: device(request.device), remove: true }]
    if (request.kind === 'change') {
      const { name, level, projects } = request
      const person = personCalled(view, request.person).id
      return ['people.change', { person, ...(name === undefined ? {} : { name }), ...(level === undefined ? {} : { level }), ...scope(projects) }]
    }
    const { to } = request
    const whose: Whose = typeof to === 'string' ? personCalled(view, to).id : { name: to.name, level: to.level, ...scope(to.projects) }
    return ['people.place', { device: device(request.device), whose }]
  })()
  if (request.check) {
    const ends = await client.request<PersonEnds>('people.ends', { change })
    emit(ends, endsText(ends))
    return 0
  }
  const { remove: _remove, ...params } = change as PeopleChange & { remove?: true }
  const now = await client.request<PeopleView>(method, params)
  emit(now, peopleText(now))
  return 0
}

export async function runPeople(args: ParsedArgs): Promise<void> {
  if (args.subcommand === 'help' || args.globals.help) {
    process.stdout.write(PEOPLE_HELP)
    return
  }
  let client: DaemonClient | undefined
  try {
    const request = preparePeopleCommand(args)
    client = await connectDaemonClient({ homeDir: args.globals.homeDir || undefined })
    await bindDaemonProfile(client, args.globals.profile)
    process.exitCode = await executePeopleCommand(request, client.client, (value, text) => writeOutput(args.globals.mode, value, () => text))
  } catch (error) {
    const failure =
      error instanceof NetEngineCliArgumentError ? { code: 'bad_request', error: error.message, exitCode: 2 } : netEngineFailure(error)
    process.stderr.write(args.globals.mode === 'json' ? `${failureJson(failure, error)}\n` : `Error [${failure.code}]: ${failure.error}\n`)
    process.exitCode = failure.exitCode
  } finally {
    await client?.close()
  }
}
