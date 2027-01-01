import { spawn } from 'node:child_process'
import { createECDH, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { groupClientInstalled, groupClientSupportsUncapped, provisionHostedProfile } from '../../../src/mms/groups/pipe'
import { GROUP_BOT_METHODS, GROUP_CHAT_METHODS, GROUP_DEVICE_ABILITIES, GROUP_EDIT_METHODS, GROUP_SERVER_METHODS, GROUP_TRANSFER_METHODS, GROUP_TRUST_METHODS } from '../../../src/shared/groups'
import { GROUP_MESSAGE_METHODS } from '../../../src/shared/groupMessages'
import spaces from '../../fixtures/groups/spacesOperations.json'

// Source-only runs may omit the native build. The live job must exercise the
// same staged executable the desktop app will resolve, even under Vitest.
const installed = groupClientInstalled()
if (!installed && process.env.MOUSSE_REQUIRE_STAGED_SPACES_CLIENT === '1')
  throw new Error('MMS could not resolve the required staged mousse-spaces-client')

// All profiles are synthetic. Refusal probes use loopback only.
const home = mkdtempSync(join(tmpdir(), 'spaces-smoke-'))
afterAll(() => rmSync(home, { recursive: true, force: true }))

// Node drops leading zero bytes of a private key (1 in 256 keys has 31 bytes). The client reads exactly 32.
function secret32(key: Buffer): Buffer {
  if (key.length > 32) throw new Error('Not a P-256 private key')
  return Buffer.concat([Buffer.alloc(32 - key.length), key])
}

describe('the provisioned key file', () => {
  it('is always 32 bytes, padded on the left', () => {
    const short = Buffer.alloc(31, 7)
    expect(secret32(short)).toEqual(Buffer.concat([Buffer.alloc(1), short]))
    expect(secret32(Buffer.alloc(32, 9))).toHaveLength(32)
  })
})

function provision(home: string, extraServerKey?: string) {
  const dir = join(home, 'groups')
  mkdirSync(dir, { mode: 0o700 })
  const group = randomBytes(16).toString('hex')
  const server = createECDH('prime256v1')
  server.generateKeys()
  const owner = createECDH('prime256v1')
  owner.generateKeys()
  const file = (name: string, data: string | Buffer) => writeFileSync(join(dir, name), data, { mode: 0o600 })
  file(
    'profile.json',
    JSON.stringify({
      version: 1,
      profileId: randomBytes(16).toString('hex'),
      address: '127.0.0.1:9',
      serverKey: server.getPublicKey('hex', 'uncompressed'),
      spki: randomBytes(32).toString('hex'),
      groups: [group],
      servers: extraServerKey
        ? [{ address: '127.0.0.1:10', ca: 'second.der', serverKey: extraServerKey, spki: randomBytes(32).toString('hex') }]
        : undefined
    })
  )
  file('ca.der', randomBytes(64))
  if (extraServerKey) file('second.der', randomBytes(64))
  file(group + '.key', secret32(owner.getPrivateKey()))
}

describe.skipIf(!installed)('the staged mousse-spaces-client', () => {
  // What MMS keeps for itself: the hosted worker of a bot's owner, and the wake of a phone.
  const WORKERS = [
    'groups.approvals.draft.context', 'groups.approvals.draft.supply', 'groups.approvals.draft.fail',
    'groups.owner.publication.lookup', 'groups.owner.publication.commit',
    'groups.owner.receipts', 'groups.owner.receipts.record', 'groups.owner.current', 'groups.owner.verified',
    'groups.wake.take', 'groups.wake.verified', 'groups.wake.open'
  ]

  it('is built from the pinned commit', () => {
    const stamp = readFileSync(join('native', 'spaces-client', 'target', 'package', 'SPACES_COMMIT'), 'utf8').trim()
    expect(stamp).toBe(readFileSync(join('native', 'spaces-client', 'SPACES_COMMIT'), 'utf8').trim())
    expect(spaces.commit).toBe(stamp)
    expect(groupClientSupportsUncapped()).toBe(true)
  })

  it('offers invitation and join actions to hosted-only profiles', async () => {
    const root = mkdtempSync(join(tmpdir(), 'spaces-hosted-'))
    const groups = new GroupService('hosted', root, vi.fn())
    try {
      const issuer = createECDH('prime256v1')
      issuer.generateKeys()
      expect(provisionHostedProfile(root, [issuer.getPublicKey('hex')])).toBe(true)
      expect(await groups.listed()).toContain('groups.join.preview')
      const caps = await groups.capabilities()
      expect(caps).toEqual(
        expect.arrayContaining(['groups.invite', 'groups.join.preview', 'groups.join', 'groups.join.status', 'groups.join.cancel'])
      )
      expect(caps).toContain('groups.open')
      expect(caps).toEqual(expect.arrayContaining([...GROUP_SERVER_METHODS, ...GROUP_TRUST_METHODS]))
      // The hello is complete even before first trust. Group-specific offers still govern worker access, not the
      // client's operation list.
      expect(await groups.listed()).toEqual(spaces.operations)
      expect((caps as string[]).filter((op) => WORKERS.includes(op))).toEqual([])
    } finally {
      await groups.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 20000)

  it('says hello and offers every Group operation', async () => {
    provision(home)
    const groups = new GroupService('smoke', home, vi.fn())
    try {
      const capabilities = await groups.capabilities()
      // `groups.watch`, the bot ops and the private-server ops too: this smoke profile has a private server.
      expect([...capabilities].sort()).toEqual(
        [...new Set([
          ...GROUP_CHAT_METHODS,
          'groups.audience',
          'groups.features',
          ...GROUP_EDIT_METHODS,
          ...GROUP_BOT_METHODS,
          ...GROUP_SERVER_METHODS,
          ...GROUP_TRUST_METHODS,
          ...GROUP_TRANSFER_METHODS,
          ...GROUP_MESSAGE_METHODS,
          'groups.watch',
          'groups.send.recoverable'
        ])]
          // The smoke server is at 127.0.0.1: invitations need an address others can reach.
          .filter((op) => op !== 'groups.invite')
          .sort()
      )
      // The rest MMS uses itself, or does not forward yet.
      expect(await groups.listed()).toEqual(spaces.operations)
    } finally {
      await groups.close()
    }
  }, 20000)

  it('opens a two-server profile and refuses an ambiguous or unknown destination before adding a device', async () => {
    const root = mkdtempSync(join(tmpdir(), 'spaces-servers-'))
    const groups = new GroupService('two', root, vi.fn())
    try {
      const second = createECDH('prime256v1')
      provision(root, second.generateKeys('hex', 'uncompressed'))
      const add = { action: 'add', operationId: 'add-1', group: randomBytes(16).toString('hex'), memberId: randomBytes(16).toString('hex') } as const
      await expect(groups.call('groups.devices', add)).rejects.toMatchObject({ code: 'invalid_request' })
      await expect(groups.call('groups.devices', { ...add, server: '00'.repeat(32) })).rejects.toMatchObject({ code: 'trust_failed' })
      await expect(groups.capabilities()).resolves.toContain('groups.devices')
    } finally {
      await groups.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 20000)

  it('answers the bot ops with its own codes, never a malformed frame, and keeps the pipe open', async () => {
    const botHome = mkdtempSync(join(tmpdir(), 'spaces-bots-'))
    provision(botHome)
    const groups = new GroupService('bots', botHome, vi.fn())
    try {
      const groupId = randomBytes(16).toString('hex')
      const botId = randomBytes(16).toString('hex')
      const code = (call: Promise<unknown>) => call.then(() => 'answered', (error: { code?: string }) => error.code)
      // Nothing listens at this profile's server, and these Groups are not its own: refusals, not protocol faults.
      expect(['access_denied', 'unavailable', 'trust_failed']).toContain(
        await code(groups.call('groups.bots.pending', { groupId }))
      )
      expect(['access_denied', 'unavailable', 'trust_failed']).toContain(
        await code(groups.call('groups.bots.remove', { groupId, botId, opId: 'r1', expectedRevision: '1' }))
      )
      // Still the same client: it answers again without a restart.
      await expect(groups.capabilities()).resolves.toContain('groups.bots.remove')
    } finally {
      await groups.close()
      rmSync(botHome, { recursive: true, force: true })
    }
  }, 30000)

  it('answers a watch and an unwatch in shapes MMS accepts, without closing the pipe', async () => {
    const watchHome = mkdtempSync(join(tmpdir(), 'spaces-watch-'))
    provision(watchHome)
    const groups = new GroupService('watch', watchHome, vi.fn())
    try {
      const groupId = randomBytes(16).toString('hex')
      // Nothing listens at this profile's server: the client refuses with one of its own codes, not a malformed frame.
      const refused = await groups.watch({ groupId, channelIds: [randomBytes(16).toString('hex')] }, 'w', vi.fn()).then(
        () => 'watched',
        (error: { code?: string }) => error.code
      )
      expect(['access_denied', 'unavailable', 'trust_failed', 'limit']).toContain(refused)
      // The real `groups.unwatch` reply parses (`{groupId, unwatched: false}`: nothing to end), on the same client.
      const session = (groups as unknown as { session?: { unwatch(id: string): Promise<boolean | null> } }).session
      await expect(session?.unwatch(groupId)).resolves.toBe(false)
      await expect(groups.capabilities()).resolves.toContain('groups.watch')
    } finally {
      await groups.close()
      rmSync(watchHome, { recursive: true, force: true })
    }
  }, 30000)

  it('accepts the real client hello reply with abilities declared, parses watch uncapped, and keeps the pipe open', async () => {
    const abilitiesHome = mkdtempSync(join(tmpdir(), 'spaces-abilities-'))
    provision(abilitiesHome)
    const groups = new GroupService('abilities', abilitiesHome, vi.fn(), undefined, undefined, undefined, true, true)
    try {
      // Strict hello(value, true) accepts the real reply: exact {version, capabilities, abilities}, sorted and unique.
      const listed = await groups.listed()
      expect(listed).toEqual(spaces.operations)
      const session = (groups as unknown as {
        session?: { over: boolean; declaredAbilities: ReadonlySet<string> }
      }).session
      expect(session).toBeDefined()
      expect(session!.over).toBe(false)
      expect([...session!.declaredAbilities]).toEqual([...GROUP_DEVICE_ABILITIES])

      // WatchRequest uses deny_unknown_fields and parses before connect(). Nothing listens at 127.0.0.1:9,
      // so a full uncapped watch ack is not reachable here, but a non-invalid_request refusal proves uncapped: true parsed.
      const groupId = randomBytes(16).toString('hex')
      const refused = await groups.watch({ groupId, channelIds: [randomBytes(16).toString('hex')] }, 'w', vi.fn()).then(
        () => 'watched',
        (error: { code?: string }) => error.code
      )
      expect(['access_denied', 'unavailable', 'trust_failed', 'limit']).toContain(refused)

      // Still the exact same live client: pipe stayed open without restart.
      await expect(groups.capabilities()).resolves.toContain('groups.watch')
      expect((groups as unknown as { session?: unknown }).session).toBe(session)
      expect(session!.over).toBe(false)
    } finally {
      await groups.close()
      rmSync(abilitiesHome, { recursive: true, force: true })
    }
  }, 30000)
})

// A build of the previous pin (version 1 only), when one is at hand: MOUSSE_SPACES_V1_CLIENT names the executable.
const v1 = process.env.MOUSSE_SPACES_V1_CLIENT
describe.skipIf(!v1 || !existsSync(v1))('a version 1 mousse-spaces-client', () => {
  it('refuses version 2, and the service keeps the five chat methods over version 1', async () => {
    const root = mkdtempSync(join(tmpdir(), 'spaces-v1-'))
    try {
      provision(root)
      const start = vi.fn((dir: string) =>
        spawn(v1!, ['stdio'], { cwd: join(dir, 'groups'), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      )
      const groups = new GroupService('smoke', root, vi.fn(), start)
      try {
        expect([...(await groups.capabilities())].sort()).toEqual([...GROUP_CHAT_METHODS].sort())
        expect(start).toHaveBeenCalledTimes(2)
      } finally {
        await groups.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 20000)
})
