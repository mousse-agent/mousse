import { isInviteApproval } from '../../shared/netEngine/local'
import { createInterface } from 'node:readline'
import qrcode from 'qrcode-generator'
import type { ParsedArgs } from '../parseArgs'
import { flagString } from '../parseArgs'
import { connectDaemonClient, type DaemonClient } from '../daemonClient'
import { failureJson, formatTable, writeOutput } from '../output'
import { netCliFailure } from './net'
import { runNetEngineCommand } from './netEngineSsh'
import { engineLimits } from '../../mms/netEngine/limits'
import { readTicket } from '../../mms/netEngine/ticket'
import {
  groupedId,
  type NetEngineDevice,
  type NetEngineJoinCheck,
  type NetEngineJoinPreview,
  type NetEngineReach,
  type NetEngineStatus
} from '../../shared/netEngine/local'
import { NET_ENGINE_HELP } from '../help'

/** What a `net-engine` command line asks for, checked before anything connects. */
export type NetEngineCliRequest =
  | { kind: 'status' }
  | { kind: 'devices' }
  | { kind: 'invite' }
  /** `both`: the other computer may use this one too (Connect's "Also let"); unset pairs one way. */
  | { kind: 'join'; ticket: string; yes: boolean; both: boolean }
  | { kind: 'remove'; device: string }
  /** A new identity for this computer (`net.computer.reset`): for a copied profile. `profile`: the one it resets, named. */
  | { kind: 'reset'; profile?: string }
  | { kind: 'addresses'; device: string; routes: string[] }
  | { kind: 'routes'; config: NetEngineRoutesChange; test: boolean }
  | {
      kind: 'ssh-add'
      target: string
      selector?: string
      newLabel?: string
      localProfile?: string
    }
  | { kind: 'ssh-remote' }

/** A change to where this computer can be reached (`routes.config`, §7); only what the command line set. */
export interface NetEngineRoutesChange {
  lan?: boolean
  tailnet?: boolean
  public?: string[]
  tunnels?: string[]
  port?: number
}

export class NetEngineCliArgumentError extends Error {
  readonly code = 'bad_request'
}

function invalid(message: string): never {
  throw new NetEngineCliArgumentError(message)
}

const SUBCOMMANDS = ['status', 'devices', 'invite', 'join', 'remove', 'addresses', 'routes', 'reset', 'ssh']
/** An SSH selector: 26 characters of `[a-z2-7]` (§3.3). */
const SELECTOR = /^[a-z2-7]{26}$/
/** An SSH target (§1.1): an optional user, then a host, an IP literal or an `~/.ssh/config` name. */
const SSH_TARGET =
  /^(?:[A-Za-z0-9._][A-Za-z0-9._-]{0,63}@)?(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._][A-Za-z0-9._-]{0,252})(?::[1-9][0-9]{0,4})?$/

function onOff(args: ParsedArgs, name: string): boolean | undefined {
  const value = args.flags.get(name)
  if (value === undefined) return undefined
  if (value === 'on') return true
  if (value === 'off') return false
  return invalid(`--${name} is on or off.`)
}

/** Every value of a flag that may be given more than once (`--public a --public b`), in order. */
function allValues(args: ParsedArgs, name: string): string[] {
  const values: string[] = []
  for (let i = 0; i < args.raw.length; i++) {
    const arg = args.raw[i]!
    if (arg === `--${name}`) {
      const next = args.raw[i + 1]
      if (next === undefined || next.startsWith('-')) invalid(`--${name} needs a value.`)
      values.push(next)
      i++
    } else if (arg.startsWith(`--${name}=`)) values.push(arg.slice(name.length + 3))
  }
  return values
}

/** Reads a `net-engine` command line; nothing has run yet, so a mistake costs nothing. */
export function prepareNetEngineCommand(args: ParsedArgs): NetEngineCliRequest {
  const sub = args.subcommand
  if (!sub || !SUBCOMMANDS.includes(sub)) invalid(`Unknown net-engine command. ${NET_ENGINE_HELP}`)
  const [first, ...rest] = args.positional
  const none = (): void => {
    if (args.positional.length) invalid(`net-engine ${sub} takes no arguments.`)
  }
  switch (sub) {
    case 'status':
    case 'devices':
      none()
      return { kind: sub }
    case 'invite': {
      none()
      // A link with a six-digit code is no longer made: the code belongs only to Pair with IP.
      if (args.flags.has('link')) invalid('net-engine invite no longer makes a link with a code. Run it without --link.')
      return { kind: 'invite' }
    }
    case 'join': {
      if (!first || rest.length) invalid('net-engine join takes one link.')
      // Read here so a damaged link is refused before the service is asked anything.
      try {
        readTicket(first)
      } catch {
        invalid('This link is damaged. Ask for a new one.')
      }
      const yes = args.flags.get('yes')
      const both = args.flags.get('both')
      if (both !== undefined && both !== true) invalid('--both takes no value.')
      return { kind: 'join', ticket: first, yes: yes === true, both: both === true }
    }
    case 'remove':
      if (!first || rest.length) invalid('net-engine remove takes one device.')
      return { kind: 'remove', device: first }
    case 'reset': {
      none()
      // A mistyped flag (`--profiel`) would reset the profile it didn't name: every flag but --yes and --profile is refused.
      const unknown = [...args.flags.keys()].filter((name) => name !== 'yes' && name !== 'profile')
      if (unknown.length) invalid(`net-engine reset takes only --profile and --yes, not --${unknown[0]}.`)
      // It can't be undone: every other device has to pair with this computer again.
      const yes = args.flags.get('yes')
      if (yes !== true)
        invalid('net-engine reset gives this computer a new identity, and every other device must pair with it again. Run it with --yes to go ahead.')
      return { kind: 'reset' }
    }
    case 'addresses':
      if (!first) invalid('net-engine addresses takes a device, then its routes.')
      return { kind: 'addresses', device: first, routes: rest }
    case 'routes': {
      none()
      const config: NetEngineRoutesChange = {}
      const lan = onOff(args, 'lan')
      const tailnet = onOff(args, 'tailnet')
      if (lan !== undefined) config.lan = lan
      if (tailnet !== undefined) config.tailnet = tailnet
      const publics = allValues(args, 'public')
      if (publics.length)
        config.public = publics.map((value) =>
          value === 'none' ? '' : value.startsWith('tcp://') ? value : `tcp://${value}`
        ).filter(Boolean)
      const tunnels = allValues(args, 'tunnel')
      if (tunnels.length)
        config.tunnels = tunnels.filter((value) => value !== 'none').map(tunnelRoute)
      const port = flagString(args.flags, 'port')
      if (args.flags.has('port')) {
        const value = Number(port)
        if (!port || !/^[0-9]{1,5}$/.test(port) || value < 1 || value > 65535)
          invalid('--port is a port number from 1 to 65535.')
        config.port = value
      }
      const test = args.flags.get('test')
      if (test !== undefined && test !== true) invalid('--test takes no value.')
      return { kind: 'routes', config, test: test === true }
    }
    case 'ssh': {
      if (!first) return { kind: 'ssh-remote' }
      if (first !== 'add') invalid('net-engine ssh takes add <target>, or nothing.')
      const [target, ...extra] = rest
      if (!target || extra.length) invalid('net-engine ssh add takes one target.')
      if (!SSH_TARGET.test(target) || target.startsWith('-'))
        invalid('Use user@host, or a name from ~/.ssh/config.')
      // `--profile` is the global flag; in ssh add it names the other computer's profile.
      const selector = flagString(args.flags, 'profile')
      const newLabel = flagString(args.flags, 'new')
      if (args.flags.has('new') && !newLabel?.trim()) invalid('--new needs a label.')
      if (selector !== undefined && newLabel !== undefined)
        invalid('Use --profile or --new, not both.')
      if (selector !== undefined && !SELECTOR.test(selector))
        invalid("--profile takes the other computer's profile selector, as ssh add lists it.")
      const localProfile = flagString(args.flags, 'local-profile')
      return {
        kind: 'ssh-add',
        target,
        ...(selector ? { selector } : {}),
        ...(newLabel ? { newLabel: newLabel.trim() } : {}),
        ...(localProfile ? { localProfile } : {})
      }
    }
  }
  return invalid(`Unknown net-engine command. ${NET_ENGINE_HELP}`)
}

/** `https://x/...` is stored as `wss://x/mousse-net/1` (§4.3); a `wss://` route as it is. */
export function tunnelRoute(url: string): string {
  const text = url.trim()
  if (text.startsWith('wss://')) return text
  const match = /^https:\/\/([^/?#]+)\/?$/.exec(text)
  if (!match) invalid("--tunnel takes the tunnel's public https:// address.")
  return `wss://${match[1]!.toLowerCase()}/mousse-net/1`
}

// ------------------------------------------------------------------------------------------------ running

/** What a command needs from the terminal and the service; tests give their own. */
export interface NetEngineCliIO {
  emit(value: unknown, text: string): void
  /** A line of progress, on stderr. */
  say(text: string): void
  /** Whether a person is at a terminal (stdin and stdout). */
  tty: boolean
  /** Reads one line typed at the terminal, or undefined when the input ended or `signal` stopped the question. */
  ask(question: string, signal?: AbortSignal): Promise<string | undefined>
  /** Settles when the service says this profile's networking changed, or the wait was ended. */
  changed(signal: AbortSignal): Promise<void>
  /** Ctrl+C. */
  interrupted: AbortSignal
}

/** The service, as the commands call it; a call may set its own wait. */
export interface NetEngineCliClient {
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
}

/** The service's local methods the commands use: the same ones Settings → Devices calls. */
export const NET_ENGINE_CLI_METHODS = {
  status: 'netEngine.status',
  invite: 'netEngine.invite',
  inviteCancel: 'netEngine.invite.cancel',
  approve: 'netEngine.approve',
  join: 'netEngine.join',
  joinPreview: 'netEngine.join.preview',
  /** What networking here reads off a link before anything is dialled: for a code-free link, its computer's id. */
  joinCheck: 'netEngine.join.check',
  /** The code a Send link's join waits for (Phase 1b M9). */
  joinCode: 'netEngine.join.code',
  remove: 'netEngine.remove',
  /** The computer reset: a new computer id and a new network key (`NetService.resetComputer`). */
  reset: 'net.computer.reset',
  addressAdd: 'netEngine.address.add',
  addressRemove: 'netEngine.address.remove',
  routes: 'netEngine.routes.config',
  routesTest: 'netEngine.routes.test',
  sshResolve: 'netEngine.ssh.resolve',
  sshProbe: 'netEngine.ssh.probe',
  sshTrust: 'netEngine.ssh.trust',
  sshProfiles: 'netEngine.ssh.profiles',
  sshConnect: 'netEngine.ssh.connect'
} as const

const STATE_TEXT: Record<string, string> = {
  connected: 'Connected',
  finishing: 'Finishing pairing',
  connecting: 'Connecting',
  offline: 'Offline',
  removing: 'Removing'
}

function deviceLine(device: NetEngineDevice): string[] {
  const state = device.notAccepted
    ? `${device.name} removed this computer's access`
    : device.unreachable === 'in'
      ? "Can't reach this computer"
      : device.unreachable === 'out'
        ? "This computer can't reach it"
        : (STATE_TEXT[device.state] ?? device.state)
  return [device.name, device.shortId, state, (device.addresses ?? []).join(' ')]
}

export function statusText(status: NetEngineStatus): string {
  const lines = [
    `Networking: ${status.on ? 'on' : status.enabled ? 'starting' : 'off'}${status.helper.text ? ` (${status.helper.text})` : ''}`
  ]
  if (status.paused) lines.push(`Paused: ${status.paused}`)
  if (status.identity) lines.push(`Identity: ${status.identity}`)
  if (status.routes?.length) lines.push(`Reachable at: ${status.routes.join(', ')}`)
  lines.push(`Devices: ${status.devices.length}`)
  if (status.approvals.length) lines.push(`Waiting for you: ${status.approvals.map((a) => a.name).join(', ')}`)
  if (status.sharedAccount)
    lines.push("Another profile of this account has networking on; it can read this one's keys.")
  return lines.join('\n')
}

function devicesText(devices: NetEngineDevice[]): string {
  if (!devices.length) return 'No paired computers.'
  return formatTable([['NAME', 'ID', 'STATE', 'ADDRESSES'], ...devices.map(deviceLine)])
}

/** The device a person named: its id, its name (any case) or the start of its identity; one only. */
export function findDevice(devices: NetEngineDevice[], name: string): NetEngineDevice {
  const lower = name.toLowerCase()
  const exact = devices.filter((device) => device.node === name)
  if (exact.length === 1) return exact[0]!
  const named = devices.filter((device) => device.name.toLowerCase() === lower)
  if (named.length === 1) return named[0]!
  const short = lower.length >= 4 ? devices.filter((device) => device.shortId.startsWith(lower)) : []
  if (short.length === 1) return short[0]!
  if (named.length > 1 || short.length > 1)
    invalid(`More than one device is called ${name}; use its id from net-engine devices.`)
  return invalid(`No device is called ${name}; net-engine devices lists them.`)
}

/** A QR code drawn with half blocks, two rows a line, inside a quiet zone, for a camera to read off a terminal. */
export function terminalQr(text: string): string {
  const qr = qrcode(0, 'M')
  qr.addData(text, 'Byte')
  qr.make()
  const count = qr.getModuleCount()
  const margin = 2
  const dark = (row: number, col: number): boolean =>
    row >= 0 && col >= 0 && row < count && col < count && qr.isDark(row, col)
  const lines: string[] = []
  // Light modules are drawn, dark ones left as the background, so a dark terminal shows dark on light.
  for (let row = -margin; row < count + margin; row += 2) {
    let line = ''
    for (let col = -margin; col < count + margin; col++) {
      const top = !dark(row, col)
      const bottom = !dark(row + 1, col)
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' '
    }
    lines.push(line)
  }
  return lines.join('\n')
}

/**
 * The status as the CLI prints it. A sign-in page's fragment holds the secret that approves the sign-in (`#v=`),
 * so it never reaches a terminal or a log.
 */
async function status(client: NetEngineCliClient): Promise<NetEngineStatus> {
  const value = await client.request<NetEngineStatus>(NET_ENGINE_CLI_METHODS.status)
  const link = value.plus?.link
  if (!link?.browserUrl) return value
  return { ...value, plus: { ...value.plus!, link: { ...link, browserUrl: link.browserUrl.split('#')[0]! } } }
}

/** Runs one prepared command; returns the exit code. */
export async function executeNetEngineCommand(
  request: NetEngineCliRequest,
  client: NetEngineCliClient,
  io: NetEngineCliIO
): Promise<number> {
  switch (request.kind) {
    case 'status': {
      const value = await status(client)
      io.emit(value, statusText(value))
      return 0
    }
    case 'devices': {
      const value = await status(client)
      io.emit(value.devices, devicesText(value.devices))
      return 0
    }
    case 'remove': {
      const device = findDevice((await status(client)).devices, request.device)
      await client.request(NET_ENGINE_CLI_METHODS.remove, { node: device.node })
      io.emit({ removed: device.node }, `Removed ${device.name}.`)
      return 0
    }
    case 'reset': {
      const value = await client.request<{ computer?: string }>(NET_ENGINE_CLI_METHODS.reset)
      const named = request.profile ? ` (profile ${request.profile})` : ''
      io.emit(
        { computer: value.computer ?? null, ...(request.profile ? { profile: request.profile } : {}) },
        `This computer${named} has a new identity${value.computer ? ` (${value.computer})` : ''}. Pair your other devices with it again.`
      )
      return 0
    }
    case 'addresses':
      return addresses(request, client, io)
    case 'routes':
      return routes(request, client, io)
    case 'invite':
      return invite(client, io)
    case 'join':
      return join(request, client, io)
    case 'ssh-add':
      return sshAdd(request, client, io)
    case 'ssh-remote':
      // Run by runNetEngine itself: it owns stdout and never starts the service.
      return invalid('net-engine ssh is run by ssh add on the other computer.')
  }
}

/** Sets the addresses this computer dials a device at to exactly `routes`: the others go, the new ones are added. */
async function addresses(
  request: Extract<NetEngineCliRequest, { kind: 'addresses' }>,
  client: NetEngineCliClient,
  io: NetEngineCliIO
): Promise<number> {
  const device = findDevice((await status(client)).devices, request.device)
  const had = device.addresses ?? []
  for (const address of had)
    if (!request.routes.includes(address))
      await client.request(NET_ENGINE_CLI_METHODS.addressRemove, { node: device.node, address })
  let value: NetEngineStatus | undefined
  for (const address of request.routes)
    if (!had.includes(address))
      value = await client.request<NetEngineStatus>(NET_ENGINE_CLI_METHODS.addressAdd, {
        node: device.node,
        address
      })
  value ??= await status(client)
  const now = value.devices.find((row) => row.node === device.node)?.addresses ?? []
  io.emit(
    { node: device.node, addresses: now },
    now.length
      ? `${device.name} is dialled at ${now.join(', ')}.`
      : `${device.name} is found on the local network only.`
  )
  return 0
}

function reachText(reach: NetEngineReach | undefined, routes: readonly string[]): string {
  const lines: string[] = []
  if (reach) {
    lines.push(`Local network: ${reach.lan ? 'on' : 'off'}`, `Tailnet: ${reach.tailnet ? 'on' : 'off'}`)
    if (reach.public.length) lines.push(`Port forward: ${reach.public.join(', ')}`)
    if (reach.tunnels.length) lines.push(`Tunnels: ${reach.tunnels.join(', ')}`)
    if (reach.port !== undefined) lines.push(`Port: ${reach.port}`)
    if (reach.unbound?.length) lines.push(`Not bound yet: ${reach.unbound.join(', ')}`)
  }
  lines.push(routes.length ? `Reachable at: ${routes.join(', ')}` : 'Not reachable from other computers except over SSH.')
  return lines.join('\n')
}

async function routes(
  request: Extract<NetEngineCliRequest, { kind: 'routes' }>,
  client: NetEngineCliClient,
  io: NetEngineCliIO
): Promise<number> {
  let restarted = false
  let value: NetEngineStatus
  if (Object.keys(request.config).length) {
    const answer = await client.request<{ restarted: boolean; status: NetEngineStatus }>(
      NET_ENGINE_CLI_METHODS.routes,
      request.config
    )
    restarted = answer.restarted
    value = answer.status
    // The helper restarted for the change: its routes show once it is running again.
    const until = Date.now() + engineLimits().helperInitDeadlineMs
    while (restarted && !value.reach && Date.now() < until && !io.interrupted.aborted) {
      await io.changed(io.interrupted)
      value = await status(client)
    }
  } else value = await status(client)
  const list = value.routes ?? []
  const tests: Array<{ route: string; ok: boolean; ms?: number; reason?: string }> = []
  if (request.test)
    for (const route of list) {
      const result = await client.request<{ ok: boolean; ms?: number; reason?: string }>(
        NET_ENGINE_CLI_METHODS.routesTest,
        { route }
      )
      tests.push({ route, ...result })
    }
  const lines = [reachText(value.reach, list)]
  if (restarted) lines.push('Networking restarted to use the change.')
  for (const test of tests)
    lines.push(
      test.ok
        ? `${test.route}: works${test.ms !== undefined ? ` (${test.ms} ms)` : ''}`
        : `${test.route}: Couldn't confirm from this network`
    )
  io.emit(
    {
      ...(value.reach ? { reach: value.reach } : {}),
      routes: list,
      ...(restarted ? { restarted } : {}),
      ...(request.test ? { tests } : {})
    },
    lines.join('\n')
  )
  return 0
}

/**
 * A QR code to scan (kind 1), under the service's cap on open invitations like any other. It asks here before letting
 * a device in, and ends when one joins, it is refused, it expires or Ctrl+C. Links with a six-digit code (kind 2) are
 * no longer made; `join` still opens one made before.
 */
async function invite(client: NetEngineCliClient, io: NetEngineCliIO): Promise<number> {
  const before = new Set((await status(client)).devices.map((device) => device.node))
  const created = await client.request<{ invitation: string; uri: string; expiresAt?: number }>(
    NET_ENGINE_CLI_METHODS.invite,
    {}
  )
  io.emit(
    {
      invitation: created.invitation,
      uri: created.uri,
      ...(created.expiresAt !== undefined ? { expiresAt: created.expiresAt } : {})
    },
    [terminalQr(created.uri), 'Scan this with Use another computer on the other computer.'].join('\n')
  )
  const answered = new Set<string>()
  let allowed = false
  for (;;) {
    if (io.interrupted.aborted) {
      await client.request(NET_ENGINE_CLI_METHODS.inviteCancel, { invitation: created.invitation }).catch(() => undefined)
      io.say('The invitation ended.')
      return 130
    }
    const now = await status(client)
    // A computer that joined: its row is new.
    const joined = now.devices.find((device) => !before.has(device.node))
    if (joined) {
      io.say(`${joined.name} joined. It finishes pairing on its own.`)
      return 0
    }
    for (const approval of now.approvals.filter(isInviteApproval)) {
      if (approval.invitation !== created.invitation || answered.has(approval.request)) continue
      answered.add(approval.request)
      const answer = io.tty ? await io.ask(`Is ${approval.name} (${approval.device}) next to you? [y/N] `) : undefined
      const yes = /^y(es)?$/i.test(answer?.trim() ?? '')
      await client.request(NET_ENGINE_CLI_METHODS.approve, { request: approval.request, yes })
      if (yes) allowed = true
      else io.say(`${approval.name} was not let in.`)
    }
    // Gone from the open invitations with nobody allowed: it expired, was refused or revoked. Once one was allowed,
    // its row comes next.
    if (!allowed && !now.invites?.some((open) => open.invitation === created.invitation)) {
      io.say('The invitation ended.')
      return 1
    }
    await io.changed(io.interrupted)
  }
}

async function join(
  request: Extract<NetEngineCliRequest, { kind: 'join' }>,
  client: NetEngineCliClient,
  io: NetEngineCliIO
): Promise<number> {
  // What proves the link was not swapped is checked by a person at a terminal, never passed in (§8): the code of a
  // link with one, or the other computer's id for a code-free link.
  if (!io.tty)
    invalid(
      request.yes
        ? '--yes needs a terminal too: the code or id is checked there.'
        : 'net-engine join needs a terminal to check the link (no_tty).'
    )
  const facts = readTicket(request.ticket)
  // Where the link would dial, by class, as the join dialog lists it: the service decides, not this command.
  const preview = await client.request<NetEngineJoinPreview>(NET_ENGINE_CLI_METHODS.joinPreview, {
    ticket: request.ticket
  })
  if (preview.expired) invalid('This link has expired. Ask for a new one.')
  // A code-free link: networking here reads its computer's id off it, and the person compares that id with the other
  // screen. --yes never skips this; the link's name is its own, so it is labelled.
  let confirmed: string | undefined
  if (preview.kind === 1) {
    const check = await client.request<NetEngineJoinCheck>(NET_ENGINE_CLI_METHODS.joinCheck, {
      ticket: request.ticket,
      arrival: 'link'
    })
    if (!check.hostDevice) {
      io.say("Networking here can't pair from a pasted link. Update it, or scan the QR code with Use another computer in Mousse.")
      return 1
    }
    const said = check.name ?? preview.name ?? facts.name
    io.say(`${said ? `${said} (from the link) · ` : ''}${groupedId(check.hostDevice)}`)
    const same = await io.ask('Is this the id on the other computer\'s screen? [y/N] ')
    if (!/^y(es)?$/i.test(same?.trim() ?? '')) {
      io.say('Nothing was sent.')
      return 1
    }
    confirmed = check.hostDevice
  }
  const destination = (entry: NetEngineJoinPreview['destinations'][number]): string => `${entry.label} (${entry.cls})`
  const other = preview.name ?? facts.name ?? 'the computer in this link'
  io.say(
    [
      request.both
        ? `Connect to ${other}? It will also be able to use this computer.`
        : `Connect to ${other}? One way: it won't be able to use this computer.`,
      `It will contact: ${preview.destinations.map(destination).join(', ') || 'nothing (no address it can use)'}`
    ].join('\n')
  )
  if (!request.yes) {
    const answer = await io.ask('Connect? [y/N] ')
    if (!/^y(es)?$/i.test(answer?.trim() ?? '')) {
      io.say('Nothing was sent.')
      return 1
    }
  }
  // The join stays open while it needs the code: the code goes on a second request beside it.
  const ended = new AbortController()
  const asking = (async () => {
    const tried = new Set<string>()
    while (!ended.signal.aborted) {
      const now = await status(client).catch(() => undefined)
      const pending = now?.joins?.find((entry) => entry.invitation === facts.invitation && entry.needsCode)
      const key = pending ? `${pending.attemptsLeft ?? ''}:${pending.wrong === true}` : ''
      if (pending && !tried.has(key)) {
        tried.add(key)
        if (pending.wrong)
          io.say("That code didn't work. If you typed it exactly, the link may have been swapped; get a new one another way.")
        let code: string | undefined
        for (;;) {
          // The join may end while the question waits (refused, failed, or timed out): the question goes with it.
          const typed = await io.ask(
            `Type the code shown on the other computer${pending.attemptsLeft !== undefined ? ` (${pending.attemptsLeft} ${pending.attemptsLeft === 1 ? 'try' : 'tries'} left)` : ''}: `,
            ended.signal
          )
          if (typed === undefined) return
          code = typed.replace(/\s+/g, '')
          if (/^[0-9]{6}$/.test(code)) break
          io.say('The code is six digits.')
        }
        await client.request(NET_ENGINE_CLI_METHODS.joinCode, { invitation: facts.invitation, code }).catch(() => undefined)
      }
      await io.changed(ended.signal)
    }
  })()
  try {
    // Connect approves the destinations listed above (§1.3); nothing of this computer's is shared beyond the LAN.
    const answer = await client.request<{ node: string; status: NetEngineStatus }>(
      NET_ENGINE_CLI_METHODS.join,
      { ticket: request.ticket, arrival: 'link', ...(confirmed ? { confirmed } : {}), back: request.both },
      engineLimits().cliJoinWaitMs
    )
    const row = answer.status?.devices?.find((device) => device.node === answer.node)
    const name = row?.name ?? preview.name ?? 'the other computer'
    io.emit(
      { node: answer.node },
      request.both
        ? `Paired with ${name}. The other direction finishes on its own.`
        : `Paired with ${name}, one way: this computer uses it.`
    )
    return 0
  } finally {
    ended.abort()
    await asking.catch(() => undefined)
  }
}

interface SshProfiles {
  computer: string
  os: string
  startsAtLogin: boolean
  profiles: Array<{ selector: string; label: string; networking: boolean; identity?: string }>
}

async function sshAdd(
  request: Extract<NetEngineCliRequest, { kind: 'ssh-add' }>,
  client: NetEngineCliClient,
  io: NetEngineCliIO
): Promise<number> {
  const wait = engineLimits().sshRequestDeadlineMs
  const resolved = await client.request<{ routeId: string; user: string; hostname: string; port: number; pinned: boolean }>(
    NET_ENGINE_CLI_METHODS.sshResolve,
    { target: request.target },
    wait
  )
  const { routeId, hostname: host, user } = resolved
  if (!resolved.pinned) {
    const key = await client.request<{ keyType: string; sha256: string; inUserKnownHosts: boolean }>(
      NET_ENGINE_CLI_METHODS.sshProbe,
      { routeId, host },
      wait
    )
    io.say(
      `${host}'s SSH key is ${key.keyType} SHA256:${key.sha256}${key.inUserKnownHosts ? ' (the same key your ~/.ssh/known_hosts has)' : ''}`
    )
    if (!io.tty) invalid('ssh add needs a terminal to confirm the key the first time (no_tty).')
    const answer = await io.ask('Trust this key? [y/N] ')
    if (!/^y(es)?$/i.test(answer?.trim() ?? '')) {
      io.say('Nothing was added.')
      return 1
    }
    await client.request(NET_ENGINE_CLI_METHODS.sshTrust, { routeId, sha256: key.sha256, host }, wait)
  }
  // The other computer's profiles: every one of that account's, paired elsewhere or not (§3.4).
  const listed = await client.request<SshProfiles>(NET_ENGINE_CLI_METHODS.sshProfiles, { routeId, host, user }, wait)
  let selector = request.selector
  let newLabel = request.newLabel
  if (selector && !listed.profiles.some((profile) => profile.selector === selector))
    invalid(`${listed.computer || host} has no profile ${selector}; net-engine ssh add ${request.target} lists them.`)
  if (!selector && !newLabel) {
    io.say(
      [
        `Profiles of ${user} on ${listed.computer || host}:`,
        ...listed.profiles.map(
          (profile, i) => `  ${i + 1}. ${profile.label}${profile.networking ? '' : ' (networking off)'}  ${profile.selector}`
        ),
        `  ${listed.profiles.length + 1}. New profile`
      ].join('\n')
    )
    if (!io.tty) invalid('Name the profile with --profile <selector> or --new <label> (no_tty).')
    const pick = Number((await io.ask('Which one? ')) ?? '')
    if (Number.isInteger(pick) && pick >= 1 && pick <= listed.profiles.length) selector = listed.profiles[pick - 1]!.selector
    else if (pick === listed.profiles.length + 1) {
      newLabel = (await io.ask('Label for the new profile: '))?.trim()
      if (!newLabel) invalid('A new profile needs a label.')
    } else invalid('Pick one of the numbers listed.')
  }
  const added = await client.request<{ node: string; status: NetEngineStatus }>(
    NET_ENGINE_CLI_METHODS.sshConnect,
    { routeId, target: request.target, host, user, ...(selector ? { selector } : { newLabel }) },
    wait
  )
  const row = added.status?.devices?.find((device) => device.node === added.node)
  io.emit(
    { node: added.node, startsAtLogin: listed.startsAtLogin },
    [
      `Added ${row?.name ?? host} over SSH. This computer uses it; it doesn't use this one.`,
      ...(listed.startsAtLogin ? [] : [`Mousse on ${host} won't start after a restart.`])
    ].join('\n')
  )
  return 0
}

// ------------------------------------------------------------------------------------------------ entry

function terminalIO(args: ParsedArgs, client: DaemonClient, catchInterrupt: boolean): NetEngineCliIO {
  const interrupted = new AbortController()
  // Only invite ends something of its own on Ctrl+C (its invitation); elsewhere Ctrl+C stops the command as usual.
  if (catchInterrupt) {
    const stop = (): void => interrupted.abort()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  }
  let wake: (() => void) | undefined
  let subscribed = false
  client.client.onEvent((event) => {
    const kind = (event.data as { kind?: unknown } | null)?.kind
    if (event.type === 'ui.notify' && kind === 'net-engine') wake?.()
  })
  return {
    emit: (value, text) => writeOutput(args.globals.mode, value, () => text),
    say: (text) => process.stderr.write(`${text}\n`),
    tty: !!process.stdin.isTTY && !!process.stdout.isTTY,
    ask: (question, signal) =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve(undefined)
        const lines = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
        let answered = false
        const stop = (): void => {
          process.stderr.write('\n')
          lines.close()
        }
        signal?.addEventListener('abort', stop, { once: true })
        lines.question(question, (answer) => {
          answered = true
          lines.close()
          resolve(answer)
        })
        lines.once('close', () => {
          signal?.removeEventListener('abort', stop)
          if (!answered) resolve(undefined)
        })
      }),
    changed: (signal) =>
      new Promise((resolve) => {
        // Only a command that waits listens to the profile's changes.
        if (!subscribed) {
          subscribed = true
          void client.client.subscribe(0).catch(() => undefined)
        }
        // Events say when to read again; a timer reads again anyway, in case one was missed.
        const timer = setTimeout(done, engineLimits().cliStatusReadMs)
        timer.unref?.()
        function done(): void {
          clearTimeout(timer)
          signal.removeEventListener('abort', done)
          if (wake === done) wake = undefined
          resolve()
        }
        wake = done
        signal.addEventListener('abort', done, { once: true })
      }),
    interrupted: interrupted.signal
  }
}

export async function runNetEngine(args: ParsedArgs): Promise<void> {
  if (!args.subcommand || args.subcommand === 'help' || args.globals.help) {
    process.stdout.write(NET_ENGINE_HELP)
    return
  }
  // What ssh add runs on the other computer: its stdout is read by a program, and the service is never started.
  if (args.subcommand === 'ssh' && !args.positional.length) {
    await runNetEngineCommand(args)
    return
  }
  let client: DaemonClient | undefined
  try {
    const request = prepareNetEngineCommand(args)
    client = await connectDaemonClient({ homeDir: args.globals.homeDir || undefined })
    const profile =
      (request.kind === 'ssh-add' ? request.localProfile : args.globals.profile) ??
      (await client.request<{ defaultProfileId: string }>('profiles.status')).defaultProfileId
    if (request.kind === 'reset') Object.assign(request, { profile: await resetProfile(client, args.globals.profile, profile) })
    await client.request('profiles.bind', { profile })
    process.exitCode = await executeNetEngineCommand(request, client.client, terminalIO(args, client, request.kind === 'invite'))
  } catch (error) {
    const failure =
      error instanceof NetEngineCliArgumentError
        ? { code: 'bad_request', error: error.message, exitCode: 2 }
        : netEngineFailure(error)
    process.stderr.write(
      args.globals.mode === 'json'
        ? `${failureJson(failure, error)}\n`
        : `Error [${failure.code}]: ${failure.error}\n`
    )
    process.exitCode = failure.exitCode
  } finally {
    await client?.close()
  }
}

/**
 * The profile a reset gives a new identity, by its name. With more than one profile, it must be named (--profile): a
 * reset of the default one by mistake can't be undone.
 */
export async function resetProfile(
  client: { request<T>(method: string, params?: Record<string, unknown>): Promise<T> },
  named: string | undefined,
  profile: string
): Promise<string> {
  const listed = await client.request<{ profiles?: Array<{ id: string; slug?: string; displayName?: string }> }>('profiles.list')
  const profiles = listed.profiles ?? []
  if (!named && profiles.length > 1)
    invalid(
      `This computer has ${profiles.length} profiles: name the one to reset with --profile (${profiles.map((item) => item.slug || item.id).join(', ')}).`
    )
  const found = profiles.find((item) => item.id === profile || item.slug === profile || item.displayName === profile)
  return found?.displayName || found?.slug || profile
}

/** The service's refusal in plain words: its own message when it gave one, else the error code's. */
export function netEngineFailure(error: unknown): { code: string; error: string; exitCode: number } {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  // What the service answers for a method it does not have (`validateRequest`).
  if (code === 'method_not_allowed')
    return { code: 'not_supported', error: 'This Mousse service does not have that command yet.', exitCode: 1 }
  const message = error instanceof Error ? error.message : ''
  const failure = netCliFailure(error)
  // A message the service wrote for a person (a NetError's own text) is kept; the code's default otherwise.
  return {
    ...failure,
    error: message && message !== failure.code && !/^[a-z_]+$/.test(message) ? message : failure.error
  }
}
