/**
 * Thread links that name a computer (`mousse://thread/<node>:<id>`), read and sent between computers paired through the
 * engine, where each computer names the others its own way (a pairing's id is the computer's own). The serving computer
 * says how it names computers (`net.info`'s `names`), and the reading one translates through their helper identities:
 * - its own id: the reader's id for it;
 * - the reader's id there: a plain link, a thread of the reader;
 * - a third computer both know: the reader's id for that computer;
 * and the other way round for the owner's words sent to a bot there, so a link the bot repeats names the same thread.
 * The Mac is paired after the laptop first called the PC, so the names the laptop read then lack it and are read again.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { qualifyId } from '../../../src/shared/threadRef'
import { Fabric, step, type Computer } from './harness'

describe('thread links that name a computer, between computers that name each other their own way', () => {
  const fabric = new Fabric()
  let pc: Computer, laptop: Computer, mac: Computer
  let pcOnLaptop: NodeId, laptopOnPc: NodeId, macOnPc: NodeId, macOnLaptop: NodeId
  let pcSelf: string, laptopSelf: string
  let projectId: string

  beforeAll(async () => {
    pc = await fabric.computer('pc')
    laptop = await fabric.computer('laptop')
    mac = await fabric.computer('mac')
    ;({ callerOnOwner: laptopOnPc, ownerOnCaller: pcOnLaptop } = await fabric.pair(pc, laptop))
    await fabric.settle()
    await fabric.connect(laptop, pcOnLaptop)
    const node = pcOnLaptop
    const project = await step(undefined, () => laptop.dispatch('projects.open', { node, path: fabric.folder() }))
    projectId = (project.project ?? project).id
    ;({ callerOnOwner: macOnPc } = await fabric.pair(pc, mac))
    ;({ callerOnOwner: macOnLaptop } = await fabric.pair(laptop, mac))
    await fabric.settle()
    pcSelf = pc.mms.net.runtime().identity.self()!.node
    laptopSelf = laptop.mms.net.runtime().identity.self()!.node
    // The engine's ids are each computer's own: no two of them name a computer the same way.
    expect(new Set([pcSelf, laptopSelf, pcOnLaptop, laptopOnPc, macOnPc, macOnLaptop]).size).toBe(6)
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  /** The text with every link the PC wrote, and what each must read as on the laptop. */
  const written = () => [
    { there: `mousse://thread/${pcSelf}:t-pc`, here: `mousse://thread/${pcOnLaptop}:t-pc` },
    { there: `mousse://thread/${laptopOnPc}:t-laptop`, here: 'mousse://thread/t-laptop' },
    { there: `mousse://thread/${macOnPc}:t-mac`, here: `mousse://thread/${macOnLaptop}:t-mac` },
    { there: 'mousse://thread/t-plain', here: `mousse://thread/${pcOnLaptop}:t-plain` }
  ]
  const textThere = () => written().map((link) => `${link.there} `).join('and ')

  it('reads the links in a thread of the PC on the laptop as the laptop names their computers', async () => {
    const created = await step(undefined, () => laptop.dispatch('threads.create', { node: pcOnLaptop, name: 'Links', projectId }))
    const threadId = (created.thread ?? created).id as string
    const plain = threadId.slice(threadId.indexOf(':') + 1)
    pc.mms.threads.saveThreadData(plain, {
      ...pc.mms.threads.loadThreadData(plain),
      messages: [{ id: 'm-links', role: 'assistant', content: textThere(), timestamp: new Date().toISOString() }]
    })
    const snapshot = JSON.stringify(await laptop.dispatch('thread.snapshot', { threadId }))
    for (const link of written()) expect(snapshot).toContain(`${link.here} `)
    expect(snapshot).not.toContain(qualifyId(laptopSelf, 't-laptop'))
  }, 120_000)

  describe('in the chat of a bot of the PC', () => {
    let keeper: string
    let q: string
    const chatHere = async (): Promise<string[]> =>
      (await laptop.dispatch('bots.chat.list', { botId: q })).messages.map((message: { text: string }) => message.text)
    const chatThere = (): string[] => pc.mms.personalBots!.service.chatList(keeper, {}).messages.map((message) => message.text)

    beforeAll(async () => {
      vi.spyOn(pc.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
      keeper = (await pc.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Linker', description: 'links', clientRequestId: 'names-bot-1' })).bot.id
      pc.mms.botDeviceAccess.set(keeper, { mode: 'chosen', nodes: [laptopOnPc] })
      q = qualifyId(pcOnLaptop, keeper)
      await vi.waitFor(() => expect(laptop.mms.bridge.remoteBots.row(pcOnLaptop, keeper)?.offline).toBeUndefined(), { timeout: 30_000 })
    }, 60_000)

    it('reads the links the bot wrote as the laptop names their computers', async () => {
      pc.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: textThere() })
      const texts = await chatHere()
      const said = texts.find((text) => text.includes('t-pc'))
      for (const link of written()) expect(said).toContain(`${link.here} `)
    }, 60_000)

    it('sends the owner’s links named as the PC names their computers, and reads them back the same when the bot repeats them', async () => {
      const mine = `mousse://thread/t-fix`
      const far = `mousse://thread/${macOnLaptop}:t-far`
      const theirs = `mousse://thread/${pcOnLaptop}:t-theirs`
      await laptop.dispatch('bots.chat.send', { botId: q, text: `Look at ${mine} and ${far} and ${theirs} now`, clientRequestId: 'names-send-1' })
      // A link to the PC's own thread names the PC by its own id there, which the PC reads as its own thread.
      const sent = `Look at mousse://thread/${laptopOnPc}:t-fix and mousse://thread/${macOnPc}:t-far and mousse://thread/${pcSelf}:t-theirs now`
      expect(chatThere()).toContain(sent)
      // The owner's own message, read back here: every link names the thread the owner meant, the PC's thread included.
      expect(await chatHere()).toContain(`Look at ${mine} and ${far} and ${theirs} now`)
      // The bot repeats what it was told: read on the laptop, each link names the thread the owner meant.
      pc.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: `Repeating: ${sent.slice('Look at '.length)}` })
      expect(await chatHere()).toContain(`Repeating: ${mine} and ${far} and ${theirs} now`)
    }, 60_000)
  })
})
