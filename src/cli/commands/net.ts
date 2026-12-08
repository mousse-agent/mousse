import type { ParsedArgs } from '../parseArgs'
import { isIP } from 'node:net'
import {
  constants,
  openSync,
  fstatSync,
  readSync,
  closeSync,
  lstatSync,
  writeFileSync,
  fsyncSync,
  unlinkSync
} from 'node:fs'
import { flagString } from '../parseArgs'
import { connectDaemonClient, type DaemonClient } from '../daemonClient'
import { writeOutput } from '../output'
import { NODE_CAPABILITIES, type NodeCapability } from '../../shared/net/capabilities'
import { NET_ERRORS, isNetErrorCode, type NetErrorCode } from '../../shared/net/errors'
import { isId } from '../../shared/net/ids'
import { isJoinVia } from '../../shared/net/via'
import { isAgentReach, isBotLevel } from '../../shared/net/local'
import { isPermissionMode } from '../../shared/permissionMode'
import { NET_HELP, BRIDGE_HELP } from '../help'

type NetMethod =
  | 'net.plus.login.begin'
  | 'net.plus.login.finish'
  | 'net.plus.configure'
  | 'net.plus.renew'
  | 'net.plus.allow'
  | 'net.plus.status'
  | 'net.plus.bind'
  | 'net.plus.connect'
  | 'net.plus.disconnect'
  | 'net.authority.status'
  | 'net.authority.transfer'
  | 'net.recovery.export'
  | 'net.recovery.import'
  | 'net.transport.list'
  | 'net.transport.configure'
  | 'net.routes'
  | 'net.init'
  | 'net.disable'
  | 'net.status'
  | 'net.doctor'
  | 'net.protect'
  | 'net.unlock'
  | 'bridge.invite'
  | 'bridge.join'
  | 'bridge.nodes'
  | 'bridge.revoke'
  | 'bridge.rename'
  | 'bridge.nickname'
  | 'bridge.nicknames'
  | 'bridge.setCaps'
  | 'bridge.setKind'
  | 'bridge.policy'
  | 'bridge.connect'
  | 'bridge.disconnect'
  | 'bridge.allow'
  | 'net.link.make'
  | 'net.link.paste'
  | 'bridge.workOnThreads'
  | 'bridge.editorServer'
/** CLI subcommands that are one daemon method with fixed arguments. */
const BRIDGE_ALIASES: Record<string, NetMethod> = {
  threads: 'bridge.workOnThreads',
  'editor-server': 'bridge.editorServer',
  block: 'bridge.policy',
  unblock: 'bridge.policy',
  limits: 'bridge.policy',
  caps: 'bridge.setCaps',
  kind: 'bridge.setKind',
  link: 'net.link.make',
  paste: 'net.link.paste'
}
export interface NetCliRequest {
  method: NetMethod
  params: Record<string, unknown>
  promptInvite?: boolean
  promptLink?: boolean
  promptPassphrase?: boolean
  recoveryOutput?: string
}
export interface NetCliIO {
  emit(value: unknown, text: string): void
  readInvite?: () => Promise<string>
  readLink?: () => Promise<string>
  readPassphrase?: () => Promise<string>
}
export type NetCliClient = Pick<DaemonClient, 'request'>

class NetCliArgumentError extends Error {
  readonly code = 'bad_request'
}
function invalid(message: string): never {
  throw new NetCliArgumentError(message)
}
function name(value: string | undefined): string {
  if (
    !value ||
    value.trim() !== value ||
    Array.from(value).length > 256 ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    invalid(
      'A name must contain 1–256 characters without control characters or surrounding spaces.'
    )
  return value
}
function stringFlag(args: ParsedArgs, key: string): string | undefined {
  if (!args.flags.has(key)) return undefined
  const value = flagString(args.flags, key)
  if (!value) invalid(`--${key} requires a value.`)
  return value
}
export function parseInviteTtl(value = '10m'): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(value)
  if (!match) invalid('--ttl requires a duration such as 30s, 10m, 1h or 1d.')
  const milliseconds =
    Number(match[1]) * ({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]] ?? 0)
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0 || milliseconds > 7 * 86_400_000)
    invalid('--ttl must be positive and at most 7 days.')
  return milliseconds
}
function invite(value: string): string {
  if (!/^mj1_[A-Za-z0-9_-]+$/.test(value) || value.length > 64 * 1024)
    invalid('Expected a valid mj1_ invite string.')
  return value
}
function connectLink(value: string): string {
  if (!/^ml1_[A-Za-z0-9_-]+$/.test(value) || value.length > 4096)
    invalid('Expected a valid ml1_ connect link.')
  return value
}
function passphrase(value: string): string {
  if (
    !value.length ||
    Buffer.byteLength(value, 'utf8') > 4096 ||
    Buffer.from(value, 'utf8').toString('utf8') !== value
  )
    invalid('A passphrase must contain 1–4096 bytes of valid UTF-8 input.')
  return value
}

/** Read a bounded regular file through its open descriptor; never follow a symlink or print its contents/path. */
function readBoundedFile(path: string, limit: number, privateFile: boolean): string {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.size > limit ||
      (privateFile &&
        ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())))
    )
      invalid('The invitation file must be a private regular file owned by this account.')
    const bytes = Buffer.alloc(limit + 1)
    let used = 0
    while (used <= limit) {
      const count = readSync(fd, bytes, used, bytes.length - used, null)
      if (!count) break
      used += count
    }
    if (used > limit) invalid('The input file exceeds its size limit.')
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, used)
      )
    } finally {
      bytes.fill(0)
    }
  } catch (error) {
    if (error instanceof NetCliArgumentError) throw error
    return invalid('I could not read the bounded input file.')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function validateRecoveryFile(bytes: Buffer): void {
  try {
    const value = JSON.parse(bytes.toString('utf8'))
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).sort().join(',') !== 'ct,nonce,salt,v' ||
      value.v !== 1 ||
      !/^[A-Za-z0-9_-]{43}$/.test(value.salt) ||
      !/^[A-Za-z0-9_-]{16}$/.test(value.nonce) ||
      typeof value.ct !== 'string' ||
      !/^[A-Za-z0-9_-]+$/.test(value.ct) ||
      Buffer.from(value.ct, 'base64url').length < 16
    )
      throw new Error()
  } catch {
    invalid('The recovery file must contain a bounded encrypted backup.')
  }
}

/** Validate every argument before connecting to the daemon or creating keys. */
export function prepareNetCommand(args: ParsedArgs): NetCliRequest {
  if (
    args.globals.provider ||
    args.globals.model ||
    args.globals.apiKey ||
    args.globals.continueSession ||
    args.globals.sessionId ||
    args.globals.print
  )
    invalid('Network commands do not accept chat, provider or API-key overrides.')
  const method = (
    args.command === 'net' && args.subcommand === 'plus' && args.positional[0] === 'login'
      ? `net.plus.login.${args.positional[1] ?? 'begin'}`
      : args.command === 'net' && ['authority', 'recovery', 'plus'].includes(args.subcommand ?? '')
        ? `net.${args.subcommand}.${args.positional[0]}`
        : args.command === 'net' && args.subcommand === 'transports'
          ? 'net.transport.list'
          : args.command === 'net' && args.subcommand === 'transport'
            ? 'net.transport.configure'
            : args.command === 'bridge' && Object.hasOwn(BRIDGE_ALIASES, args.subcommand ?? '')
              ? BRIDGE_ALIASES[args.subcommand!]
              : `${args.command}.${args.subcommand}`
  ) as NetMethod
  const options: Partial<Record<NetMethod, string[]>> = {
    'net.plus.login.begin': ['configuration-file', 'name', 'bind-root'],
    'net.plus.login.finish': [],
    'net.plus.configure': ['configuration-file'],
    'net.plus.renew': [],
    'net.plus.allow': ['ttl', 'revoke'],
    'net.plus.status': [],
    'net.plus.bind': ['configuration-file', 'account-token-file'],
    'net.plus.connect': ['account-token-file'],
    'net.plus.disconnect': [],
    'net.authority.status': [],
    'net.authority.transfer': [],
    'net.recovery.export': ['output'],
    'net.recovery.import': ['file', 'become-authority'],
    'net.transport.list': [],
    'net.transport.configure': ['settings-file', 'disable'],
    'net.routes': [],
    'net.init': ['name', 'listen', 'host', 'port', 'unlock'],
    'net.disable': [],
    'net.status': [],
    'net.doctor': [],
    'net.protect': [],
    'net.unlock': [],
    'bridge.invite': ['ttl', 'name', 'caps'],
    'bridge.join': ['name', 'protect', 'invite-file', 'via'],
    'bridge.nodes': [],
    'bridge.revoke': [],
    'bridge.rename': [],
    'bridge.nickname': ['clear'],
    'bridge.nicknames': [],
    'bridge.setCaps': ['caps'],
    'bridge.setKind': [],
    'bridge.policy': args.subcommand === 'limits' ? ['max-mode', 'terminal', 'editor', 'bots', 'agent-reach', 'work'] : [],
    'bridge.connect': [],
    'bridge.disconnect': [],
    'bridge.allow': [],
    'net.link.make': ['name', 'protect'],
    'net.link.paste': ['name', 'start-over', 'protect', 'link-file'],
    'bridge.workOnThreads': [],
    'bridge.editorServer': []
  }
  const permitted = options[method]
  if (!permitted) invalid('Unknown network command. Use net help or bridge help.')
  const allowed = new Set(['profile', 'mode', ...permitted])
  for (const key of args.flags.keys()) {
    if (!allowed.has(key)) invalid('Unsupported flag for this network command.')
    if (
      [
        'listen',
        'protect',
        'disable',
        'unlock',
        'become-authority',
        'revoke',
        'bind-root',
        'start-over',
        'clear'
      ].includes(key)
    ) {
      if (args.flags.get(key) !== true) invalid('This option is a switch; do not supply a value.')
    } else stringFlag(args, key)
  }
  const count =
    (method.startsWith('net.plus.') &&
      !['net.plus.allow', 'net.plus.login.finish'].includes(method)) ||
    method === 'net.authority.status' ||
    method === 'net.recovery.export' ||
    method === 'net.recovery.import'
      ? 1
      : method === 'net.plus.login.finish'
        ? 3
        : method === 'net.plus.allow' ||
            method === 'net.authority.transfer' ||
            method === 'net.transport.configure'
          ? 2
          : method === 'bridge.rename' || method === 'bridge.setKind'
            ? 2
            : method === 'bridge.revoke' ||
                method === 'bridge.connect' ||
                method === 'bridge.disconnect' ||
                method === 'bridge.allow' ||
                method === 'bridge.setCaps' ||
                method === 'bridge.policy'
              ? 1
              : method === 'bridge.join' ||
                  method === 'bridge.nickname' ||
                  method === 'net.link.paste' ||
                  method === 'bridge.workOnThreads' ||
                  method === 'bridge.editorServer'
                ? undefined
                : 0
  if (count !== undefined && args.positional.length !== count)
    invalid(
      `${method.replace('.', ' ')} requires ${count} positional argument${count === 1 ? '' : 's'}.`
    )
  const params: Record<string, unknown> = {}
  if (method.startsWith('net.plus.')) {
    if (method === 'net.plus.login.finish') return { method, params: { id: args.positional[2] } }
    if (method === 'net.plus.login.begin' || method === 'net.plus.configure') {
      const file = stringFlag(args, 'configuration-file')
      if (!file) invalid('--configuration-file is required.')
      let configuration: unknown
      try {
        configuration = JSON.parse(readBoundedFile(file, 16384, false))
      } catch {
        invalid('The hosted configuration must contain bounded JSON.')
      }
      return {
        method,
        params: {
          configuration,
          ...(method === 'net.plus.login.begin'
            ? {
                deviceName: stringFlag(args, 'name') ?? 'My device',
                bindRoot: args.flags.has('bind-root')
              }
            : {})
        }
      }
    }
    if (method === 'net.plus.allow') {
      if (!isId('node', args.positional[1]))
        invalid('A destination-approved source node is required.')
      return {
        method,
        params: {
          node: args.positional[1],
          ttlMs: parseInviteTtl(stringFlag(args, 'ttl') ?? '1h'),
          revoke: args.flags.has('revoke')
        }
      }
    }
    if (args.positional.length !== 1) invalid('Use net plus status, bind, connect or disconnect.')
    if (['net.plus.bind', 'net.plus.connect'].includes(method)) {
      const file = stringFlag(args, 'account-token-file')
      if (!file) invalid('--account-token-file requires a private account credential file.')
      params.accountToken = readBoundedFile(file, 16384, true).trim()
      if (!params.accountToken || /[\r\n]/.test(String(params.accountToken)))
        invalid('The account credential file must hold one bounded credential.')
    }
    if (method === 'net.plus.bind') {
      const file = stringFlag(args, 'configuration-file')
      if (!file) invalid('--configuration-file is required.')
      try {
        params.configuration = JSON.parse(readBoundedFile(file, 16384, false))
      } catch {
        invalid('The hosted configuration must be a bounded JSON object.')
      }
    }
    return { method, params }
  }
  if (method === 'net.authority.transfer') {
    if (!isId('node', args.positional[1]))
      invalid('Authority transfer requires a valid nod_ node identifier from bridge nodes.')
    return { method, params: { node: args.positional[1] } }
  }
  if (method === 'net.recovery.export') {
    const file = stringFlag(args, 'output')
    if (!file) invalid('--output requires a new private recovery-file path.')
    try {
      lstatSync(file)
      invalid('Recovery export refuses to overwrite an existing file.')
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'))
        throw error
    }
    return { method, params, promptPassphrase: true, recoveryOutput: file }
  }
  if (method === 'net.recovery.import') {
    if (!args.flags.has('become-authority'))
      invalid('Recovery import requires explicit --become-authority selection.')
    const file = stringFlag(args, 'file')
    if (!file) invalid('--file requires a private encrypted recovery file.')
    const bytes = Buffer.from(readBoundedFile(file, 16 * 1024, true))
    validateRecoveryFile(bytes)
    return {
      method,
      params: { file: bytes.toString('base64url'), becomeAuthority: true },
      promptPassphrase: true
    }
  }
  if (method === 'net.transport.configure') {
    if (args.positional[0] !== 'configure' || !/^[a-z][a-z0-9.-]{0,63}$/.test(args.positional[1]))
      invalid('Use net transport configure <id> --settings-file <path>.')
    const file = stringFlag(args, 'settings-file')
    if (!file) invalid('--settings-file is required.')
    let settings: unknown
    try {
      settings = JSON.parse(readBoundedFile(file, 16 * 1024, false))
    } catch {
      invalid('The settings file must contain a bounded UTF-8 JSON object.')
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings))
      invalid('The settings file must contain a JSON object.')
    return {
      method,
      params: {
        id: args.positional[1],
        enabled: !args.flags.has('disable'),
        settings
      }
    }
  }
  if (method === 'net.protect' || method === 'net.unlock')
    return { method, params, promptPassphrase: true }
  if (method === 'net.init') {
    const listen = args.flags.has('listen')
    if (!listen && (args.flags.has('host') || args.flags.has('port')))
      invalid('--host and --port require --listen.')
    if (listen) params.listen = true
    const host = stringFlag(args, 'host')
    if (host !== undefined) {
      if (!isIP(host)) invalid('--host requires an IPv4 or IPv6 address.')
      params.host = host
    }
    const rawPort = stringFlag(args, 'port')
    if (rawPort !== undefined) {
      const port = Number(rawPort)
      if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 0 || port > 65535)
        invalid('--port requires an integer from 0 through 65535.')
      params.port = port
    }
  }
  if (permitted.includes('name')) {
    const requested = stringFlag(args, 'name')
    if (requested !== undefined) params.name = name(requested)
  }
  if (method === 'bridge.invite') {
    params.ttlMs = parseInviteTtl(stringFlag(args, 'ttl'))
    const raw = stringFlag(args, 'caps')
    if (raw !== undefined) {
      const caps = raw.split(',')
      if (
        !caps.length ||
        new Set(caps).size !== caps.length ||
        caps.some((cap) => !NODE_CAPABILITIES.includes(cap as NodeCapability))
      )
        invalid('--caps requires distinct capabilities: read, chat, write, terminal, settings.')
      params.caps = caps
    }
  }
  if (method === 'bridge.join') {
    if (args.positional.length > 1) invalid('bridge join accepts at most one invite argument.')
    const file = stringFlag(args, 'invite-file')
    if (file && args.positional.length) invalid('Choose one invitation input.')
    if (file) params.invite = invite(readBoundedFile(file, 64 * 1024, true).trim())
    else if (args.positional.length) params.invite = invite(args.positional[0])
    const via = stringFlag(args, 'via')
    if (via !== undefined) {
      if (!isJoinVia(via)) invalid('--via requires ws://127.0.0.1:<port>/mousse-net.')
      params.via = via
    }
    const promptPassphrase = args.flags.has('protect')
    return {
      method,
      params,
      ...(params.invite === undefined ? { promptInvite: true } : {}),
      ...(promptPassphrase ? { promptPassphrase: true } : {})
    }
  }
  if (method === 'net.link.make')
    return { method, params, ...(args.flags.has('protect') ? { promptPassphrase: true } : {}) }
  if (method === 'net.link.paste') {
    if (args.positional.length > 1) invalid('bridge paste accepts at most one link argument.')
    const file = stringFlag(args, 'link-file')
    if (file && args.positional.length) invalid('Choose one link input.')
    if (file) params.link = connectLink(readBoundedFile(file, 4096, true).trim())
    else if (args.positional.length) params.link = connectLink(args.positional[0])
    if (args.flags.has('start-over')) params.startOver = true
    return {
      method,
      params,
      ...(params.link === undefined ? { promptLink: true } : {}),
      ...(args.flags.has('protect') ? { promptPassphrase: true } : {})
    }
  }
  if (
    method === 'bridge.revoke' ||
    method === 'bridge.rename' ||
    method === 'bridge.connect' ||
    method === 'bridge.disconnect' ||
    method === 'bridge.allow'
  ) {
    const node = args.positional[0]
    if (!isId('node', node))
      invalid(
        `bridge ${args.subcommand} requires a valid nod_ node identifier from bridge nodes.`
      )
    params.node = node
    if (method === 'bridge.rename') params.name = name(args.positional[1])
  }
  if (method === 'bridge.nickname') {
    const [node, nickname, extra] = args.positional
    if (node !== 'self' && !isId('node', node))
      invalid('bridge nickname requires a nod_ node identifier from bridge nodes, or self for this computer.')
    const clear = args.flags.has('clear')
    if (extra !== undefined || (clear ? nickname !== undefined : nickname === undefined))
      invalid('bridge nickname takes a name, or --clear to show the device under its own name again.')
    params.node = node
    params.name = clear ? null : name(nickname)
  }
  if (method === 'bridge.workOnThreads') {
    const [setting, extra] = args.positional
    if (extra !== undefined || (setting !== undefined && setting !== 'on' && setting !== 'off'))
      invalid('bridge threads takes on or off, or nothing to show the setting.')
    if (setting !== undefined) params.enabled = setting === 'on'
  }
  if (method === 'bridge.editorServer') {
    const [setting, extra] = args.positional
    if (
      extra !== undefined ||
      (setting !== undefined && setting !== 'system' && setting !== 'mousse')
    )
      invalid('bridge editor-server takes system or mousse, or nothing to show the setting.')
    if (setting !== undefined) params.system = setting === 'system'
  }
  if (method === 'bridge.setCaps' || method === 'bridge.setKind' || method === 'bridge.policy') {
    const node = args.positional[0]
    if (!isId('node', node)) invalid('A valid nod_ node identifier from bridge nodes is required.')
    params.node = node
    if (method === 'bridge.setKind') {
      const kind = args.positional[1]
      if (kind !== 'computer' && kind !== 'phone')
        invalid('bridge kind requires computer or phone.')
      params.kind = kind
    } else if (method === 'bridge.setCaps') {
      const raw = stringFlag(args, 'caps')
      if (raw === undefined) invalid('bridge caps requires --caps read,chat,write,...')
      const caps = raw.split(',')
      if (
        new Set(caps).size !== caps.length ||
        caps.some((cap) => !NODE_CAPABILITIES.includes(cap as NodeCapability))
      )
        invalid('--caps requires distinct capabilities: read, chat, write, terminal, settings.')
      params.caps = caps
    } else if (args.subcommand === 'block') params.blocked = true
    else if (args.subcommand === 'unblock') params.blocked = false
    else {
      const mode = stringFlag(args, 'max-mode'),
        terminal = stringFlag(args, 'terminal'),
        editor = stringFlag(args, 'editor'),
        bots = stringFlag(args, 'bots'),
        reach = stringFlag(args, 'agent-reach'),
        work = stringFlag(args, 'work')
      if (
        mode === undefined &&
        terminal === undefined &&
        editor === undefined &&
        bots === undefined &&
        reach === undefined &&
        work === undefined
      )
        invalid(
          'bridge limits requires --max-mode ask|accept_edits|auto|full, --terminal on|off, --editor on|off, --bots off|use|full, --agent-reach none|launched|all and/or --work on|off.'
        )
      if (mode !== undefined) {
        if (!isPermissionMode(mode)) invalid('--max-mode requires ask, accept_edits, auto or full.')
        params.maxPermissionMode = mode
      }
      if (terminal !== undefined) {
        if (terminal !== 'on' && terminal !== 'off') invalid('--terminal requires on or off.')
        params.terminal = terminal === 'on'
      }
      if (editor !== undefined) {
        if (editor !== 'on' && editor !== 'off') invalid('--editor requires on or off.')
        params.editor = editor === 'on'
      }
      if (bots !== undefined) {
        if (!isBotLevel(bots)) invalid('--bots requires off, use or full.')
        params.bots = bots
      }
      if (reach !== undefined) {
        if (!isAgentReach(reach)) invalid('--agent-reach requires none, launched or all.')
        params.agentReach = reach
      }
      if (work !== undefined) {
        if (work !== 'on' && work !== 'off') invalid('--work requires on or off.')
        params.work = work === 'on'
      }
    }
  }
  return {
    method,
    params,
    ...(method === 'net.init' && args.flags.has('unlock') ? { promptPassphrase: true } : {})
  }
}

/** Defense in depth for daemon diagnostics. Bearers and credential fields never print. */
export function publicNetOutput(value: unknown): unknown {
  if (typeof value === 'string')
    return value
      .replace(/\b(?:mj1|sj1|ml1)_[A-Za-z0-9_-]+/g, '[redacted]')
      .replace(/(https?:\/\/)[^/\s@]+@/g, '$1[redacted]@')
  if (Array.isArray(value)) return value.map(publicNetOutput)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) =>
            !/(?:token|ticket|authorization|proof|passphrase|password|secret|privatekey|sealed|messageText|invite)(?:key)?$/i.test(
              key
            )
        )
        .map(([key, child]) => [key, publicNetOutput(child)])
    )
  return value
}

export async function executeNetCommand(
  request: NetCliRequest,
  client: NetCliClient,
  io: NetCliIO
): Promise<number> {
  const params = { ...request.params }
  if (request.promptInvite) {
    if (!io.readInvite) invalid('A no-echo invite input is required.')
    params.invite = invite((await io.readInvite()).trim())
  }
  if (request.promptLink) {
    if (!io.readLink) invalid('A no-echo link input is required.')
    params.link = connectLink((await io.readLink()).trim())
  }
  if (request.promptPassphrase) {
    if (!io.readPassphrase) invalid('A no-echo passphrase input is required.')
    params.passphrase = passphrase(await io.readPassphrase())
  }
  const result = await client.request<unknown>(request.method, params)
  if (request.method === 'net.recovery.export') {
    const response = result as { file?: unknown }
    if (
      !request.recoveryOutput ||
      typeof response?.file !== 'string' ||
      response.file.length > 22000 ||
      !/^[A-Za-z0-9_-]+$/.test(response.file)
    )
      throw new Error('Invalid recovery export response')
    const bytes = Buffer.from(response.file, 'base64url')
    if (bytes.length > 16 * 1024 || bytes.toString('base64url') !== response.file)
      throw new Error('Invalid recovery export response')
    validateRecoveryFile(bytes)
    let fd: number | undefined
    try {
      fd = openSync(
        request.recoveryOutput,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600
      )
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } catch {
      if (fd !== undefined) {
        try {
          unlinkSync(request.recoveryOutput)
        } catch {
          // Best effort: the error below already says the recovery file was not created.
        }
      }
      invalid('I could not create the new private recovery file.')
    } finally {
      if (fd !== undefined) closeSync(fd)
      bytes.fill(0)
    }
    io.emit({ file: request.recoveryOutput }, `Encrypted recovery file: ${request.recoveryOutput}`)
  } else if (request.method === 'bridge.invite') {
    const response = result as {
      invite?: unknown
      inviteId?: unknown
      expiresAt?: unknown
    }
    if (
      !response ||
      typeof response.invite !== 'string' ||
      typeof response.inviteId !== 'string' ||
      typeof response.expiresAt !== 'number'
    )
      throw new Error('Invalid invite response')
    const output = {
      invite: invite(response.invite),
      inviteId: response.inviteId,
      expiresAt: response.expiresAt
    }
    io.emit(
      output,
      `mousse-cli bridge join ${output.invite}\nExpires: ${new Date(output.expiresAt).toISOString()}`
    )
  } else if (request.method === 'net.link.make') {
    const response = result as {
      link?: unknown
      add?: unknown
      created?: unknown
      expiresAt?: unknown
      reachable?: unknown
      keeper?: unknown
    }
    if (
      !response ||
      typeof response.link !== 'string' ||
      typeof response.add !== 'boolean' ||
      typeof response.expiresAt !== 'number'
    )
      throw new Error('Invalid link response')
    const output = {
      link: connectLink(response.link),
      add: response.add,
      created: response.created === true,
      expiresAt: response.expiresAt,
      reachable: response.reachable !== false,
      ...(typeof response.keeper === 'string' ? { keeper: response.keeper } : {})
    }
    io.emit(
      output,
      [
        ...(output.created
          ? ['This computer will keep the others connected. Pick the one that is usually on.']
          : []),
        output.add
          ? 'Paste on the computer to add:'
          : `Connects a device already in the list. To add a computer, make the link on ${output.keeper ?? 'the computer that keeps the list'}.`,
        `mousse-cli bridge paste ${output.link}`,
        `Expires: ${new Date(output.expiresAt).toISOString()}`,
        ...(output.reachable
          ? []
          : ['Only this computer can reach this link. Allow Mousse through the firewall, or turn on Tailscale or SSH.'])
      ].join('\n')
    )
  } else {
    const output = publicNetOutput(result)
    io.emit(output, JSON.stringify(output, null, 2))
  }
  return 0
}

/** Why a connect link could not be made or used, in the words the Devices page uses. */
const LINK_REASONS: Record<string, string> = {
  start_over:
    'This computer is set up alone. Run bridge paste again with --start-over, or make the link here instead.',
  connect_only:
    'This link only connects devices already in the list. Make the link on the computer that keeps the list.',
  own_link: 'This link was made on this computer. Paste it on the other one.',
  other_list:
    'This computer is in another list. Two lists can’t be merged; start over on one of them first.',
  live_devices:
    'This computer keeps other devices connected. Make the link here and paste it on the other computer.',
  mousse_id: 'This computer is signed in to Mousse ID. Sign out to start over.',
  space_host: 'This computer hosts a Space, so it can’t start over.',
  stale: 'This link was used or replaced. Make a new link.',
  link_unreachable:
    'The computer that made the link didn’t answer. Allow Mousse through its firewall, or connect both computers with Tailscale or SSH.',
  no_listener:
    'No other computer can reach this one. Allow Mousse through the firewall, or turn on Tailscale or SSH.',
  passphrase: 'The system keychain refused. Run again with --protect to choose a passphrase.'
}
export function netCliFailure(
  error: unknown,
  method?: NetMethod
): {
  code: NetErrorCode
  error: string
  exitCode: number
} {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  if (error instanceof NetCliArgumentError)
    return { code: 'bad_request', error: error.message, exitCode: 2 }
  if (code === 'profile_not_found')
    return {
      code: 'bad_request',
      error: 'The selected profile does not exist. Choose an existing profile with --profile.',
      exitCode: 2
    }
  if (code === 'profile_archived')
    return {
      code: 'bad_request',
      error:
        'The selected profile is archived. Restore it or choose an active profile with --profile.',
      exitCode: 2
    }
  const localCodes: Record<string, NetErrorCode> = {
    invalid_params: 'bad_request',
    unknown_field: 'bad_request',
    profile_mismatch: 'bad_request',
    invalid_profile_binding: 'bad_request',
    profile_binding_required: 'bad_request',
    params_too_large: 'too_large'
  }
  const safeCode = isNetErrorCode(code)
    ? code
    : typeof code === 'string' && Object.hasOwn(localCodes, code)
      ? localCodes[code]
      : 'internal'
  const reason =
    error && typeof error === 'object'
      ? (error as { details?: { reason?: unknown } }).details?.reason
      : undefined
  return {
    code: safeCode,
    error:
      (method === 'net.link.make' || method === 'net.link.paste') &&
      typeof reason === 'string' &&
      Object.hasOwn(LINK_REASONS, reason)
        ? LINK_REASONS[reason]
        : NET_ERRORS[safeCode].message,
    exitCode: safeCode === 'cancelled' ? 130 : safeCode === 'bad_request' ? 2 : 1
  }
}

export interface InviteInput extends NodeJS.ReadableStream {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (raw: boolean) => unknown
}
/** No readline echo, and restore terminal state on completion, cancellation or EOF. */
export function readSecret(
  options: { prompt: string; maxBytes: number; trim?: boolean },
  input: InviteInput = process.stdin,
  output: Pick<NodeJS.WritableStream, 'write'> = process.stderr
): Promise<string> {
  if (
    !Number.isSafeInteger(options.maxBytes) ||
    options.maxBytes <= 0 ||
    options.maxBytes > 64 * 1024
  )
    return Promise.reject(new NetCliArgumentError('Invalid secret input size limit.'))
  if (input.isTTY && !input.setRawMode)
    return Promise.reject(
      new NetCliArgumentError(
        'This terminal cannot disable echo. Pipe the secret into the command instead.'
      )
    )
  return new Promise((resolve, reject) => {
    const bytes = Buffer.alloc(options.maxBytes)
    let length = 0
    let finished = false
    const raw = input.isRaw ?? false
    const finish = (error?: Error) => {
      if (finished) return
      finished = true
      input.removeListener('data', data)
      input.removeListener('end', end)
      input.removeListener('error', failed)
      process.removeListener('SIGINT', interrupted)
      if (input.isTTY) {
        try {
          input.setRawMode?.(raw)
          output.write('\n')
        } catch {
          error ??= new NetCliArgumentError('I could not restore the terminal input mode.')
        }
      }
      input.pause()
      if (error) reject(error)
      else {
        try {
          const value = new TextDecoder('utf-8', {
            fatal: true,
            ignoreBOM: true
          }).decode(bytes.subarray(0, length))
          resolve(options.trim ? value.trim() : value)
        } catch {
          reject(new NetCliArgumentError('Secret input must contain valid UTF-8.'))
        }
      }
    }
    const end = () => finish()
    const failed = (error: Error) => finish(error)
    const interrupted = () => finish(Object.assign(new Error(), { code: 'cancelled' }))
    const data = (chunk: Buffer | string) => {
      for (const byte of Buffer.from(chunk)) {
        if (input.isTTY && byte === 3) {
          finish(Object.assign(new Error(), { code: 'cancelled' }))
          return
        }
        if (input.isTTY && (byte === 10 || byte === 13 || byte === 4)) {
          finish()
          return
        }
        if (input.isTTY && (byte === 127 || byte === 8)) {
          if (length) {
            length--
            while (length > 0 && (bytes[length] & 0xc0) === 0x80) length--
          }
          continue
        }
        if (length >= bytes.length) {
          finish(new NetCliArgumentError('Secret input exceeds the size limit.'))
          return
        }
        bytes[length++] = byte
      }
    }
    input.on('data', data)
    input.once('end', end)
    input.once('error', failed)
    process.once('SIGINT', interrupted)
    if (input.isTTY) {
      try {
        input.setRawMode?.(true)
        output.write(options.prompt)
      } catch {
        finish(
          new NetCliArgumentError(
            'This terminal cannot disable echo. Pipe the secret into the command instead.'
          )
        )
        return
      }
    }
    input.resume()
  })
}

export function readInviteSecret(
  input: InviteInput = process.stdin,
  output: Pick<NodeJS.WritableStream, 'write'> = process.stderr
): Promise<string> {
  return readSecret(
    { prompt: 'Invite (input hidden): ', maxBytes: 64 * 1024, trim: true },
    input,
    output
  )
}
export function readLinkSecret(
  input: InviteInput = process.stdin,
  output: Pick<NodeJS.WritableStream, 'write'> = process.stderr
): Promise<string> {
  return readSecret({ prompt: 'Link (input hidden): ', maxBytes: 4096, trim: true }, input, output)
}
export function readPassphraseSecret(
  input: InviteInput = process.stdin,
  output: Pick<NodeJS.WritableStream, 'write'> = process.stderr
): Promise<string> {
  return readSecret({ prompt: 'Passphrase (input hidden): ', maxBytes: 4096 }, input, output)
}

export async function runNet(args: ParsedArgs): Promise<void> {
  if (!args.subcommand || args.subcommand === 'help' || args.globals.help) {
    process.stdout.write(args.command === 'bridge' ? BRIDGE_HELP : NET_HELP)
    return
  }
  let client: DaemonClient | undefined,
    method: NetMethod | undefined
  try {
    const request = prepareNetCommand(args)
    method = request.method
    if (
      (request.promptInvite || request.promptLink) &&
      request.promptPassphrase &&
      !process.stdin.isTTY
    )
      invalid(
        'Piped --protect input requires a file or an argument for the invite or link; stdin carries only the passphrase.'
      )
    // Read the bearer before daemon auto-start, so invalid input has no side effects.
    if (request.promptInvite) {
      request.params.invite = invite(await readInviteSecret())
      request.promptInvite = false
    }
    if (request.promptLink) {
      request.params.link = connectLink(await readLinkSecret())
      request.promptLink = false
    }
    if (request.promptPassphrase) {
      request.params.passphrase = passphrase(await readPassphraseSecret())
      request.promptPassphrase = false
    }
    client = await connectDaemonClient({
      homeDir: args.globals.homeDir || undefined,
      requestTimeoutMs: 60_000
    })
    if (args.globals.profile)
      await client.request('profiles.bind', { profile: args.globals.profile })
    else {
      const status = await client.request<{ defaultProfileId: string }>('profiles.status')
      await client.request('profiles.bind', {
        profile: status.defaultProfileId
      })
    }
    process.exitCode = await executeNetCommand(request, client, {
      emit: (value, text) => writeOutput(args.globals.mode, value, () => text)
    })
  } catch (error) {
    const failure = netCliFailure(error, method)
    process.stderr.write(
      args.globals.mode === 'json'
        ? `${JSON.stringify({ code: failure.code, error: failure.error })}\n`
        : `Error [${failure.code}]: ${failure.error}\n`
    )
    process.exitCode = failure.exitCode
  } finally {
    await client?.close()
  }
}

export const runBridge = runNet
