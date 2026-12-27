// A person's further device without an app: the native Groups client the desktop app ships, spoken to over its pipe as
// the app does. The report always calls it the native client, never an app.
import { randomBytes } from 'node:crypto'
import { Failed, own, within } from './lib.mjs'

const FRAME_JSON = 1

export class NativeDevice {
  /**
   * `folder`: a provisioned client folder (`Server.provision`). `passFor`: gets the pass that a hosted Group needs, as
   * the app around the client would from Plus.
   */
  constructor({ binary, folder, passFor }) {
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

  /** Its only Group, with the ID this client gives it. */
  async group() {
    for (let cursor; ; ) {
      const page = await this.request('groups.list', cursor ? { cursor } : {})
      if (page.groups.length) return page.groups[0]
      if (!(cursor = page.next)) throw new Error('the native client lists no Group')
    }
  }

  async messages() {
    const { groupId, channels } = await this.group()
    const { members } = await this.request('groups.info', { groupId })
    const { messages } = await this.request('groups.open', { groupId, channelId: channels[0].channelId })
    const names = new Map(members.map((member) => [member.memberId, member.name]))
    return messages.map((message) => ({ text: message.text, sender: names.get(message.memberId) }))
  }

  async write(text) {
    const { groupId, channels } = await this.group()
    await this.request('groups.send', { groupId, channelId: channels[0].channelId, clientMessageId: randomBytes(16).toString('hex'), text, mentions: [] })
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
  openChannel() {
    return this.client.group()
  }
  write(text) {
    return this.client.write(text)
  }
  transcript() {
    return this.client.messages()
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

/** Tells a client which hosted Groups its person is in, as Plus lists them, and gives the one there is. */
export async function findHosted(device, spaces) {
  await device.request('groups.hosted.sync', { spaces: spaces.map((space) => ({ spaceId: space.get(1).toString('hex'), state: space.get(2), epoch: 1, owned: space.get(3) === 'owner' })), complete: true })
  // Its first look at the Group is what lets the device in.
  await device.request('groups.info', { groupId: (await device.group()).groupId })
}

/** Adds the device of `added` to the person whose device `approver` is, as the apps' "Your devices" do. */
export async function addDevice({ approver, added }) {
  const { groupId, revision } = await approver.group()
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
