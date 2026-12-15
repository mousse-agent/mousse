/**
 * Thread links in the transcript of a thread that runs on another computer. That computer's agent links its own threads
 * by their own ids (`mousse://thread/<id>`); read here they are qualified with that computer, so the link opens the
 * thread instead of saying it can't be found on this computer. A link a person here wrote to a thread of this computer
 * reaches the owner qualified with this computer, so the owner's agent does not take it for one of its own. A link that
 * names its computer keeps it both ways, this computer's and the owner's too: it is read on that computer or not at all,
 * never as a plain id another computer might list. A run's final reply, which agents here read and may send back, is named the same way.
 * Other text keeps its links as written: a file read from that computer is saved back from here, an edit card shows what
 * the tool wrote, and a commit message is committed as the person wrote it. How a qualified link opens in the chat is
 * `tests/renderer/threadLinks.test.ts`; an agent sending a run's link back is `threadToolsRemote.test.ts`.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { outgoingMessageText, qualifyRoutedEvent, qualifyRoutedResult } from '../../../../src/shared/bridge/routedIds'
import { newId } from '../../../../src/shared/net'
import { cleanupAll, cleanups, linked } from './routerFixture'

afterAll(cleanupAll)

const OWNER = newId('node')
const SELF = newId('node')
const OTHER = newId('node')
const context = { node: OWNER, self: SELF }
const link = (id: string) => `mousse://thread/${id}`
type Loose = any

describe('a thread link in the transcript of a thread on another computer', () => {
  // How a link is written, and whose thread it names, as it is stored there; and as this computer reads it.
  it.each([
    ['a thread of that computer', link('t-plan'), link(`${OWNER}:t-plan`)],
    ['the same, as <…>', `<${link('t-plan')}>`, `<${link(`${OWNER}:t-plan`)}>`],
    ['the same, as a Markdown link', `[the plan](${link('t-plan')})`, `[the plan](${link(`${OWNER}:t-plan`)})`],
    ['the same, with a slash after it', `${link('t-plan')}/`, `${link(`${OWNER}:t-plan`)}/`],
    ['the same, in capitals', 'MOUSSE://THREAD/t-plan', `MOUSSE://THREAD/${OWNER}:t-plan`],
    ['a thread of this computer, named by it', link(`${SELF}:t-here`), link(`${SELF}:t-here`)],
    ['a thread of a third computer', link(`${OTHER}:t-far`), link(`${OTHER}:t-far`)],
    ['an address that names no thread', link('abc:def'), link('abc:def')]
  ])('reads %s', (_case, stored, read) => {
    const out = qualifyRoutedEvent('thread.message', { message: { id: 'm', role: 'assistant', content: `See ${stored}.` } }, context) as Loose
    expect(out.message.content).toBe(`See ${read}.`)
  })

  // A bot tag the agent or the person there wrote names that computer's bot by its own id; read here it is qualified
  // with that computer, so the chat draws that bot. One that names its computer, and any other bot link, stays.
  it.each([
    ['a bot of that computer', '[@Alpha](mousse://bot/bot-alpha)', `[@Alpha](mousse://bot/${OWNER}:bot-alpha)`],
    ['the same, with a slash after it', '[@Alpha](mousse://bot/bot-alpha/)', `[@Alpha](mousse://bot/${OWNER}:bot-alpha/)`],
    ['a bot of this computer, named by it', `[@Beta](mousse://bot/${SELF}:bot-beta)`, `[@Beta](mousse://bot/${SELF}:bot-beta)`],
    ['a bot of a third computer', `[@Comet](mousse://bot/${OTHER}:far)`, `[@Comet](mousse://bot/${OTHER}:far)`],
    ['a plain bot link, not a tag', 'mousse://bot/bot-alpha', 'mousse://bot/bot-alpha'],
    ['a bot message link', 'mousse://bot/bot-alpha/message/m1', 'mousse://bot/bot-alpha/message/m1']
  ])('reads %s', (_case, stored, read) => {
    for (const out of [
      (qualifyRoutedEvent('thread.message', { message: { id: 'm', role: 'assistant', content: `Ask ${stored} and ${link('t-plan')}.` } }, context) as Loose).message.content,
      (qualifyRoutedResult('thread.snapshot', { messages: [{ id: 'm', role: 'user', content: `Ask ${stored} and ${link('t-plan')}.` }] }, context) as Loose).messages[0].content
    ]) expect(out).toBe(`Ask ${read} and ${link(`${OWNER}:t-plan`)}.`)
  })

  // Where in the transcript the agent or the person wrote the link.
  const plain = `See ${link('t-plan')}.`
  const named = `See ${link(`${OWNER}:t-plan`)}.`
  it.each([
    ['a reply', 'thread.message' as const, { message: { id: 'm', role: 'assistant', content: plain } }, (out: Loose) => out.message.content],
    ['its thinking', 'thread.message-updated' as const, { message: { id: 'm', role: 'assistant', kind: 'thinking', content: '', thinking: { content: plain } } }, (out: Loose) => out.message.thinking.content],
    ['its words beside an applet', 'thread.messages' as const, { messages: [{ id: 'm', role: 'assistant', content: plain, presentationParts: [{ type: 'text', text: plain }] }] }, (out: Loose) => out.messages[0].presentationParts[0].text],
    ['a queued message', 'queue.updated' as const, { items: [{ id: 'q', threadId: 't', content: plain }] }, (out: Loose) => out.items[0].content],
    ['a steer', 'turn.steered' as const, { text: plain }, (out: Loose) => out.text]
  ])('names the thread in %s', (_case, type, data, read) => {
    expect(read(qualifyRoutedEvent(type, data, context))).toBe(named)
  })

  it.each([
    ['a page of older messages', 'thread.messages', { messages: [{ id: 'm', role: 'assistant', content: plain }] }, (out: Loose) => out.messages[0].content],
    ['the messages changed since a read', 'thread.changesSince', { messages: [{ id: 'm', role: 'assistant', content: plain }], removed: [] }, (out: Loose) => out.messages[0].content],
    ['the queue', 'queue.list', { items: [{ id: 'q', threadId: 't', content: plain }] }, (out: Loose) => out.items[0].content]
  ])('names the thread in %s', (_case, method, value, read) => {
    expect(read(qualifyRoutedResult(method, value, context))).toBe(named)
  })

  // A run's final reply, as `thread_wait`, a notice and `thread_read` give it to an agent here.
  it.each([
    ['a wait\'s result', 'runs.wait', { status: 'finished', resultText: plain }, (out: Loose) => out.resultText],
    ['a run.result event', 'runs.events', { events: [{ seq: 1, type: 'run.result', payload: { text: plain } }], maxSeq: 1 }, (out: Loose) => out.events[0].payload.text],
    ['a subagent task\'s result', 'runs.events', { events: [{ seq: 1, type: 'delegation.status', payload: { result: { runStatus: 'completed', text: plain } } }], maxSeq: 1 }, (out: Loose) => out.events[0].payload.result.text]
  ])('names the thread in %s', (_case, method, value, read) => {
    expect(read(qualifyRoutedResult(method, value, context))).toBe(named)
  })

  // What a tool read or wrote is shown as it is: the edit card's lines are the file's.
  it.each([
    ['a Write tool\'s file', { toolCall: { title: 'Write', summary: '', details: [], input: { file_path: 'a.md', content: plain } } }, (message: Loose) => message.toolCall.input.content],
    ['a command\'s output', { activity: { kind: 'command', command: 'cat a.md', output: plain, exitCode: 0 } }, (message: Loose) => message.activity.output]
  ])('leaves %s as the tool wrote it', (_case, part, read) => {
    const out = qualifyRoutedEvent('thread.message', { message: { id: 'm', role: 'assistant', kind: 'tool_call', content: '', ...part } }, context) as Loose
    expect(read(out.message)).toBe(plain)
  })

  it('sends a plain link a person here wrote with this computer, keeps every link that names a computer, and reads them back the same', () => {
    const written = `Compare ${link('t-here')} with ${link(`${OWNER}:t-plan`)} and ${link(`${OTHER}:t-far`)}.`
    const sent = outgoingMessageText(written, context)
    // This computer's thread is named with this computer; the owner's own keeps the owner's name, so the owner reads it
    // as its own thread or nothing; a third's is as it was.
    const named = `Compare ${link(`${SELF}:t-here`)} with ${link(`${OWNER}:t-plan`)} and ${link(`${OTHER}:t-far`)}.`
    expect(sent).toBe(named)
    const back = qualifyRoutedResult('thread.messages', { messages: [{ id: 'm', role: 'user', content: sent }] }, context) as Loose
    expect(back.messages[0].content).toBe(named)
    // A run's reply that names either computer, as `thread_wait` gives it here.
    const reply = `Done in ${link(`${OWNER}:t-plan`)}; see ${link(`${SELF}:t-here`)}.`
    expect((qualifyRoutedResult('runs.wait', { status: 'finished', resultText: reply }, context) as Loose).resultText).toBe(reply)
    // A reference block still names things the way each computer does: this computer's thread qualified, the owner's plain.
    const block = (threadId: string) => `[Mousse references data="${encodeURIComponent(JSON.stringify([{ kind: 'thread', threadId }]))}"]`
    expect(outgoingMessageText(`${block('t-here')} ${block(`${OWNER}:t-plan`)}`, context)).toBe(`${block(`${SELF}:t-here`)} ${block('t-plan')}`)
  })
})

describe('through a real owner and caller', () => {
  let t: Awaited<ReturnType<typeof linked>>
  beforeAll(async () => {
    t = await linked()
  }, 120_000)

  it('qualifies the links its agent wrote in what a window reads and is told, and leaves a file it reads as it is', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'routed-thread-links-')))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const project = t.owner.projects.openProject(dir)
    const thread = t.owner.threads.createThread('Planner', project.id, dir, { started: true })
    const child = t.owner.threads.createThread('Child', project.id, dir, { started: true })
    const at = new Date().toISOString()
    const reply = `Started ${link(child.id)}.`
    t.owner.threads.saveThreadData(thread.id, {
      ...t.owner.threads.loadThreadData(thread.id),
      messages: [{ id: 'm1', role: 'assistant', content: reply, timestamp: at }] as never
    })
    const id = t.qualified(thread.id)
    const opened = `Started ${link(t.qualified(child.id))}.`

    // A window opening the thread reads the reply with the link qualified.
    const snapshot = await t.dispatch('thread.snapshot', { threadId: id })
    expect(snapshot.messages.map((message: Loose) => message.content)).toContain(opened)

    // A reply the owner adds while the window watches is told with the link qualified.
    await t.dispatch('threads.focus', { threadId: id })
    const from = t.events.length
    t.owner.orchestrator.emit('thread-message', { threadId: thread.id, message: { id: 'm2', role: 'assistant', content: reply, timestamp: at } })
    await vi.waitFor(() => {
      const told = t.events.slice(from).find((event) => event.type === 'thread.message') as Loose
      expect(told?.data?.message?.content).toBe(opened)
    }, { timeout: 10_000 })

    // A file there that holds a link is read as it is, so saving it from here keeps its bytes. Without the transcript
    // rule this would read `<node>:<id>`, and a save would write that back.
    writeFileSync(join(dir, 'notes.md'), reply)
    const file = await t.dispatch('files.read', { threadId: id, path: 'notes.md' })
    expect(file.content).toBe(reply)
  }, 120_000)

  it('queues a link a person here wrote as this computer\'s thread there, and keeps a link that names the owner as the owner\'s', async () => {
    const thread = t.thread('Queue links')
    const id = t.qualified(thread.id)
    const written = `Compare ${link('t-here')} with ${link(t.qualified('t-there'))}.`
    const queued = await t.dispatch('queue.enqueue', { threadId: id, content: written, requestId: 'links-1' })
    // This computer's thread qualified with this computer; the owner's keeps the owner's name, so an agent there reads it
    // as a thread there or not at all, never as a plain id that some other computer lists. Both read back the same here.
    const named = `Compare ${link(`${t.callerNode}:t-here`)} with ${link(t.qualified('t-there'))}.`
    const kept = t.owner.orchestrator.queueSnapshot(thread.id).items.find((item: Loose) => item.id === queued.item.id)
    expect(kept?.content).toBe(named)
    expect(queued.item.content).toBe(named)
    const listed = await t.dispatch('queue.list', { threadId: id })
    expect(listed.items.find((item: Loose) => item.id === queued.item.id)?.content).toBe(named)
  }, 60_000)

  // Only a chat message is renamed on its way there. A commit message names whatever the person meant and is kept for
  // good, so it is committed as written; the same goes for a saved file and a task's note.
  it('commits a message there as the person wrote it, links and all', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'routed-commit-links-')))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.name', 'T')
    git('config', 'user.email', 't@example.com')
    git('commit', '-q', '--allow-empty', '-m', 'root')
    const project = t.owner.projects.openProject(dir)
    // A thread in the project's own folder, so the change made there is the one it commits.
    const thread = t.owner.threads.createThread('Committer', project.id, dir, { started: true, worktreeEnabled: false })
    writeFileSync(join(dir, 'notes.md'), 'notes\n')
    const message = `Notes for ${link(t.qualified('t-plan'))} and ${link('t-here')}`
    await t.dispatch('git.commit', { threadId: t.qualified(thread.id), message })
    expect(git('log', '-1', '--format=%B').trim()).toBe(message)
  }, 60_000)
})
