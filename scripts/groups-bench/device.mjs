// A person's further device without an app: the native Groups client the desktop app ships, spoken to over its pipe as
// the app does. The report always calls it the native client, never an app.
import { randomBytes } from 'node:crypto'
import { Failed, own, within } from './lib.mjs'

const FRAME_JSON = 1

export class NativeDevice {
  /**
   * `folder`: a provisioned client folder (`Server.provision`). `passFor`: gets the pass that a hosted Group needs, as
   * the app around the client would from Plus. `onEvent`: hears what the client tells of its watches.
   */
  constructor({ binary, folder, passFor, onEvent }) {
    this.passFor = passFor
    this.needs = []
    this.process = own(binary, ['stdio'], { cwd: folder, env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
    this.next = 0
    this.waiting = new Map()
    let held = Buffer.alloc(0)
    this.process.child.stdout.on('data', (data) => {
      held = Buffer.concat([held, data])
      while (held.length >= 4 && held.length >= 4 + held.readUInt32BE()) {
        const end = 4 + held.readUInt32BE()
        const reply = JSON.parse(held.subarray(5, end).toString())
        held = held.subarray(end)
        if (reply.ev === 'pass.needed') this.needs.push(reply)
        else if (reply.ev) onEvent?.(reply)
        this.waiting.get(reply.re)?.(reply)
      }
    })
    this.process.child.stdin.on('error', () => {})
    this.ready = this.ask('hello', { version: 2 })
    this.ready.catch(() => {})
  }

  async ask(op, input) {
    const id = ++this.next
    const body = Buffer.from(JSON.stringify({ id, op, input }))
    const head = Buffer.alloc(5)
    head.writeUInt32BE(body.length + 1)
    head[4] = FRAME_JSON
    const answer = new Promise((done) => this.waiting.set(id, done))
    this.process.child.stdin.write(Buffer.concat([head, body]))
    const reply = await within(Promise.race([answer, this.process.ended.then(() => ({ error: 'closed' }))]), 40_000)
    this.waiting.delete(id)
    if (!reply || reply.error) throw Object.assign(new Error(`the native client answered ${op} with ${reply?.error ?? 'nothing'}`), { code: reply?.error })
    return reply.result
  }

  /** A request that lacks a pass gets it and is asked again: a list of Groups, for example, lacks one for each. */
  async request(op, input) {
    await this.ready
    for (let passes = 0; ; passes++) {
      let answer
      let error
      try {
        answer = await this.ask(op, input)
      } catch (failed) {
        error = failed
      }
      // The client also asks some time before a pass runs out, while it still works.
      const needs = this.needs.splice(0)
      if (this.passFor) for (const need of needs) await this.ask('groups.pass.supply', await this.passFor(need))
      if (!error) return answer
      if (error.code !== 'pass_required' || !needs.length || !this.passFor || passes === 3) throw error
    }
  }

  /** Its Groups, each with the ID this client gives it. */
  async groups() {
    const groups = []
    for (let cursor; ; ) {
      const page = await this.request('groups.list', cursor ? { cursor } : {})
      groups.push(...page.groups)
      if (!(cursor = page.next)) return groups
    }
  }
  /** The one of that name, or without a name the first. One that the client could not read is none. */
  async group(name) {
    const listed = await this.groups()
    const group = listed.find((one) => !one.unreachable && (name === undefined || one.name === name))
    // It leaves out a Group that refuses this person, and names one it could not read only once it has read it before.
    const instead = listed.map((one) => `"${one.name}"${one.unreachable ? ` (unreachable: ${one.unreachable})` : ''}`).join(', ')
    if (!group) throw new Error(`the native client lists no Group${name ? ' ' + name : ''}, but ${instead || 'nothing'}`)
    return group
  }

  /** Where to write and read: a channel of a Group, or #general of the first Group. */
  async place({ group, channel = 'general' } = {}) {
    const { groupId, channels } = await this.group(group)
    const found = channels.find(({ name }) => name === channel)
    if (!found) throw new Error(`the native client lists no #${channel}`)
    return { groupId, channelId: found.channelId }
  }

  async messages(where) {
    const { groupId, channelId } = await this.place(where)
    const { members } = await this.request('groups.info', { groupId })
    const { messages } = await this.request('groups.open', { groupId, channelId })
    const names = new Map(members.map((member) => [member.memberId, member.name]))
    return messages.map((message) => ({ id: message.messageId, text: message.text, sender: names.get(message.memberId) }))
  }

  async write(text, where) {
    await this.send({ ...(await this.place(where)), clientMessageId: randomBytes(16).toString('hex'), text, mentions: [] })
  }
  /** Sends exactly this. Given again it is the same message, as an app does that got no answer. */
  send(message) {
    return this.request('groups.send', message)
  }

  async stop() {
    this.process.child.stdin.end()
    await this.process.stop()
  }
}

/**
 * Jo's seat in the conversation when no app can take it: a native client that is used the way the phone is, and is
 * always called what it is. Its restart is a new process on the same files.
 */
export class NativeSeat {
  device = 'native client'
  called = "Jo's native client"
  seenBy = 'native client'

  /** `options`: those of its `NativeDevice`. */
  constructor(options) {
    this.options = options
  }
  openApp() {
    this.client = new NativeDevice(this.options)
  }
  /** `group` and `channel`: where it reads and writes from now on. */
  async openChannel(channel, group) {
    this.where = { group, channel }
    await this.client.place(this.where)
  }
  write(text) {
    return this.client.write(text, this.where)
  }
  /**
   * A message this client could not send. The client does nothing by itself, so the bench keeps the words with the ID of
   * the first try, also while the client is closed, and sends them again when it is asked to. That is what an app around
   * it has to do. It says nothing about what the phone app does.
   */
  async tryToWrite(text) {
    await this.send({ ...(await this.client.place(this.where)), clientMessageId: randomBytes(16).toString('hex'), text, mentions: [] })
  }
  async send(message) {
    this.unsent = undefined
    await this.client.send(message).catch((error) => {
      if (error.code !== 'unavailable') throw error
      this.unsent = message
    })
  }
  retry() {
    return this.send(this.unsent)
  }
  transcript() {
    return this.client.messages(this.where)
  }
  async chat() {
    const rows = await this.transcript()
    const here = this.unsent && (await this.client.place(this.where))
    if (!here || here.groupId !== this.unsent.groupId || here.channelId !== this.unsent.channelId) return rows
    const { text } = this.unsent
    const waiting = { waiting: true, says: 'no answer' }
    // One row for it, also when the server has it. The words are enough to know it by: the bench never writes them twice.
    return rows.some((row) => row.text === text) ? rows.map((row) => (row.text === text ? { ...row, ...waiting } : row)) : [...rows, { sender: 'Jo', text, ...waiting }]
  }
  async closeApp() {
    await this.client?.stop()
  }
}

/**
 * Asks to join the Group by its invite link, as the app's dialog does. Gives the code that whoever approves has to
 * compare, and what finishes the join after that.
 */
export async function askToJoin(device, { link, name }) {
  const operationId = randomBytes(16).toString('hex')
  const { comparison } = await device.request('groups.join', { operationId, locator: link, displayName: name })
  if (!comparison) throw new Failed('the server gave no code for the one who asks to join')
  return { comparison, finish: () => device.request('groups.join.status', { operationId }) }
}

/** Tells a client which hosted Groups its person is in, as Plus lists them, and looks into each. */
export async function findHosted(device, spaces) {
  await device.request('groups.hosted.sync', { spaces: spaces.map((space) => ({ spaceId: space.get(1).toString('hex'), state: space.get(2), epoch: 1, owned: space.get(3) === 'owner' })), complete: true })
  // Its first look at a Group is what lets the device in.
  await device.group()
  for (const { groupId } of await device.groups()) await device.request('groups.info', { groupId })
}

/** Makes a channel for everybody in the Group. */
export async function makeChannel(device, { group, channel }) {
  const { groupId } = await device.group(group)
  const { revision, members } = await device.request('groups.info', { groupId })
  await device.request('groups.channels.create', { groupId, opId: randomBytes(16).toString('hex'), expectedRevision: revision, name: channel, memberIds: members.map(({ memberId }) => memberId), botIds: [] })
}

/** Adds the device of `added` to the person whose device `approver` is, in one Group, as the apps' "Your devices" do. */
export async function addDevice({ approver, added, group: name }) {
  const { groupId, revision } = await approver.group(name)
  const { group, memberId } = await approver.request('groups.devices', { action: 'list', groupId })
  const ask = { action: 'add', operationId: randomBytes(16).toString('hex'), group, memberId }
  const pending = await added.request('groups.devices', ask)
  const { requests } = await approver.request('groups.devices', { action: 'list', groupId })
  const request = requests.find((row) => row.requestId === pending.requestId)
  if (!request || request.comparison !== pending.comparison) throw new Failed('the two devices do not show the same code')
  await approver.request('groups.devices', { action: 'approve', groupId, opId: randomBytes(16).toString('hex'), expectedRevision: revision, requestId: request.requestId })
  const { state } = await added.request('groups.devices', ask)
  if (state !== 'added') throw new Failed(`the second device was not added (${state})`)
}
