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
import { afterAll, describe, expect, it } from 'vitest'
import { outgoingMessageText, qualifyRoutedEvent, qualifyRoutedResult } from '../../../../src/shared/bridge/routedIds'
import { newId } from '../../../../src/shared/net'
import { cleanupAll } from './routerFixture'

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
