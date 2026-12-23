import { isRunning } from '../../shared/bridge/workRunning'
import { AppError } from '../../shared/errors'
import { NET_LOCAL_CAPABILITY } from '../../shared/net/local'
import { isId, NET_ERRORS, NetError, type NodeId } from '../../shared/net'
import { isAccessPresetId, type AccessPresetFields } from '../../shared/net/accessPresets'
import { isAgentReach } from '../../shared/net/local'
import { isPermissionMode } from '../../shared/permissionMode'
import {
  DEVICE_WAYS,
  DIRECT_ADDRESS_MAX,
  isDeviceWay,
  isNetEngineWay,
  NET_ENGINE_LOCAL_METHODS,
  NET_ENGINE_WAYS,
  type NetEngineLocalMethod
} from '../../shared/netEngine/local'
import type { DevicePolicyChange, DeviceRemoval } from '../bridge/routed/deviceRuns'
import { DomainRpcError, type DomainHandlerRegistry } from '../protocol/domainRegistry'
import type { NetEngineService } from './NetEngineService'
import { isPlusPhoto, isPlusPictureId } from './plus'
import type { SshRemote } from './ssh/remote'
import { KEYS } from '../../shared/bridge/refDeclarations'

/** What each takes `running` for: the person's answer about threads the change would leave running (`Running`). */
const RUNNING_METHODS: ReadonlySet<NetEngineLocalMethod> = new Set([
  'netEngine.remove',
  'netEngine.access.answer',
  'netEngine.access.let',
  'netEngine.access.lower'
])

/** The string fields each method needs. */
const NEEDS: Partial<Record<NetEngineLocalMethod, string[]>> = {
  'netEngine.invite.cancel': ['invitation'],
  'netEngine.approve': ['request'],
  'netEngine.join': ['ticket'],
  'netEngine.join.code': ['invitation', 'code'],
  'netEngine.plus.code': ['code'],
  'netEngine.plus.setPicture': ['id'],
  'netEngine.plus.setPhoto': ['data'],
  'netEngine.plus.checkUsername': ['username'],
  'netEngine.plus.setUsername': ['username'],
  'netEngine.retry': ['node'],
  'netEngine.route.choose': ['node', 'key'],
  'netEngine.remove': ['node'],
  'netEngine.address.add': ['node', 'address'],
  'netEngine.removeEverywhere.plan': ['node'],
  'netEngine.removeEverywhere.answer': ['identity', 'host'],
  'netEngine.route.remove': ['node', 'destination'],
  'netEngine.way.set': ['node'],
  'netEngine.ended.dismiss': ['node'],
  'netEngine.accessNotice.dismiss': ['node'],
  'netEngine.address.use': ['node'],
  'netEngine.join.preview': ['ticket'],
  'netEngine.join.check': ['ticket'],
  'netEngine.join.probe': ['ticket'],
  'netEngine.join.probe.cancel': ['ticket'],
  'netEngine.routes.test': ['route'],
  'netEngine.routes.removeTunnel': ['route'],
  'netEngine.ssh.resolve': ['target'],
  'netEngine.ssh.probe': ['routeId'],
  'netEngine.ssh.trust': ['routeId', 'sha256'],
  'netEngine.ssh.profiles': ['routeId'],
  'netEngine.ssh.connect': ['routeId', 'target', 'host'],
  'netEngine.relay.enroll': ['link'],
  'netEngine.relay.remove': ['relay'],
  'netEngine.relay.rotate': ['relay'],
  'netEngine.relay.allow': ['node', 'destination'],
  'netEngine.relay.disallow': ['node', 'destination'],
  'netEngine.relay.dismiss': ['node', 'destination'],
  'netEngine.access.ask': ['node'],
  'netEngine.access.cancel': ['node'],
  'netEngine.access.lower': ['node'],
  'netEngine.access.answer': ['node', 'request'],
  'netEngine.access.let': ['node'],
  'netEngine.versionNotice.claim': ['node'],
  'netEngine.accountPhoneNotice.claim': ['id'],
  'netEngine.account.answer': ['request', 'choice'],
  'netEngine.account.reopen': ['request'],
  'netEngine.account.unblock': ['id'],
  'netEngine.invite.code': ['invitation'],
  'netEngine.join.direct': ['address', 'code'],
  'netEngine.join.direct.cancel': ['join'],
  'netEngine.join.direct.dismiss': ['join']
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= 64 && value.every((item) => typeof item === 'string')

/** Up to 63 memberships (hex), as an account approval names its computers (account trust §16). */
const hexList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= 63 && value.every((item) => typeof item === 'string' && /^[0-9a-f]{32}$/i.test(item))

/** Allow's access level: every field a preset sets, each of its type, and nothing else. */
function accessFields(value: unknown): value is AccessPresetFields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const fields = value as Record<string, unknown>
  const keys: Array<keyof AccessPresetFields> = ['work', 'terminal', 'editor', 'maxPermissionMode', 'agentReach']
  return (
    Object.keys(fields).every((key) => (keys as string[]).includes(key)) &&
    typeof fields.work === 'boolean' &&
    typeof fields.terminal === 'boolean' &&
    typeof fields.editor === 'boolean' &&
    isPermissionMode(fields.maxPermissionMode) &&
    isAgentReach(fields.agentReach)
  )
}

/** `netEngine.routes.config`: only Reach's fields, each of its type. */
function reach(fields: Record<string, unknown>): void {
  const bad = (field: string) => new DomainRpcError('bad_request', `netEngine.routes.config: bad ${field}`)
  for (const key of Object.keys(fields))
    if (!['lan', 'tailnet', 'public', 'forwardTo', 'tunnels', 'port'].includes(key)) throw bad(key)
  for (const key of ['lan', 'tailnet'])
    if (fields[key] !== undefined && typeof fields[key] !== 'boolean') throw bad(key)
  for (const key of ['public', 'tunnels'])
    if (fields[key] !== undefined && !strings(fields[key])) throw bad(key)
  if (fields.forwardTo !== undefined && typeof fields.forwardTo !== 'string') throw bad('forwardTo')
  if (fields.port !== undefined && typeof fields.port !== 'number') throw bad('port')
}

/** Every method takes an object, with the string fields it needs (`approve` takes `yes`, `loginStart` `start`). */
function validate(method: NetEngineLocalMethod, params: unknown): Record<string, unknown> {
  const value = params ?? {}
  if (typeof value !== 'object' || Array.isArray(value))
    throw new DomainRpcError('bad_request', `${method} takes an object`)
  const fields = value as Record<string, unknown>
  for (const field of NEEDS[method] ?? [])
    if (typeof fields[field] !== 'string' || !fields[field])
      throw new DomainRpcError('bad_request', `${method} needs ${field}`)
  if (
    (method === 'netEngine.approve' || method === 'netEngine.removeEverywhere.answer') &&
    typeof fields.yes !== 'boolean'
  )
    throw new DomainRpcError('bad_request', `${method} needs yes`)
  if (method === 'netEngine.removeEverywhere.answer' && !Number.isSafeInteger(fields.grant))
    throw new DomainRpcError('bad_request', `${method} needs grant`)
  if (RUNNING_METHODS.has(method) && fields.running !== undefined && !isRunning(fields.running))
    throw new DomainRpcError('bad_request', `${method} takes running as ask, or the answer to it`)
  if (method === 'netEngine.remove' && fields.hosts !== undefined) {
    const hosts = fields.hosts
    const ok =
      Array.isArray(hosts) &&
      hosts.length > 0 &&
      hosts.every(
        (h) =>
          h &&
          typeof h === 'object' &&
          typeof (h as Record<string, unknown>).host === 'string' &&
          Number.isSafeInteger((h as Record<string, unknown>).grant)
      )
    if (!ok) throw new DomainRpcError('bad_request', `${method} takes hosts [{host, grant}]`)
  }
  if (method === 'netEngine.enable' && fields.leaveBridge !== undefined && typeof fields.leaveBridge !== 'boolean')
    throw new DomainRpcError('bad_request', `${method} takes leaveBridge as true or false`)
  if (method === 'netEngine.loginStart' && typeof fields.start !== 'boolean')
    throw new DomainRpcError('bad_request', `${method} needs start`)
  if (method === 'netEngine.plusAddress' && (typeof fields.address !== 'string' || fields.address.length > 2048))
    throw new DomainRpcError('bad_request', `${method} takes address as text (empty clears it)`)
  if (method === 'netEngine.plus.code' && String(fields.code).length > 64)
    throw new DomainRpcError('bad_request', `${method}: code too long`)
  if (method === 'netEngine.plus.setPicture' && !isPlusPictureId(fields.id))
    throw new DomainRpcError('bad_request', `${method} takes id, a default picture's id`)
  if (method === 'netEngine.plus.setPhoto' && !isPlusPhoto(fields.data))
    throw new DomainRpcError('bad_request', `${method} takes data, a picture in base64`)
  if (
    (method === 'netEngine.plus.checkUsername' || method === 'netEngine.plus.setUsername') &&
    String(fields.username).length > 64
  )
    throw new DomainRpcError('bad_request', `${method}: username too long`)
  if (method === 'netEngine.workOnThreads' && typeof fields.enabled !== 'boolean')
    throw new DomainRpcError('bad_request', `${method} needs enabled`)
  if (method === 'netEngine.invite' && fields.kind !== undefined && fields.kind !== 'link' && fields.kind !== 'direct')
    throw new DomainRpcError('bad_request', `${method} takes kind "link", "direct" or none`)
  // Pair with IP: one way, the local network or the tailnet; the level is picked in Allow.
  if (method === 'netEngine.invite' && fields.kind === 'direct' && fields.way !== 'lan' && fields.way !== 'tailnet')
    throw new DomainRpcError('bad_request', `${method} with kind "direct" takes way "lan" or "tailnet"`)
  if (
    method === 'netEngine.join.direct' &&
    (String(fields.address).length > DIRECT_ADDRESS_MAX || String(fields.code).length > 64)
  )
    throw new DomainRpcError('bad_request', `${method}: address or code too long`)
  // Every invitation names the one way its device comes in by to pair.
  if (method === 'netEngine.invite' && !isNetEngineWay(fields.way))
    throw new DomainRpcError('bad_request', `${method} needs way, one of ${NET_ENGINE_WAYS.join(', ')}`)
  if (method === 'netEngine.way.set' && !isDeviceWay(fields.way))
    throw new DomainRpcError('bad_request', `${method} needs way, one of ${DEVICE_WAYS.join(', ')}`)
  if (method === 'netEngine.way.set' && typeof fields.on !== 'boolean')
    throw new DomainRpcError('bad_request', `${method} needs on`)
  if (method === 'netEngine.way.set' && fields.force !== undefined && typeof fields.force !== 'boolean')
    throw new DomainRpcError('bad_request', `${method} takes force as true or false`)
  if (method === 'netEngine.invite' && fields.access !== undefined && (fields.kind !== 'link' || !accessFields(fields.access)))
    throw new DomainRpcError('bad_request', `${method} takes access, as a preset's fields, with kind "link"`)
  if (method === 'netEngine.approve' && fields.access !== undefined && !accessFields(fields.access))
    throw new DomainRpcError('bad_request', `${method} takes access as a preset's fields`)
  if (method === 'netEngine.account.answer' && !['allow', 'not_now', 'block'].includes(String(fields.choice)))
    throw new DomainRpcError('bad_request', `${method} takes choice allow, not_now or block`)
  // An account phone is let in at the level the owner saw: Allow always names it.
  if (method === 'netEngine.account.answer' && fields.choice === 'allow' && !accessFields(fields.access))
    throw new DomainRpcError('bad_request', `${method} needs access as a preset's fields with allow`)
  // "Also allow on": the other computers' memberships (hex), only with allow, at most the 63 an approval names.
  if (
    method === 'netEngine.account.answer' &&
    fields.computers !== undefined &&
    (fields.choice !== 'allow' || !hexList(fields.computers))
  )
    throw new DomainRpcError('bad_request', `${method} takes computers, a list of memberships, with allow`)
  if (method === 'netEngine.access.ask' && !isAccessPresetId(fields.level))
    throw new DomainRpcError('bad_request', `${method} takes level view, work or full`)
  if (method === 'netEngine.access.lower' && fields.level !== 'none' && (!isAccessPresetId(fields.level) || fields.level === 'full'))
    throw new DomainRpcError('bad_request', `${method} takes level none, view or work`)
  if (method === 'netEngine.account.acceptShared' && typeof fields.on !== 'boolean')
    throw new DomainRpcError('bad_request', `${method} needs on`)
  if (method === 'netEngine.access.answer' && typeof fields.yes !== 'boolean')
    throw new DomainRpcError('bad_request', `${method} needs yes`)
  // Letting a computer in always names its level: nothing is let in under a default the owner did not see.
  if (
    (method === 'netEngine.access.let' || (method === 'netEngine.access.answer' && fields.yes === true)) &&
    !accessFields(fields.access)
  )
    throw new DomainRpcError('bad_request', `${method} needs access as a preset's fields`)
  if (method === 'netEngine.join' && fields.share !== undefined && !strings(fields.share))
    throw new DomainRpcError('bad_request', `${method} takes share as a list of addresses`)
  if (method === 'netEngine.join' && fields.back !== undefined && typeof fields.back !== 'boolean')
    throw new DomainRpcError('bad_request', `${method} takes back as true or false`)
  if (
    method === 'netEngine.remove' &&
    fields.direction !== undefined &&
    fields.direction !== 'in' &&
    fields.direction !== 'out'
  )
    throw new DomainRpcError('bad_request', `${method} takes direction "in" or "out"`)
  if (
    (method === 'netEngine.join' ||
      method === 'netEngine.join.check' ||
      method === 'netEngine.join.probe') &&
    fields.arrival !== undefined &&
    fields.arrival !== 'scan' &&
    fields.arrival !== 'link'
  )
    throw new DomainRpcError('bad_request', `${method} takes arrival "scan" or "link"`)
  if (
    (method === 'netEngine.join' ||
      method === 'netEngine.join.check' ||
      method === 'netEngine.join.probe') &&
    fields.confirmed !== undefined &&
    (fields.arrival !== 'link' || typeof fields.confirmed !== 'string' || !/^[0-9a-f]{16}$/i.test(fields.confirmed.replace(/[\s-]/g, '')))
  )
    throw new DomainRpcError('bad_request', `${method} takes confirmed as a short device id, with arrival "link"`)
  if (method === 'netEngine.routes.config') reach(fields)
  if (method === 'netEngine.relay.rotate' && fields.cancel !== undefined && typeof fields.cancel !== 'boolean')
    throw new DomainRpcError('bad_request', `${method} takes cancel as true or false`)
  if (method === 'netEngine.ssh.connect' && !text(fields.selector) === !text(fields.newLabel))
    throw new DomainRpcError('bad_request', `${method} needs selector or newLabel, one of them`)
  return fields
}

/** Connect's profile: the one picked, or the new one named (`validate` made sure there is exactly one). */
function sshProfileChoice(
  fields: Record<string, unknown>
): { selector: string } | { newLabel: string } {
  const selector = text(fields.selector)
  return selector ? { selector } : { newLabel: text(fields.newLabel)! }
}

/**
 * The new networking's local methods (`NET_ENGINE_LOCAL_METHODS`), for this computer's windows only: a paired
 * computer's calls go through the engine dispatcher, which allows only `ENGINE_OWNER_METHODS`.
 */
export function registerNetEngineMethods(
  registry: DomainHandlerRegistry,
  forProfile: (id: string) => NetEngineService | Promise<NetEngineService>,
  /** Carries out a removal the way the person answered about the threads the device runs here (`removeDevice`). */
  removal: (id: string, removal: DeviceRemoval) => Promise<void> = (_id, { remove }) => remove(() => undefined).then(() => undefined),
  /** Sets what a device may do here, the way the person answered about the threads it runs here (`setDevicePolicy`). */
  policy: (id: string, change: DevicePolicyChange) => Promise<unknown> = async (id, { node, change }) => (await forProfile(id)).setPolicy(node, change)
): void {
  for (const method of NET_ENGINE_LOCAL_METHODS)
    registry.register({
      method, refs: KEYS,
      scope: 'profile',
      capability: NET_LOCAL_CAPABILITY,
      requiredCapabilities: [NET_LOCAL_CAPABILITY],
      validate: (params) => validate(method, params),
      async handle(context, params, binding) {
        const engine = await forProfile(binding!.profileId)
        const p = params as Record<string, any>
        const save = (access: AccessPresetFields): Promise<void> =>
          policy(binding!.profileId, { node: p.node, change: { ...access, blocked: false }, running: p.running }).then(() => undefined)
        try {
          switch (method) {
            case 'netEngine.status':
              return engine.status()
            case 'netEngine.enable':
              // `leaveBridge`: turned on to create a Group, which needs only the engine: the old Bridge stays as it is.
              await engine.switchOn({ leaveBridge: p.leaveBridge === true })
              return engine.status()
            case 'netEngine.disable':
              await engine.disable()
              return engine.status()
            case 'netEngine.invite': {
              await engine.tellName()
              // An invitation stays open after the window that made it closes, until it is used, expires or is
              // revoked: Active invites lists it (without its link or code) and offers Copy and Revoke.
              if (p.kind === 'direct') return await engine.pairing().inviteDirect(p.way)
              return await engine
                .pairing()
                .invite(engine.ownName(), p.kind === 'link' ? 'link' : undefined, p.way, p.access)
            }
            case 'netEngine.invite.cancel':
              // Revoke: Cancel in a dialog, or Revoke in Active invites.
              await engine.pairing().cancelInvite(p.invitation)
              return engine.status()
            case 'netEngine.invite.code': {
              // Copy, for this computer's windows only: an open link's text, or a Pair with IP code (never in the
              // status). `code` is null when there is none to give.
              const share = engine.pairing().inviteShare(p.invitation)
              return { code: share.code ?? null, ...(share.uri ? { uri: share.uri } : {}) }
            }
            case 'netEngine.approve':
              await engine.tellName()
              await engine.pairing().approve(p.request, p.yes, p.access)
              return engine.status()
            case 'netEngine.join': {
              const row = await engine.join(
                p.ticket,
                p.share ?? [],
                p.arrival === 'link' ? 'link' : undefined,
                p.back !== false,
                p.confirmed
              )
              return { node: row.localId, status: engine.status() }
            }
            case 'netEngine.routes.available':
              return { ways: await engine.waysAvailable() }
            case 'netEngine.join.check':
              return await engine.joinCheck(p.ticket, p.arrival === 'link' ? 'link' : 'scan', p.confirmed)
            case 'netEngine.join.probe':
              // A window that closes, or a newer check of the same link, cancels this one.
              return await engine.joinProbe(
                p.ticket,
                p.arrival === 'link' ? 'link' : 'scan',
                context.connection?.lifetime,
                p.confirmed
              )
            case 'netEngine.join.probe.cancel':
              return { cancelled: await engine.cancelProbe(p.ticket) }
            case 'netEngine.join.code':
              await engine.pairing().submitCode(p.invitation, p.code)
              return engine.status()
            case 'netEngine.join.direct':
              await engine.tellName()
              return { join: engine.pairing().joinDirect(p.address, p.code) }
            case 'netEngine.join.direct.cancel':
              await engine.pairing().cancelDirect(p.join)
              return engine.status()
            case 'netEngine.join.direct.dismiss':
              engine.pairing().dismissDirect(p.join)
              return engine.status()
            case 'netEngine.route.choose':
              await engine.chooseRoute(p.node, p.key)
              return engine.status()
            case 'netEngine.way.set':
              await engine.setWay(p.node, p.way, p.on, p.force === true)
              return engine.status()
            case 'netEngine.ended.dismiss':
              engine.dismissEnded(p.node)
              return engine.status()
            case 'netEngine.accessNotice.dismiss':
              engine.dismissAccessNotice(p.node)
              return engine.status()
            case 'netEngine.retry':
              await engine.retry(p.node)
              return engine.status()
            case 'netEngine.remove':
              engine.pairing().refuseManaged(p.node, p.direction)
              // This computer uses it no more: what the device runs here is not touched.
              if (p.direction === 'out') await engine.pairing().removeDirection(p.node, 'out')
              else
                await removal(binding!.profileId, {
                  node: p.node,
                  running: p.running,
                  remove: async (ask) => {
                    // "Also from": taken off the owner's other computers first, while its id is still known here.
                    if (p.hosts) {
                      const { identity, name } = engine.device(p.node)
                      await engine.plus.removeEverywhere(identity, name, p.hosts)
                    }
                    if (p.direction === 'in') await engine.pairing().removeDirection(p.node, 'in', ask)
                    else await engine.removeDevice(p.node, ask)
                  }
                })
              return engine.status()
            case 'netEngine.address.add':
              if (p.replaces !== undefined && typeof p.replaces !== 'string') throw new NetError('bad_request', 'replaces must be an address.')
              await engine.addAddress(p.node, p.address, p.replaces)
              return engine.status()
            case 'netEngine.plus.signIn':
              return await engine.plus.signIn()
            case 'netEngine.plus.cancel':
              await engine.plus.cancelSignIn()
              return engine.status()
            case 'netEngine.plus.code':
              await engine.plus.submitCode(p.code)
              return engine.status()
            case 'netEngine.plus.refresh':
              await engine.plus.refresh()
              return engine.status()
            case 'netEngine.plus.signOut':
              await engine.plus.signOut()
              return engine.status()
            case 'netEngine.plus.pictures':
              return { pictures: await engine.plus.pictures() }
            case 'netEngine.plus.setPicture':
              await engine.plus.setPicture(p.id)
              return engine.status()
            case 'netEngine.plus.setPhoto':
              await engine.plus.setPhoto(p.data)
              return engine.status()
            case 'netEngine.plus.checkUsername':
              return await engine.plus.checkUsername(p.username)
            case 'netEngine.plus.setUsername':
              await engine.plus.setUsername(p.username)
              return engine.status()
            case 'netEngine.removeEverywhere.plan': {
              const { identity } = engine.device(p.node)
              return { hosts: await engine.plus.plan(identity) }
            }
            case 'netEngine.removeEverywhere.answer':
              await engine.plus.answer(p.identity, p.host, p.grant, p.yes)
              return engine.status()
            case 'netEngine.loginStart':
              await engine.answerLoginStart(p.start)
              return engine.status()
            case 'netEngine.workOnThreads':
              engine.setWorkOnThreads(p.enabled)
              return engine.status()
            case 'netEngine.plusAddress':
              await engine.setPlusAddress(p.address)
              return engine.status()
            case 'netEngine.route.remove':
              await engine.removeRoute(p.node, p.destination)
              return engine.status()
            case 'netEngine.address.use':
              await engine.useOffered(p.node)
              return engine.status()
            case 'netEngine.join.preview':
              return engine.joinPreview(p.ticket)
            case 'netEngine.routes.config': {
              const { restarted } = await engine.setReach(p)
              return { restarted, status: engine.status() }
            }
            case 'netEngine.routes.removeTunnel':
              await engine.removeHostTunnel(p.route)
              return engine.status()
            case 'netEngine.routes.test':
              return await engine.testRoute(p.route)
            case 'netEngine.cloudflare.connect':
              engine.cloudflare.start()
              return engine.status()
            case 'netEngine.cloudflare.stop':
              await engine.cloudflare.stop()
              return engine.status()
            case 'netEngine.cloudflare.forget':
              await engine.cloudflare.forget()
              return engine.status()
            // Awaited here, as every other call: a failure is worded for the person below.
            case 'netEngine.ssh.resolve':
              return await engine.sshAdd().resolve(p.target)
            case 'netEngine.ssh.probe':
              return await engine.sshAdd().probe(p.routeId, text(p.host))
            case 'netEngine.ssh.trust':
              await engine.sshAdd().trust(p.routeId, p.sha256, text(p.host))
              return {}
            case 'netEngine.ssh.profiles':
              return await engine.sshAdd().profiles(p.routeId, text(p.host), text(p.user))
            case 'netEngine.ssh.connect': {
              const row = await engine.sshConnect({
                routeId: p.routeId,
                target: p.target,
                host: p.host,
                user: text(p.user) ?? '',
                // The owner picks a profile or names a new one: none is ever made unasked.
                ...sshProfileChoice(p)
              })
              return { node: row.localId, status: engine.status() }
            }
            case 'netEngine.relay.enroll':
              await engine.enrollRelay(p.link)
              return engine.status()
            case 'netEngine.relay.remove':
              await engine.removeRelay(p.relay)
              return engine.status()
            case 'netEngine.relay.rotate':
              await engine.rotateRelay(p.relay, p.cancel === true)
              return engine.status()
            case 'netEngine.relay.allow':
            case 'netEngine.relay.disallow':
              await engine.allowRelay(p.node, p.destination, method === 'netEngine.relay.allow')
              return engine.status()
            case 'netEngine.relay.dismiss':
              engine.dismissRelay(p.node, p.destination)
              return engine.status()
            case 'netEngine.access.ask':
              engine.refuseCutOff(p.node)
              engine.access().request(p.node, p.level)
              return engine.status()
            case 'netEngine.access.cancel':
              engine.access().cancel(p.node)
              return engine.status()
            case 'netEngine.access.lower':
              await engine.lowerAccess(p.node, p.level, p.running)
              return engine.status()
            case 'netEngine.access.answer':
              await engine.access().answer(p.node, p.request, p.yes, p.access, save)
              return engine.status()
            case 'netEngine.access.let':
              engine.refuseCutOff(p.node)
              await engine.access().let(p.node, p.access, save)
              return engine.status()
            case 'netEngine.keyNotice.dismiss':
              engine.dismissKeyNotice()
              return engine.status()
            case 'netEngine.account.answer':
              await engine.plus.account.answer(
                p.request,
                p.choice,
                p.choice === 'allow' ? p.access : undefined,
                p.choice === 'allow' ? p.computers : undefined
              )
              return engine.status()
            case 'netEngine.account.unblock':
              await engine.plus.account.unblock(p.id)
              return engine.status()
            case 'netEngine.account.reopen':
              engine.plus.account.reopen(p.request)
              return engine.status()
            case 'netEngine.account.acceptShared':
              await engine.plus.account.setAcceptShared(p.on)
              return engine.status()
            case 'netEngine.accountPhoneNotice.claim':
              return engine.plus.account.claimNotice(p.id)
            case 'netEngine.versionNotice.claim':
              if (typeof p.since !== 'number' || !Number.isFinite(p.since))
                throw new NetError('bad_request', 'since must be a number.')
              return engine.claimVersionNotice(p.node, p.since)
          }
        } catch (error) {
          if (error instanceof NetError) {
            const entry = NET_ERRORS[error.code]
            throw new AppError(
              {
                code: error.code,
                message: error.message || entry.message,
                ...(error.details === undefined ? {} : { details: error.details }),
                errorInfo: { category: entry.category, retryable: entry.retryable }
              },
              error
            )
          }
          throw error
        }
      }
    })
}

/**
 * `netEngine.ssh.serve`: one request of `mousse-cli net-engine ssh`, which an SSH session on this computer runs for
 * another computer's Add over SSH (1b §3.4). Local only (the CLI, with the local capability); the trust is the SSH
 * login the other computer made.
 */
export function registerNetEngineSshServe(
  registry: DomainHandlerRegistry,
  remote: () => SshRemote | undefined
): void {
  registry.register({
    method: 'netEngine.ssh.serve', refs: KEYS,
    scope: 'installation',
    capability: NET_LOCAL_CAPABILITY,
    requiredCapabilities: [NET_LOCAL_CAPABILITY],
    validate: (params) => {
      const value = params as { request?: unknown } | undefined
      if (!value || typeof value !== 'object' || !value.request || typeof value.request !== 'object')
        throw new DomainRpcError('bad_request', 'netEngine.ssh.serve needs request')
      return value
    },
    async handle(_context, params) {
      const service = remote()
      if (!service) return { error: 'remote_not_running' }
      return service.serve((params as { request: unknown }).request)
    }
  })
}
