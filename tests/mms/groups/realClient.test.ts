import { spawn } from 'node:child_process'
import { createECDH, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { privateNativeMethods } from '../../../src/mms/groups/runtime/private'
import { groupClientInstalled, groupClientSupportsUncapped, provisionHostedProfile, UNCAPPED_COMMITS } from '../../../src/mms/groups/pipe'
import { GROUP_FILE_OPS } from '../../../src/shared/groupFiles'
import { GROUP_BOT_METHODS, GROUP_CHAT_METHODS, GROUP_DEVICE_ABILITIES, GROUP_EDIT_METHODS, GROUP_REACTION_METHODS, GROUP_SERVER_METHODS, GROUP_TRANSFER_METHODS, GROUP_TRUST_METHODS } from '../../../src/shared/groups'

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
  // Select the contract from the build stamp, never from the methods being tested.
  const stamp = () => readFileSync(join('native', 'spaces-client', 'target', 'package', 'SPACES_COMMIT'), 'utf8').trim()
  const staged = () => contractOf(stamp())
  // Keeps a connection to each Group between requests (#285), says when messages were written (#287) and asks what does
  // not depend on another answer together (#289), and answers a watch before the work no event needs (#292). It offers
  // exactly what the one before it does.
  const withKeptConnection = '059d0229eee0339281a4be8173901189c94a92037b9b289af3094200b7f70d91'
  // Guarded replies and sends (#309), and which other bots a bot may start (#311); 135 ops. Else as the one before it.
  const withBotLimits = 'dbe9b67581b4be58f93c60a532621df02d80afa66a21644fd1e682fd20b86e17'
  const LIMITS_OPS = ['groups.bots.limits.read', 'groups.bots.limits.set', 'groups.bots.reply.guarded']
  const limited = () => stamp() === withBotLimits
  const contractOf = (commit: string) => (commit === withKeptConnection || commit === withBotLimits ? withAbilitiesMarkers : commit)
  const rolesOnly = '19eab8b332b115c8a59b0f87399c49644e29b43ecf4a7be3c394675e87f3fc9b'
  const localOnly = '4eeefc63b4be9b4b0a221bf229c575149687c7e18eda29d62f90978eff766783'
  const beforeDrafts = '8c65b19c73de713b6e7163f4175d1894c3ae39beaf4ab0e2646e183534fb0d68'
  // Files and reactions together, on a branch for checks only.
  const filesAndReactions = '7879a2a184e34626954342e4d9c680bbe9a03fa6eec96581d8e575644205939b'
  // The first client that offers `groups.limits` (mousse-spaces #188).
  const offersLimits = '66a5e7d9829631fec760fdeb8e622677b5d3cc5485a38e0ba2a62f6bc9762430'
  // `limits` only for a watch that asks (#206), reactions (#179), and `groups.account` (#200, inert).
  const limitsOptIn = 'aec06360bc29568cbfafa5e96ab5efa7b4b59047dcc969a002bd6167c9ea8d06'
  // Files too (#211), and `groups.names`, which nothing here asks for yet.
  const withFiles = '50f9cd00d6f5f1ae3dc94ed7841d0254a066e0eca0723e0f896302ea39f65e22'
  // `groups.bots.asks` too (#237): a bot can ask another one.
  const withAsks = '9fff7fde96b38ef9e90f966c0cead5686fcfd7e1f831a226c31e6b554f33d79a'
  // Adds `groups.features { accountDevices: true }` (#261); same 129 ops.
  const withAccountDevicesFeatures = '2036607df721101a3472a652d2f1f8c46e78cb351c321ec885abdb798000946d'
  // Adds `receipts-uncapped` and private abilities declarations/epoch checks (#259, #260, #262, #264, #265); same 129 ops.
  const withUncapped = '79ce4b9e327c2e864bfe4e2e929c558e09002b462005347d2155e32a1b8d18fd'
  // Adds `groups.abilities` and `groups.uncapped` markers (#275) and one-connection hello memory (#277); 131 ops.
  const withAbilitiesMarkers = '1f599b99703f48eded984ceeb17975651a580a140b92984ffe9df3b5311856bb'
  const countOf = (commit: string) =>
    commit === withAbilitiesMarkers ? (limited() ? 135 : 131) : commit === withAsks || commit === withAccountDevicesFeatures || commit === withUncapped ? 129 : commit === withFiles ? 128 : commit === beforeDrafts ? 117 : commit === filesAndReactions ? 125 : commit === offersLimits ? 121 : commit === limitsOptIn ? 124 : 120
  const workers = (commit: string) => [
    ...(commit === beforeDrafts ? [] : ['groups.approvals.draft.context', 'groups.approvals.draft.supply', 'groups.approvals.draft.fail']),
    'groups.owner.publication.lookup', 'groups.owner.publication.commit',
    'groups.owner.receipts', 'groups.owner.receipts.record', 'groups.owner.current', 'groups.owner.verified',
    'groups.wake.take', 'groups.wake.verified', 'groups.wake.open'
  ]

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
      if (![rolesOnly, localOnly].includes(staged())) {
        expect(caps).toEqual(expect.arrayContaining([...GROUP_SERVER_METHODS, ...GROUP_TRUST_METHODS]))
        const listed = await groups.listed()
        // The v2 hello is complete even before first trust. Group-specific
        // offers still govern worker access, not the helper's operation list.
        const v2Count = countOf(staged())
        expect(listed).toHaveLength(v2Count)
        expect(new Set(listed).size).toBe(v2Count)
        for (const op of workers(staged())) {
          expect(listed).toContain(op)
          expect(caps).not.toContain(op)
        }
      }
      expect(await groups.listed()).toContain('groups.pass.supply')
    } finally {
      await groups.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 20000)

  it('negotiates hello version 2 and advertises every Group operation', async () => {
    provision(home)
    const groups = new GroupService('smoke', home, vi.fn())
    try {
      const capabilities = await groups.capabilities()
      const commit = staged()
      const worker = workers(commit)
      const v2Count = countOf(commit)
      const current = ![rolesOnly, localOnly].includes(commit)
      // `groups.watch`, the bot ops and the private-server ops too: this smoke profile has a private server.
      expect([...capabilities].sort()).toEqual(
        [
          ...GROUP_CHAT_METHODS,
          'groups.audience',
          'groups.features',
          ...GROUP_EDIT_METHODS,
          ...GROUP_BOT_METHODS,
          ...GROUP_SERVER_METHODS,
          ...(current ? GROUP_TRUST_METHODS : []),
          ...GROUP_TRANSFER_METHODS,
          ...([filesAndReactions, limitsOptIn, withFiles, withAsks, withAccountDevicesFeatures, withUncapped, withAbilitiesMarkers].includes(commit) ? GROUP_REACTION_METHODS : []),
          'groups.watch',
          'groups.messages.meta',
          'groups.messages.sent',
          'groups.send.recoverable',
          ...(limited() ? ['groups.send.guarded'] : [])
        ]
          // The smoke server is at 127.0.0.1: invitations need an address others can reach.
          .filter((op) => op !== 'groups.invite')
          .sort()
      )
      // The full version 2 list: what a window gets, plus hosted Groups, `groups.unwatch`,
      // `groups.watch.mentions`, resumed watches and large requests and replies in parts, which MMS uses itself or does not forward yet, and what
      // was for personal bots answering in a Group, which is retired (they stay out of the window's list).
      const listed = await groups.listed()
      const privateOps = commit === rolesOnly ? [] : privateNativeMethods
      const ownerOps = commit === rolesOnly ? [] : [
        'groups.owner.requests', 'groups.owner.commit', 'groups.owner.journal.read',
        'groups.owner.journal.append', 'groups.owner.tools.observe', 'groups.owner.session'
      ]
      const internal = current ? [
        ...worker, 'groups.owner.access', 'groups.owner.receipt', 'groups.servers.list', 'groups.servers.remove',
        'groups.rights.agree', 'groups.receipts.list', 'groups.personal.list', 'groups.personal.add', 'groups.personal.status',
        'groups.personal.phone.reserve', 'groups.personal.phone.confirm', 'groups.personal.phone.end',
        'groups.personal.phone.expire', 'groups.personal.phone.status', 'groups.personal.phone.pending', 'groups.personal.phone.revoke',
        'groups.requests.list', 'groups.requests.cancel', 'groups.requests.confirm', 'groups.requests.mine',
        'groups.approvals.list', 'groups.approvals.decide', 'groups.approvals.revise', 'groups.approvals.end'
      ] : []
      expect(listed).toHaveLength(current ? v2Count : 67 + privateOps.length + ownerOps.length)
      expect(new Set(listed).size).toBe(listed.length)
      expect(listed).toContain('groups.audience')
      expect(listed).toContain('groups.features')
      const unforwarded = listed.filter((op) => !(capabilities as string[]).includes(op)).sort()
      expect(unforwarded).toEqual(
        [
          ...privateOps,
          ...ownerOps,
          ...internal,
          ...([filesAndReactions, withFiles, withAsks, withAccountDevicesFeatures, withUncapped, withAbilitiesMarkers].includes(commit) ? GROUP_FILE_OPS : []),
          // What a Group's server takes (`limits` on a watch that asks), and the account op, inert: MMS forwards neither.
          ...([offersLimits, limitsOptIn, withFiles, withAsks, withAccountDevicesFeatures, withUncapped, withAbilitiesMarkers].includes(commit) ? ['groups.limits'] : []),
          ...([limitsOptIn, withFiles, withAsks, withAccountDevicesFeatures, withUncapped, withAbilitiesMarkers].includes(commit) ? ['groups.account'] : []),
          ...([withFiles, withAsks, withAccountDevicesFeatures, withUncapped, withAbilitiesMarkers].includes(commit) ? ['groups.names'] : []),
          ...([withAsks, withAccountDevicesFeatures, withUncapped, withAbilitiesMarkers].includes(commit) ? ['groups.bots.asks'] : []),
          ...(commit === withAbilitiesMarkers ? ['groups.abilities', 'groups.uncapped'] : []),
          ...(limited() ? LIMITS_OPS : []),
          'groups.roles',
          'groups.roles.list',
          'groups.roles.save',
          'groups.roles.remove',
          'groups.rights.answer',
          'groups.rights.read',
          'groups.rights.save',
          'groups.bots.reply.checked',
          'groups.bots.approve',
          'groups.bots.list',
          'groups.bots.look',
          'groups.bots.mentions',
          'groups.bots.prepare',
          'groups.bots.register',
          'groups.bots.reply',
          'groups.bots.reply.status',
          'groups.create.status',
          'groups.hosted.clear',
          'groups.hosted.sync',
          'groups.invite',
          'groups.issuers.set',
          'groups.pass.supply',
          'groups.reply.parts',
          'groups.request.parts',
          'groups.send.mentions',
          'groups.unwatch',
          'groups.watch.mentions',
          'groups.watch.resume'
        ].sort()
      )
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
    const stampPath = join('native', 'spaces-client', 'target', 'package', 'SPACES_COMMIT')
    let commit: string
    try {
      commit = readFileSync(stampPath, 'utf8').trim()
    } catch (error) {
      throw new Error(`Staged mousse-spaces-client is installed but ${stampPath} is missing or unreadable: ${(error as Error).message}`)
    }
    const preAbilities = [rolesOnly, localOnly, beforeDrafts, filesAndReactions, offersLimits, limitsOptIn, withFiles]
    if (preAbilities.includes(commit)) {
      console.info(`[groups] skipping abilities contract check: staged commit ${commit.slice(0, 8)} predates hello.abilities and groups.watch.uncapped`)
      return
    }
    expect(
      UNCAPPED_COMMITS.has(commit),
      `SPACES_COMMIT ${commit} is missing from UNCAPPED_COMMITS in src/mms/groups/pipe.ts: add the new pin to UNCAPPED_COMMITS after checking it keeps hello.abilities and groups.watch.uncapped`
    ).toBe(true)

    const abilitiesHome = mkdtempSync(join(tmpdir(), 'spaces-abilities-'))
    provision(abilitiesHome)
    expect(groupClientSupportsUncapped()).toBe(true)
    const groups = new GroupService('abilities', abilitiesHome, vi.fn(), undefined, undefined, undefined, true, true)
    try {
      // Strict hello(value, true) accepts the real reply: exact {version, capabilities, abilities}, sorted and unique.
      const listed = await groups.listed()
      expect(listed).toHaveLength(countOf(contractOf(commit)))
      if (contractOf(commit) === withAbilitiesMarkers) {
        expect(listed).toEqual(expect.arrayContaining(['groups.abilities', 'groups.uncapped']))
      }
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
