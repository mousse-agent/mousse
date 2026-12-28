/**
 * A picture a reply shows by its file's path stays in the chat, whatever becomes of the file: it is kept with the thread
 * once the reply's text is whole, before the agent's next command, and read from there by the reply (`thread.replyImage`).
 *
 * Inputs, as the tests below:
 * - when the file goes or changes: by the same turn's next command, after the turn;
 * - which reply shows it: one before a tool call, the last one, one that was never streamed;
 * - who reads it: a window here, another computer, one that has Full no more, a window after the service started again;
 * - what the reply says of it: its size, or none when its bytes say none;
 * - what is not kept: a file that is no picture, one too large, one in a folder of keys, one that is not there.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { TurnInput, TurnResult, TurnSink } from '../../../../src/mms/harness/adapter'
import { forgetResolvedSensitiveFolders } from '../../../../src/mms/files/sensitiveFolders'
import { MmsRemoteBackend } from '../../../../src/mms/bridge/remote/MmsBackend'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { testHarness } from '../../../../src/mms/run/testkit/harness'
import { shownPicturesOf } from '../../../../src/shared/handedFiles'
import { REPLY_IMAGE_MAX_BYTES } from '../../../../src/shared/replyImages'
import type { ChatMessage } from '../../../../src/shared/types'
import { allow } from '../../../access/modes'
import { PI, ScriptedAdapter } from '../../../run/phase6Fixture'
import { PI_TEST_CAPABILITIES } from '../../../support/piStub'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'

let folder: string
afterEach(async () => {
  vi.unstubAllEnvs()
  forgetResolvedSensitiveFolders()
  await cleanup()
  rmSync(folder, { recursive: true, force: true })
})

const png = (words: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(words)])

/** What a turn does, step by step: writes a reply, or runs a command. */
type Step = { say: string } | { run: () => void | Promise<void> }

/** An agent that streams its replies and runs commands between them; `unstreamed` hands its last words back only. */
class Agent extends ScriptedAdapter {
  steps: Step[] = []
  unstreamed = ''
  constructor() { super('pi', PI_TEST_CAPABILITIES, () => '') }
  override async startTurn(input: TurnInput, sink: TurnSink): Promise<TurnResult> {
    let said = ''
    for (const [index, step] of this.steps.entries()) {
      if ('say' in step) {
        sink.text({ phase: 'start', content: '', contentIndex: index })
        sink.text({ phase: 'delta', content: step.say.slice(0, 5), contentIndex: index })
        sink.text({ phase: 'complete', content: step.say, contentIndex: index })
        said += step.say
      } else {
        const call = { title: 'bash', summary: 'bash', details: [], callId: `call-${index}` }
        sink.tool({ ...call, kind: 'build_tool_call', phase: 'start' })
        // As soon as a model could run it after its words.
        await new Promise((resolve) => setTimeout(resolve, 200))
        await step.run()
        sink.tool({ ...call, kind: 'build_tool_result', phase: 'complete', response: 'done' })
      }
    }
    return { text: said + this.unstreamed, aborted: false, modelName: 'Scripted', totalResponseTimeMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextSignature: 'scripted', nativeMessages: [], providerRef: { instanceId: input.instanceId, provider: input.llmProvider, model: input.model } }
  }
}

async function thread() {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'shown pictures ')))
  const owner = await routedOwner()
  const { mms } = owner.f
  const agent = new Agent()
  mms.orchestrator.setHarness(testHarness({ adapters: [agent], profileHome: mms.threads.lifecycleStore.profileHome }))
  const { id } = mms.threads.createThread('Charts')
  mms.orchestrator.setThreadModelOverride(id, PI)
  const file = (name: string, bytes: Buffer | string = png(name)) => {
    const path = join(folder, name)
    writeFileSync(path, bytes)
    return path
  }
  const turn = async (steps: Step[], unstreamed = '') => {
    Object.assign(agent, { steps, unstreamed })
    await mms.orchestrator.send('Go on', false, { threadId: id, clientRequestId: `send-${Math.random()}` })
  }
  const replies = () => mms.orchestrator.getMessages(id).filter((message) => message.role === 'assistant')
  /** The picture at `path` as the reply that shows it hands it over: its bytes as text, or why not. */
  const shown = async (path: string, from: 'here' | 'there' = 'there') => {
    const messageId = replies().find((message) => message.content.includes(path))!.id
    const params = { threadId: id, messageId, src: path.replace(/ /g, '%20') }
    const reply = from === 'there'
      ? await owner.call('thread.replyImage', params)
      : await dispatchMethod({ mms, globalSequence: () => 0 } as never, 'thread.replyImage', params).then((result) => ({ ok: true as const, result }), (error) => ({ ok: false as const, error }))
    return reply.ok ? Buffer.from((reply.result as { data: string }).data, 'base64').subarray(8).toString() : (reply.error as { code: string }).code
  }
  const kept = () => {
    const at = join(mms.threads.getThreadDir(id), 'shown-files')
    return existsSync(at) ? readdirSync(at).length : 0
  }
  return { owner, mms, id, file, turn, shown, kept, replies }
}
const show = (path: string) => `Here: ![chart](<${path}>)`

it('stays when the turn\'s next command deletes or rewrites it, here, on another computer, and after a restart', async () => {
  const { mms, id, file, turn, shown, replies } = await thread()
  const [gone, rewritten, last, bare] = [file('gone.png'), file('rewritten.png'), file('last.png'), file('bare.png')]
  await turn([
    { say: `${show(gone)} and <img src="${rewritten}">` },
    { run: async () => {
      await vi.waitFor(() => expect(replies()[0]?.shownPictures).toHaveLength(2), 10_000)
      rmSync(gone)
      writeFileSync(rewritten, png('another'))
    } },
    { say: show(last) }
  ], show(bare))
  for (const path of [last, bare]) rmSync(path)
  for (const from of ['here', 'there'] as const) {
    const names = []
    for (const path of [gone, rewritten, last, bare]) names.push(await shown(path, from))
    expect(names, from).toEqual(['gone.png', 'rewritten.png', 'last.png', 'bare.png'])
  }
  // On disk with the turn, so a service that starts again reads the same.
  const saved = await mms.threads.readMessage(id, replies()[0]!.id)
  // Both are copied at the same time, so either may be noted first.
  expect(saved?.shownPictures?.map((picture) => picture.name).sort()).toEqual(['gone.png', 'rewritten.png'])
}, 60_000)

it('says its size with the reply, to a window here, to another computer and to a phone, also once the file is gone', async () => {
  const { owner, mms, id, file, turn, replies } = await thread()
  const head = Buffer.alloc(16)
  head.write('\0\0\0\rIHDR', 'latin1')
  head.writeUInt32BE(1200, 8)
  head.writeUInt32BE(800, 12)
  const [chart, odd] = [file('chart.png', Buffer.concat([png(''), head])), file('odd.png')]
  await turn([{ say: `${show(chart)} and ![odd](<${odd}>)` }])
  rmSync(chart)
  const sizes = (messages: unknown) => (messages as ChatMessage[]).flatMap((message) => shownPicturesOf(message.shownPictures)).map(({ name, width, height }) => [name, width, height]).sort()
  // Its bytes say no size: the picture is kept without one.
  const expected = [['chart.png', 1200, 800], ['odd.png', undefined, undefined]]
  expect(sizes(replies())).toEqual(expected)
  const there = await owner.call('thread.snapshot', { threadId: id })
  expect(there.ok && sizes((there.result as { messages: unknown }).messages)).toEqual(expected)
  expect(sizes([await mms.threads.readMessage(id, replies()[0]!.id)])).toEqual(expected)
  // What a phone gets as it opens the thread.
  expect(sizes((new MmsRemoteBackend(mms).snapshot(id) as { messages: unknown }).messages)).toEqual(expected)
}, 60_000)

it('is read from another computer only while that has Full here', async () => {
  const { owner: { f }, file, turn, shown } = await thread()
  const path = file('chart.png')
  await turn([{ say: show(path) }])
  rmSync(path)
  expect(await shown(path)).toBe('chart.png')
  // Reading alone, in every project: this computer hands over no file by a reply's path.
  allow(f.devices, f.callerNode, 'read')
  await expect(shown(path)).rejects.toMatchObject({ code: 'forbidden' })
}, 60_000)

it('is only a picture of a size a reply shows, outside the folders of keys; anything else stays a link', async () => {
  const { file, turn, kept, shown } = await thread()
  vi.stubEnv('GNUPGHOME', join(folder, 'keys'))
  forgetResolvedSensitiveFolders()
  mkdirSync(join(folder, 'keys'))
  const [words, large, key] = [file('words.png', 'no picture at all'), file('large.png'), file(join('keys', 'key.png'))]
  truncateSync(large, REPLY_IMAGE_MAX_BYTES + 1)
  await turn([{ say: [words, large, key, join(folder, 'missing.png')].map(show).join('\n') }])
  expect(kept()).toBe(0)
  // A window here still shows the large one from where it is.
  expect((await shown(large, 'here')).startsWith('large.png')).toBe(true)
}, 60_000)
