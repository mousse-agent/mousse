// Live check of self-hosted account-wide Group membership (`groups.account`) against a real
// `mousse-spaces` server and real `mousse-spaces-client` binaries, driven through desktop's
// `GroupService`, `GroupsAccountClient`, `AccountDeviceJoinCoordinator`, and capability gate.
//
//   node scripts/groups-bench/account-devices-check.mjs --server <mousse-spaces> --out <folder>
//
// WHAT IS REAL:
//   - mousse-spaces server (`NetVerifier` / `mousse-net-core` checks)
//   - mousse-spaces-client binaries (owner and newcomer)
//   - desktop `GroupService`, `GroupsAccountClient`, `AccountDeviceJoinCoordinator`, and
//     `isAccountDevicesEnabled` / `canUseAccountDevices`
//
// WHAT IS A TEST DOUBLE:
//   - Plus / Net helper account signing (`KeyLink` chain, `MemberStatement`, `DeviceList`,
//     `GroupsDevice` bindings, and `mousse-plus-fresh-v1` proof), implemented in pure Node P-256
//     below because the Net helper account ops are not pinned in this repo yet.
//     Never treat this test double as the real Net helper.
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { signRecord } from './cbor.mjs'
import { Failed, plainEnv } from './lib.mjs'
import { Server } from './server.mjs'

const { values: option } = parseArgs({ options: { server: { type: 'string' }, out: { type: 'string' } } })
if (!option.server || !option.out) throw new Error('--server and --out are needed')

const root = resolve(import.meta.dirname, '../..')
const clientBinary = join(root, 'native/spaces-client/target/package/mousse-spaces-client')
const out = resolve(option.out)
mkdirSync(out, { recursive: true })
const folder = mkdtempSync(join(tmpdir(), 'account-devices-'))
const place = (name) => join(folder, name)

const GRACE_MS = 24 * 60 * 60 * 1000
const ACCOUNT_ID = Buffer.alloc(16, 0xa1)
const ACCOUNT_HEX = ACCOUNT_ID.toString('hex')
const HEX_16 = /^[0-9a-f]{32}$/
const HEX_32 = /^[0-9a-f]{64}$/

const b64u = (bytes) => Buffer.from(bytes).toString('base64url')
const hex = (bytes) => Buffer.from(bytes).toString('hex')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest()
const keyIdOf = (pub65) => sha256(pub65).subarray(0, 8)
const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}
const sec1PublicKey = (publicKey) => {
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const raw = spki.subarray(spki.length - 65)
  must(raw.length === 65 && raw[0] === 0x04, 'expected 65-byte uncompressed P-256 public key')
  return raw
}
const endpointOf = (index) => {
  const id = Buffer.alloc(16, 0x10)
  id[15] = index
  return id
}

/**
 * TEST DOUBLE for Plus / Net helper account signing (`mousse-net-core` `account` & `groups_device`
 * CBOR record formats). Not the real Net helper.
 */
function createPlusTestDouble() {
  const accountKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const accountPub = sec1PublicKey(accountKey.publicKey)
  const accountKeyId = keyIdOf(accountPub)
  const nowSec = Math.floor(Date.now() / 1000)

  const chain1 = signRecord(
    new Map([
      [1, 'mousse-plus-account-key-v1'],
      [2, accountKeyId],
      [3, 1],
      [4, accountPub],
      [5, nowSec - 3600],
      [6, nowSec - 3600]
    ]),
    accountKey.privateKey
  )

  const computers = [0, 1].map((index) => {
    const identity = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const identityPub = sec1PublicKey(identity.publicKey)
    const endpoint = endpointOf(index)
    const memberEnvelope = signRecord(
      new Map([
        [1, 'mousse-account-member-v1'],
        [2, ACCOUNT_ID],
        [3, endpoint],
        [4, identityPub],
        [5, identityPub],
        [6, identityPub],
        [7, 1], // AccountKind::Computer
        [8, nowSec - 600]
      ]),
      identity.privateKey
    )
    return { index, endpoint, identity, identityPub, memberEnvelope }
  })

  const sortedMembers = [...computers]
    .sort((a, b) => Buffer.compare(a.endpoint, b.endpoint))
    .map((c) => new Map([[1, c.memberEnvelope], [2, 'bench']]))

  const signList = (sequence, issuedAt, notAfter) =>
    signRecord(
      new Map([
        [1, 'mousse-plus-devices-v1'],
        [2, accountKeyId],
        [3, ACCOUNT_ID],
        [4, 1], // epoch
        [5, sequence],
        [6, issuedAt],
        [7, notAfter],
        [8, sortedMembers]
      ]),
      accountKey.privateKey
    )

  const notAfter1 = nowSec + 20 * 3600
  const notAfter2 = nowSec + 20 * 3600 + 60
  const list1 = signList(1, nowSec - 60, notAfter1)
  const list2 = signList(2, nowSec - 30, notAfter2)

  return {
    chain: [b64u(chain1)],
    list1,
    list2,
    notAfter1Ms: notAfter1 * 1000,
    notAfter2Ms: notAfter2 * 1000,
    binding(computerIndex, groupBytes, deviceKey65) {
      const c = computers[computerIndex]
      must(Boolean(c), `unknown test-double computer ${computerIndex}`)
      must(deviceKey65.length === 65 && deviceKey65[0] === 0x04, 'deviceKey must be 65-byte SEC1 uncompressed')
      return b64u(
        signRecord(
          new Map([
            [1, 'mousse-account-groups-device-v1'],
            [2, ACCOUNT_ID],
            [3, c.endpoint],
            [4, c.identityPub],
            [5, deviceKey65],
            [6, groupBytes]
          ]),
          c.identity.privateKey
        )
      )
    },
    freshProof(listBytes, challengeHex, computerIndex) {
      const c = computers[computerIndex]
      must(Boolean(c), `unknown test-double computer ${computerIndex}`)
      const challenge = Buffer.from(challengeHex, 'hex')
      must(challenge.length === 32, 'challenge must be 32 bytes')
      return b64u(
        signRecord(
          new Map([
            [1, 'mousse-plus-fresh-v1'],
            [2, accountKeyId],
            [3, challenge],
            [4, sha256(listBytes)],
            [5, nowSec],
            [6, c.endpoint]
          ]),
          accountKey.privateKey
        )
      )
    }
  }
}

async function loadDesktopModules() {
  const outfile = place('desktop-account-devices.mjs')
  await build({
    stdin: {
      contents: `
        export { GroupService } from './src/mms/groups/GroupService'
        export {
          ACCOUNT_DEVICES_CAPABILITY,
          ACCOUNT_DEVICES_TEST_ENABLE_ENV,
          AccountDeviceJoinCoordinator,
          GROUPS_SLOTS_HELPER_FEATURE,
          GroupsAccountClient,
          PendingTicketOutbox,
          TicketChallengeStore,
          canUseAccountDevices,
          isAccountDevicesEnabled
        } from './src/mms/groups/accountDevices/index'
      `,
      resolveDir: root,
      loader: 'ts'
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import { createRequire as __mousseCreateRequire } from 'node:module'; const require = __mousseCreateRequire(import.meta.url);"
    }
  })
  return import(pathToFileURL(outfile).href)
}

const results = []
async function check(name, act) {
  const start = Date.now()
  try {
    await act()
    results.push({ name, passed: true, ms: Date.now() - start })
    console.log(`passed  ${name}`)
  } catch (error) {
    results.push({ name, passed: false, why: error.message, ms: Date.now() - start })
    console.log(`FAILED  ${name}\n        ${error.message}`)
  }
}

const children = []
function spawnSpyGroupService(GroupService, home, profileId) {
  const cwd = join(home, 'groups')
  const child = spawn(clientBinary, ['stdio'], { cwd, env: plainEnv(), stdio: ['pipe', 'pipe', 'ignore'] })
  children.push(child)
  const sentOps = []
  let held = Buffer.alloc(0)
  const origWrite = child.stdin.write.bind(child.stdin)
  child.stdin.write = (chunk, encoding, callback) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined)
    held = Buffer.concat([held, bytes])
    while (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
      const end = 4 + held.readUInt32BE(0)
      try {
        const frame = JSON.parse(held.subarray(5, end).toString('utf8'))
        sentOps.push({ op: frame.op, action: frame.input?.action ?? null })
      } catch {
        // Leave non-JSON frames out of the op log.
      }
      held = held.subarray(end)
    }
    return origWrite(chunk, encoding, callback)
  }
  const groups = new GroupService(profileId, home, () => undefined, () => child)
  return { groups, sentOps, child }
}

const serverLogs = []
const server = new Server({
  binary: resolve(option.server),
  folder: place('server'),
  log: (text) => serverLogs.push(String(text))
})

let ownerService, newcomerService
let ownerAccount, newcomerAccount
let envName

try {
  const desktop = await loadDesktopModules()
  const {
    ACCOUNT_DEVICES_CAPABILITY,
    ACCOUNT_DEVICES_TEST_ENABLE_ENV,
    AccountDeviceJoinCoordinator,
    GROUPS_SLOTS_HELPER_FEATURE,
    GroupsAccountClient,
    GroupService,
    PendingTicketOutbox,
    TicketChallengeStore,
    canUseAccountDevices,
    isAccountDevicesEnabled
  } = desktop
  envName = ACCOUNT_DEVICES_TEST_ENABLE_ENV

  console.log('[note] REAL: mousse-spaces server (NetVerifier), mousse-spaces-client (owner & newcomer), desktop GroupService, GroupsAccountClient, AccountDeviceJoinCoordinator, capability gate')
  console.log('[test-double] Plus/Net helper account signing (KeyLink chain, MemberStatement, DeviceList, GroupsDevice bindings, mousse-plus-fresh-v1 proof) uses a pure-Node P-256 test double (Net helper account ops are not pinned yet).')

  await server.prepare()
  const ownerPubHex = await server.keygen('owner.key')
  const otherPubHex = await server.keygen('other.key')
  const ownerDevicePub = Buffer.from(ownerPubHex, 'hex')
  const serverFingerprint = hex(sha256(Buffer.from(server.key, 'hex')))
  const { group: groupHex, ownerId } = await server.makeGroup({
    name: 'Atlas',
    owner: 'Mina',
    ownerKey: 'owner.key',
    member: 'Sam',
    memberPublicKey: otherPubHex
  })
  const groupBytes = Buffer.from(groupHex, 'hex')

  const ownerHome = place('owner-home')
  const newcomerHome = place('newcomer-home')
  server.provision(join(ownerHome, 'groups'), {
    profileId: hex(randomBytes(16)),
    groups: [groupHex],
    keys: { [groupHex]: 'owner.key' }
  })
  server.provision(join(newcomerHome, 'groups'), {
    profileId: hex(randomBytes(16)),
    groups: []
  })
  await server.start()

  ownerService = spawnSpyGroupService(GroupService, ownerHome, 'owner-profile')
  newcomerService = spawnSpyGroupService(GroupService, newcomerHome, 'newcomer-profile')
  ownerAccount = new GroupsAccountClient(ownerService.groups)
  newcomerAccount = new GroupsAccountClient(newcomerService.groups)

  let ownerHandle
  let newcomerGroupId
  let newcomerDevice

  await check('off: disabled by default and packaged builds, zero groups.account calls', async () => {
    delete process.env[ACCOUNT_DEVICES_TEST_ENABLE_ENV]
    must(isAccountDevicesEnabled() === false, 'isAccountDevicesEnabled() must be false when env var is unset')
    must(
      canUseAccountDevices([ACCOUNT_DEVICES_CAPABILITY], [GROUPS_SLOTS_HELPER_FEATURE]) === false,
      'canUseAccountDevices() must be false when desktop default is off'
    )
    must(
      isAccountDevicesEnabled({ env: { [ACCOUNT_DEVICES_TEST_ENABLE_ENV]: '1' }, packaged: true }) === false,
      'packaged builds must never enable account-devices even with the test env var'
    )

    const listed = await ownerService.groups.call('groups.list', {})
    must(Array.isArray(listed.groups) && listed.groups.length === 1, 'owner should list the provisioned Group')
    ownerHandle = listed.groups[0].groupId

    let helperCalls = 0
    let clientCalls = 0
    const outbox = new PendingTicketOutbox(
      { profileId: 'owner-profile', account: ACCOUNT_HEX, link: 1 },
      { read: () => null, write: () => {}, remove: () => {} },
      () => ({
        plainAtRest: false,
        seal: () => {
          throw new Error('should not seal when disabled')
        },
        open: () => {
          throw new Error('should not open when disabled')
        }
      })
    )
    const coordinator = new AccountDeviceJoinCoordinator(
      outbox,
      new TicketChallengeStore(),
      {
        listFresh: async () => (++helperCalls, { state: 'unavailable', account: ACCOUNT_HEX, link: 1 }),
        listRefresh: async () => (++helperCalls, { state: 'unavailable', account: ACCOUNT_HEX, link: 1 }),
        bind: async () => (++helperCalls, { state: 'unavailable', account: ACCOUNT_HEX, link: 1 }),
        publishSlots: async () => (++helperCalls, { state: 'unavailable', account: ACCOUNT_HEX, link: 1 }),
        readSlots: async () => (++helperCalls, { state: 'unavailable', account: ACCOUNT_HEX, link: 1 }),
        subscribe: () => () => {}
      },
      {
        requestTicketChallenge: async () => {
          clientCalls++
          throw new Error('must not request challenge when disabled')
        },
        redeemDeviceTicket: async () => {
          clientCalls++
          throw new Error('must not redeem when disabled')
        },
        refreshAccountDevice: async () => {
          clientCalls++
          throw new Error('must not refresh when disabled')
        },
        openAccountDevice: async () => {
          clientCalls++
          throw new Error('must not open when disabled')
        },
        readMemberRights: async () => {
          clientCalls++
          throw new Error('must not read rights when disabled')
        }
      }
    )
    const attempt = await coordinator.attemptFirstLink(ownerHandle, ownerId)
    must(
      attempt.outcome === 'gate_refused' && attempt.state === 'disabled',
      `expected gate_refused/disabled, got ${JSON.stringify(attempt)}`
    )
    must(helperCalls === 0 && clientCalls === 0, 'coordinator must make zero helper or client calls when disabled')
    const accountOps = ownerService.sentOps.filter((entry) => entry.op === 'groups.account')
    must(accountOps.length === 0, `expected 0 groups.account calls when off, saw ${JSON.stringify(accountOps)}`)
  })

  const tag0 = hex(Buffer.alloc(16, 0x0a))
  const tag1 = hex(Buffer.alloc(16, 0x14))
  const tagKeyId = hex(Buffer.alloc(16, 0x07))
  const ticketId = hex(Buffer.alloc(16, 0x1e))
  const secret = hex(Buffer.alloc(32, 0x1f))

  await check('activation: register, refresh, issue, challenge, and redeem (with test-double Plus signer)', async () => {
    process.env[ACCOUNT_DEVICES_TEST_ENABLE_ENV] = '1'
    must(isAccountDevicesEnabled() === true, 'expected test env var to enable unpackaged bench run')
    must(
      canUseAccountDevices([ACCOUNT_DEVICES_CAPABILITY], [GROUPS_SLOTS_HELPER_FEATURE]) === true,
      'expected canUseAccountDevices() true when all three flags are enabled'
    )

    const plus = createPlusTestDouble()

    const registered = await ownerAccount.register({
      groupId: ownerHandle,
      tag: tag0,
      tagKeyId,
      binding: plus.binding(0, groupBytes, ownerDevicePub),
      list: b64u(plus.list1),
      chain: plus.chain
    })
    must(registered.group === groupHex, `register group mismatch: ${registered.group}`)
    must(registered.member === ownerId, `register member mismatch: ${registered.member}`)
    must(
      registered.freshUntil === plus.notAfter1Ms + GRACE_MS,
      `register freshUntil mismatch: ${registered.freshUntil} !== ${plus.notAfter1Ms + GRACE_MS}`
    )

    const refreshed = await ownerAccount.refresh({
      groupId: ownerHandle,
      list: b64u(plus.list2),
      chain: plus.chain
    })
    must(refreshed.groupId === ownerHandle && refreshed.group === groupHex, 'refresh group mismatch')
    must(
      refreshed.freshUntil === plus.notAfter2Ms + GRACE_MS,
      `refresh freshUntil mismatch: ${refreshed.freshUntil} !== ${plus.notAfter2Ms + GRACE_MS}`
    )

    const issued = await ownerAccount.issue({
      groupId: ownerHandle,
      tag: tag1,
      ticketId,
      secret
    })
    must(issued.ticketId === ticketId, `issue ticketId mismatch: ${issued.ticketId}`)

    const challenged = await newcomerAccount.challenge({
      operationId: 'acct-link-1',
      group: groupHex,
      member: ownerId,
      server: serverFingerprint,
      ticketId
    })
    must(HEX_32.test(challenged.challenge), `challenge is not 32-byte lowercase hex: ${challenged.challenge}`)
    must(challenged.expires > Date.now(), `challenge already expired: ${challenged.expires}`)
    const newcomerDeviceKey = Buffer.from(challenged.deviceKey, 'base64url')
    must(newcomerDeviceKey.length === 65 && newcomerDeviceKey[0] === 0x04, 'newcomer deviceKey must be 65-byte SEC1')

    const linked = await newcomerAccount.redeem({
      operationId: 'acct-link-1',
      group: groupHex,
      member: ownerId,
      server: serverFingerprint,
      ticketId,
      secret,
      list: b64u(plus.list2),
      chain: plus.chain,
      binding: plus.binding(1, groupBytes, newcomerDeviceKey),
      envelope: plus.freshProof(plus.list2, challenged.challenge, 1)
    })
    must(linked.state === 'active', `expected redeem state active, got ${linked.state}`)
    must(linked.member === ownerId, `redeem member mismatch: ${linked.member}`)
    must(typeof linked.groupId === 'string' && linked.groupId.length > 0, 'active redeem must return local groupId')
    must(HEX_16.test(linked.device), `redeem device is not 16-byte lowercase hex: ${linked.device}`)
    must(
      linked.freshUntil === plus.notAfter2Ms + GRACE_MS,
      `redeem freshUntil mismatch: ${linked.freshUntil} !== ${plus.notAfter2Ms + GRACE_MS}`
    )
    newcomerGroupId = linked.groupId
    newcomerDevice = linked.device

    // Prove the newly activated device can actually access the Group.
    await newcomerService.groups.call('groups.devices', { action: 'list', groupId: newcomerGroupId })
  })

  await check('removal: remove returns revoked device, access is refused, repeat remove returns null', async () => {
    must(Boolean(newcomerGroupId && newcomerDevice), 'cannot test removal without an activated newcomer device')

    // GroupsAccountClient.remove strictly checks exact keys {groupId, group, revoked}.
    const removed = await ownerAccount.remove({ groupId: ownerHandle, tag: tag1 })
    must(removed.groupId === ownerHandle && removed.group === groupHex, 'remove group mismatch')
    must(
      removed.revoked === newcomerDevice,
      `expected remove.revoked === ${newcomerDevice}, got ${String(removed.revoked)}`
    )

    const accessError = await newcomerService.groups
      .call('groups.devices', { action: 'list', groupId: newcomerGroupId })
      .then(() => null, (error) => error)
    must(accessError !== null, 'removed device must not keep Group access')
    must(
      accessError.code === 'access_denied',
      `expected access_denied after removal, got ${String(accessError.code ?? accessError.message)}`
    )

    const repeat = await ownerAccount.remove({ groupId: ownerHandle, tag: tag1 })
    must(repeat.groupId === ownerHandle && repeat.group === groupHex, 'repeat remove group mismatch')
    must(repeat.revoked === null, `expected repeat remove.revoked === null, got ${String(repeat.revoked)}`)
  })
} finally {
  if (envName) delete process.env[envName]
  await ownerService?.groups.close().catch(() => undefined)
  await newcomerService?.groups.close().catch(() => undefined)
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  await server.stop().catch(() => undefined)
  rmSync(folder, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.passed)
if (failed.length) {
  if (serverLogs.length) console.log('--- server log (tail) ---\n' + serverLogs.join('').slice(-2000))
  process.exitCode = 1
} else {
  console.log(`ALL PASSED (${results.length}/${results.length})`)
}
