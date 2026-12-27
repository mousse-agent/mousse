/**
 * A fork keeps the files of the conversation it carries: a person's (`[Attached files: …]`), and an agent's (`files_attach`,
 * and a picture its reply shows), whichever thread is deleted.
 *
 * Inputs, as the tests below:
 * - which thread is deleted: the source, the fork, the source and then the fork it was forked from again;
 * - when: before the fork's first message, whose turn is handed the conversation, or not at all;
 * - who opens the file: a window here, another computer;
 * - the disk: it links files, it can't, it has no room;
 * - what a path in a message may be: a kept file, one that is gone, a link put in its place, another thread's file.
 */
import { mkdirSync, mkdtempSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const disk = vi.hoisted(() => ({ links: true, free: undefined as undefined | number }))
vi.mock('node:fs/promises', async (actual) => {
  const real = await actual<typeof import('node:fs/promises')>()
  const link: typeof real.link = async (...args) => {
    if (!disk.links) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    return real.link(...args)
  }
  return { ...real, default: { ...real, link }, link }
})
vi.mock('node:fs', async (actual) => {
  const real = await actual<typeof import('node:fs')>()
  const statfsSync = ((...args: Parameters<typeof real.statfsSync>) =>
    disk.free === undefined ? real.statfsSync(...args) : { bavail: disk.free, bsize: 1 }) as typeof real.statfsSync
  return { ...real, default: { ...real, statfsSync }, statfsSync }
})

import { checkHandedFiles } from '../../../../src/mms/handedFiles/attach'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { testHarness } from '../../../../src/mms/run/testkit/harness'
import { forkThreadFiles, keepAttachedFile, threadFilesFolder } from '../../../../src/mms/threadFiles/keepCopy'
import { keepShownPicture } from '../../../../src/mms/threadFiles/shownPictures'
import { attachedFilesIn, formatAttachedFilesMarker } from '../../../../src/shared/attachedFilesMarker'
import type { HandedFileNow } from '../../../../src/shared/handedFiles'
import type { ChatMessage } from '../../../../src/shared/types'
import { PI, piAdapter } from '../../../run/phase6Fixture'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'

let folder: string
afterEach(async () => {
  Object.assign(disk, { links: true, free: undefined })
  await cleanup()
  rmSync(folder, { recursive: true, force: true })
})

const PLAN = 'plan, as the person sent it'
const REPORT = 'report, as the agent made it'
const CHART = '\x89PNG\r\n\x1a\nchart, as the agent drew it'

/** `threadId` gets a message with a person's file and a reply with an agent's and its picture, all gone from where they were since. */
async function conversation(threadId: string, threadDir: string): Promise<ChatMessage[]> {
  const [plan, report] = [join(folder, 'plan (v2).txt'), join(folder, 'report.md')]
  writeFileSync(plan, PLAN)
  writeFileSync(report, REPORT)
  const kept = await keepAttachedFile({ threadId, threadDir, path: plan })
  const { files } = await checkHandedFiles({ files: [{ path: report }] }, { held: [], threadDir, newId: () => 'hf_1' })
  const chart = join(folder, 'chart.png')
  writeFileSync(chart, CHART, 'latin1')
  const picture = await keepShownPicture(threadDir, chart)
  for (const path of [plan, report, chart]) rmSync(path)
  return [
    { id: 'm-1', role: 'user', content: `Work this out\n\n${formatAttachedFilesMarker([{ name: 'plan (v2).txt', path: kept }])}` },
    { id: 'm-2', role: 'assistant', content: `![](<${chart}>) From [the plan](${kept}).`, handedFiles: files, shownPictures: [picture] }
  ].map((message, index) => ({ ...message, timestamp: new Date(Date.UTC(2026, 11, 4, 0, index)).toISOString() })) as ChatMessage[]
}

describe('a fork of a thread with files', () => {
  async function forked() {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'fork files ')))
    const owner = await routedOwner()
    const { mms } = owner.f
    const pi = piAdapter(() => 'done')
    mms.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: mms.threads.lifecycleStore.profileHome }))
    const source = mms.threads.createThread('Source')
    mms.orchestrator.setThreadModelOverride(source.id, PI)
    mms.orchestrator.getOrCreateSession(source.id).messages = await conversation(source.id, mms.threads.getThreadDir(source.id))
        const local = { mms, globalSequence: () => 0 } as never
    const fork = async (sourceThreadId: string) => ((await dispatchMethod(local, 'thread.fork', { sourceThreadId })) as { threadId: string }).threadId
    const send = (content: string, threadId: string) => mms.orchestrator.send(content, false, { threadId, clientRequestId: `send:${threadId}:${content}` })
    const remove = async (threadId: string) => {
      const threadDir = mms.threads.getThreadDir(threadId)
      await dispatchMethod(local, 'threads.archive', { threadId, archived: true })
      await dispatchMethod(local, 'threads.delete', { threadId })
      await vi.waitFor(() => expect(existsSync(threadDir)).toBe(false))
    }
    await send('And then?', source.id)
    /** The bytes of the thread's two files as its messages name them, for a window here and for another computer. */
    const opened = async (threadId: string) => {
      const messages = mms.orchestrator.getMessages(threadId)
      const path = attachedFilesIn(messages.find((message) => message.role === 'user')!.content)[0]!.path!
      const reply = messages.find((message) => message.handedFiles)!
      const states = (await dispatchMethod(local, 'thread.handedFileStates', { threadId, messageId: reply.id })) as { files: HandedFileNow[] }
      const text = async (method: string, params: Record<string, unknown>) => {
        const page = await owner.ok(method, { threadId, ...params })
        return Buffer.from((page.dataB64 ?? page.data) as string, 'base64').toString('latin1')
      }
      return {
        here: [readFileSync(path, 'utf8'), readFileSync(states.files[0]!.path!, 'utf8')],
        there: [await text('thread.attachedFile', { path }), await text('thread.handedFile', { messageId: reply.id, fileId: 'hf_1' })],
        picture: await text('thread.replyImage', { messageId: reply.id, src: reply.shownPictures![0]!.path }),
        linked: /\[the plan\]\((.*)\)\.$/.exec(reply.content)![1] === path
      }
    }
    const all = { here: [PLAN, REPORT], there: [PLAN, REPORT], picture: CHART, linked: true }
    return { mms, pi, source, fork, send, remove, opened, all }
  }

  it('opens them all once the source is deleted, and so does a fork of the fork', async () => {
    const { source, fork, send, remove, opened, all } = await forked()
    const first = await fork(source.id)
    expect(await opened(first)).toEqual(all)
    await remove(source.id)
    expect(await opened(first)).toEqual(all)
    await send('And in the fork?', first)
    const second = await fork(first)
    await remove(first)
    expect(await opened(second)).toEqual(all)
  }, 120_000)

  it('takes none from the source when the fork is deleted', async () => {
    const { source, fork, remove, opened, all } = await forked()
    await remove(await fork(source.id))
    expect(await opened(source.id)).toEqual(all)
  }, 120_000)

  it.each([['is still there', false], ['was deleted before it', true]])('hands its first turn the conversation with its own files when the source %s', async (_source, deleted) => {
    const { mms, pi, source, fork, send, remove } = await forked()
    const id = await fork(source.id)
    const path = attachedFilesIn(mms.orchestrator.getMessages(id)[0]!.content)[0]!.path!
    if (deleted) await remove(source.id)
    await send('Go on', id)
    // Everything the turn gives the model: its prompt, and the history beside it.
    const turn = JSON.stringify(pi.turns.at(-1))
    expect(turn).toContain(JSON.stringify(`plan (v2).txt (${path})`).slice(1, -1))
    expect(turn).not.toContain(source.id)
    expect(readFileSync(path, 'utf8')).toBe(PLAN)
  }, 120_000)
})

describe('the files a fork gets', () => {
  async function threads() {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'fork files ')))
    const place = (threadId: string) => {
      const threadDir = join(folder, 'home', threadId)
      mkdirSync(threadDir, { recursive: true })
      return { threadId, threadDir }
    }
    const source = place('source')
    const messages = await conversation('source', source.threadDir)
    return { source, fork: place('fork'), place, messages }
  }
  const files = (threadDir: string) => (existsSync(threadDir) ? readdirSync(threadDir, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()) : [])
    .map((entry) => join(entry.parentPath, entry.name))
  const pathIn = (message: ChatMessage) => attachedFilesIn(message.content)[0]!.path!

  it.each([['links files', true], ['can\'t link files', false]])('are its own on a disk that %s', async (_disk, links) => {
    disk.links = links
    const { source, fork, messages } = await threads()
    const kept = messages[1]!.handedFiles![0]!.kept!
    const carried = (await forkThreadFiles(source, fork, messages))!
    const [here, there] = [source, fork].map(({ threadDir }) => join(threadDir, 'shown-files', ...kept.split('/')))
    expect(files(fork.threadDir)).toHaveLength(3)
    expect(readFileSync(there!, 'utf8')).toBe(REPORT)
    // Linked, the agent's file takes no space; the two names are one file.
    expect(statSync(here!).ino === statSync(there!).ino).toBe(links)
    // An agent of the fork may change the person's file: the source's stays as it was sent.
    writeFileSync(pathIn(carried[0]!), 'changed in the fork')
    expect(readFileSync(pathIn(messages[0]!), 'utf8')).toBe(PLAN)
    rmSync(source.threadDir, { recursive: true })
    expect(readFileSync(there!, 'utf8')).toBe(REPORT)
  })

  it('stay the source\'s when the disk has no room for a copy, with nothing half written', async () => {
    const { source, fork, messages } = await threads()
    disk.free = 0
    expect(await forkThreadFiles(source, fork, messages)).toBeUndefined()
    // The agent's needs no room.
    expect(files(fork.threadDir).map((path) => basename(path)).sort()).toEqual(['chart.png', 'report.md'])
  })

  it('are only plain files of the source, whatever a message names', async () => {
    const { source, fork, place, messages } = await threads()
    const secret = join(folder, 'secret.txt')
    writeFileSync(secret, 'nobody sent this')
    const own = threadFilesFolder('source', source.threadDir)
    if (process.platform !== 'win32') symlinkSync(secret, join(own, 'aaaaaaaa-link.txt'))
    const other = await keepAttachedFile({ ...place('other'), path: secret })
    const names = [secret, other, join(own, 'aaaaaaaa-link.txt'), join(own, 'bbbbbbbb-gone.txt'), `${own}/../source`]
    const text = formatAttachedFilesMarker(names.map((path) => ({ name: basename(path), path })))
    expect(await forkThreadFiles(source, fork, [{ ...messages[0]!, content: text }])).toBeUndefined()
    expect(files(fork.threadDir)).toEqual([])
  })
})
