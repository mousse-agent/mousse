import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { UIMessage } from 'ai'
import { MessageList } from '../../../src/renderer/chat/components/agent-elements/message-list'
import { createPillRoom, PillRoomProvider } from '../../../src/renderer/chat/components/agent-elements/composer-pill-room'
import { useAppStore } from '../../../src/renderer/stores/appStore'
import '../../../src/renderer/styles/app.css'
import { setReplyPacing } from '../../../src/renderer/lib/replyPacingSetting'

// Streamed text shows as it arrives.
setReplyPacing(false)

useAppStore.setState({ activeThreadId: 'fixture', profileId: 'profile' })

const prose = (seed: number, words: number) =>
  Array.from({ length: words }, (_, index) => ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'][(seed + index * 7) % 8]).join(' ')

const tool = (id: string, step: number) => ({
  type: 'tool-Bash',
  toolCallId: `${id}-${step}`,
  state: 'output-available',
  input: { command: `npm run step-${step}`, label: `Run step ${step}` },
  output: { stdout: `step ${step} finished`, exitCode: 0 },
})

/** A finished turn: a prompt, a little work and an answer of a few paragraphs. */
function turn(thread: string, index: number): UIMessage[] {
  return [
    { id: `${thread}-u-${index}`, role: 'user', parts: [{ type: 'text', text: `Prompt ${index}` }] },
    { id: `${thread}-w-${index}`, role: 'assistant', parts: [tool(`${thread}-${index}`, 0), tool(`${thread}-${index}`, 1)] },
    {
      id: `${thread}-a-${index}`,
      role: 'assistant',
      parts: [{ type: 'text', text: Array.from({ length: 2 + (index % 3) }, (_, p) => `turn-${index}-${p} ${prose(index + p, 60)}`).join('\n\n') }],
    },
  ] as UIMessage[]
}

/** A long message: `paragraphs` paragraphs, each marked so a test can find it. */
const long = (tag: string, paragraphs: number) =>
  Array.from({ length: paragraphs }, (_, p) => `${tag}-${p} ${prose(p, 50)}`).join('\n\n')

/** A long message that answers `count` quotes one by one, each quote a pill in the bubble. */
const quoted = (count: number) =>
  Array.from({ length: count }, (_, index) => `> quote-${index} ${prose(index, 24)}\n\n${prose(index + 3, 16)}`).join('\n\n')

type Scenario = {
  /** The thread opens at its newest page with older messages above it (the transcript is tail-anchored). */
  earlier?: boolean
  /** Where the reader is when the change comes: at the end, a little up from it, or far up in the thread. */
  at: 'end' | 'near' | 'far'
  /** What comes. */
  change: 'turn-end-fold' | 'turn-end-fold-queued' | 'steer-agent' | 'steer-own' | 'steer-quotes' | 'own-turn-quotes' | 'show-less' | 'agent-turn' | 'long-reply-then-end'
}

/** The pill above the composer changes the room it takes from the end while the reader is up in the thread. */
type PillScenario = {
  /** The room before and after. */
  from: number
  to: number
  /** How far up from the end the reader is when it changes. */
  up: number
  /** The reader is at the end when it changes, and goes up only this many frames later. */
  leavesAt?: number
  /** The reader scrolls to the end this many frames after the change; not at all without it. */
  returnsAt?: number
}

const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => {
  if (event.message === 'ResizeObserver loop completed with undelivered notifications.') event.preventDefault()
  else errors.push(event.message)
})
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
const frames = async (count: number) => {
  for (let index = 0; index < count; index++) await frame()
}
const container = () => document.querySelector<HTMLElement>('.an-message-list')!

/**
 * What the transcript shows: the longest run of its viewport (px) that no turn row, queued message or Starting row
 * covers, where the reader is, and where the row they read sits.
 */
function view(readKey: string | null) {
  const list = container()
  const box = list.getBoundingClientRect()
  const covers = [...list.querySelectorAll<HTMLElement>('[data-turn-key], [data-after-turns] > *')].map((el) => el.getBoundingClientRect())
  let blank = 0
  let run = 0
  for (let y = box.top; y < box.bottom; y += 4) {
    // Within a row, or in the gap between two rows.
    const covered = covers.some((rect) => y >= rect.top - 32 && y <= rect.bottom + 32)
    run = covered ? 0 : run + 4
    blank = Math.max(blank, run)
  }
  const reserve = list.querySelector<HTMLElement>('[data-end-reserve]')?.getBoundingClientRect().height ?? 0
  const read = readKey ? list.querySelector<HTMLElement>(`[data-turn-key="${CSS.escape(readKey)}"]`) : null
  return {
    blank,
    reserve: Math.round(reserve),
    scrollTop: Math.round(list.scrollTop),
    distEnd: Math.round(list.scrollHeight - list.scrollTop - list.clientHeight),
    following: list.hasAttribute('data-following-end'),
    readTop: read ? Math.round(read.getBoundingClientRect().top - box.top) : null,
  }
}

function render(name: string, messages: UIMessage[], status: 'streaming' | 'ready', queued: boolean) {
  const afterTurns = queued ? <div style={{ height: 60 }}>Queued: next message</div> : undefined
  flushSync(() =>
    root.render(
      <div style={{ height: 760, width: 900, display: 'flex', flexDirection: 'column' }}>
        <PillRoomProvider value={pillRoom}>
          <MessageList key={name} messages={messages} status={status} threadId={name} afterTurns={afterTurns} />
        </PillRoomProvider>
      </div>,
    ),
  )
}

let scenarioCount = 0
const pillRoom = createPillRoom()

;(window as unknown as { qa: unknown }).qa = {
  run: async (scenario: Scenario) => {
    const name = `thread-${scenarioCount++}`
    const count = 120
    const history = Array.from({ length: count - 1 }, (_, index) => turn(name, index)).flat()
    const prompt = { id: `${name}-u-live`, role: 'user', parts: [{ type: 'text', text: 'Keep going' }] } as UIMessage
    // The running turn: a long note the agent wrote between its steps, a step, and the start of its answer.
    const note = { id: `${name}-note`, role: 'assistant', parts: [{ type: 'text', text: long('note', 40) }] } as UIMessage
    const step = { id: `${name}-step`, role: 'assistant', parts: [tool(`${name}-live`, 0)] } as UIMessage
    const answer = { id: `${name}-answer`, role: 'assistant', parts: [{ type: 'text', text: 'answer-start Here is what I found.' }] } as UIMessage
    const queued = scenario.change === 'turn-end-fold-queued'
    let messages: UIMessage[] =
      scenario.change !== 'turn-end-fold' && scenario.change !== 'turn-end-fold-queued'
        ? [...history, prompt, { ...answer, parts: [{ type: 'text', text: 'Working on it.' }] } as UIMessage]
        : [...history, prompt, note, step, answer]
    useAppStore.setState({
      activeThreadId: name,
      earlierByThread: scenario.earlier ? { [name]: { before: `${name}-u-0`, count: 200 } } : {},
    })
    render(name, messages, 'streaming', queued)
    await frames(8)
    const list = container()
    let readKey: string | null = null
    if (scenario.at !== 'end') {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }))
      list.scrollTop =
        scenario.at === 'near' ? list.scrollTop - 300 : Math.round((list.scrollHeight - list.clientHeight) * 0.45)
      await frames(6)
      const box = list.getBoundingClientRect()
      const read = [...list.querySelectorAll<HTMLElement>('[data-turn-key]')].find((row) => row.getBoundingClientRect().bottom > box.top + 40)
      readKey = read?.dataset.turnKey ?? null
    }
    const before = view(readKey)
    const samples: ReturnType<typeof view>[] = []
    const sample = async (count: number) => {
      for (let index = 0; index < count; index++) {
        await frame()
        samples.push(view(readKey))
      }
    }
    switch (scenario.change) {
      case 'turn-end-fold':
      case 'turn-end-fold-queued':
        render(name, messages, 'ready', queued)
        await sample(40)
        break
      case 'long-reply-then-end':
        // The rest of a long reply arrives at once (a synced copy), and the turn ends a moment later.
        messages = [...messages.slice(0, -1), note, step, answer]
        render(name, messages, 'streaming', false)
        await sample(6)
        render(name, messages, 'ready', false)
        await sample(40)
        break
      case 'steer-agent':
      case 'steer-own':
      case 'steer-quotes': {
        // A long message steered into the running reply: another agent's, or the person's own, plain or full of quotes.
        const steered = {
          id: `${name}-steer`,
          role: 'user',
          parts: [{ type: 'text', text: scenario.change === 'steer-quotes' ? quoted(16) : long('steer', 30) }],
          metadata: { steered: true, ...(scenario.change === 'steer-agent' && { origin: { kind: 'agent', threadId: 'other' } }) },
        } as unknown as UIMessage
        messages = [...messages, steered]
        render(name, messages, 'streaming', false)
        await sample(40)
        break
      }
      case 'show-less': {
        // The person opens a long message steered into the running reply, then folds it again with Show less.
        const steered = {
          id: `${name}-steer`,
          role: 'user',
          parts: [{ type: 'text', text: long('steer', 30) }],
          metadata: { steered: true },
        } as unknown as UIMessage
        messages = [...messages, steered]
        render(name, messages, 'streaming', false)
        await frames(4)
        const toggle = () => [...list.querySelectorAll<HTMLButtonElement>('button.chat-user-fold')].at(-1)!
        toggle().click()
        await frames(4)
        list.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }))
        list.scrollTop = list.scrollHeight
        await frames(4)
        toggle().click()
        await sample(40)
        break
      }
      case 'agent-turn':
      case 'own-turn-quotes': {
        // A long message starts a new turn of this thread: another agent's, or the person's own, full of quotes.
        const finished = messages
        render(name, finished, 'ready', false)
        await frames(4)
        const incoming = {
          id: scenario.change === 'agent-turn' ? `${name}-u-agent` : `optimistic:${name}-u-own`,
          role: 'user',
          ...(scenario.change === 'agent-turn'
            ? { parts: [{ type: 'text', text: long('agent', 30) }], metadata: { origin: { kind: 'agent', threadId: 'other' } } }
            : { parts: [{ type: 'text', text: quoted(16) }] }),
        } as unknown as UIMessage
        messages = [...finished, incoming]
        render(name, messages, 'streaming', false)
        await sample(40)
        break
      }
    }
    return { before, samples }
  },
  runPill: async ({ from, to, up, leavesAt, returnsAt }: PillScenario) => {
    const name = `thread-${scenarioCount++}`
    const reply = (paragraphs: number) =>
      ({ id: `${name}-answer`, role: 'assistant', parts: [{ type: 'text', text: long('answer', paragraphs) }] }) as UIMessage
    const history = [...Array.from({ length: 10 }, (_, index) => turn(name, index)).flat(), { id: `${name}-u-live`, role: 'user', parts: [{ type: 'text', text: 'Keep going' }] } as UIMessage]
    useAppStore.setState({ activeThreadId: name, earlierByThread: {} })
    pillRoom.set(from)
    render(name, [...history, reply(12)], 'streaming', false)
    await frames(8)
    const list = container()
    const atStart = view(null)
    const leave = () => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }))
      list.scrollTop -= up
    }
    if (leavesAt === undefined) leave()
    // Past the time in which a scroll still counts as the list's own.
    await new Promise((done) => setTimeout(done, 200))
    await frames(2)
    const before = view(null)
    pillRoom.set(to)
    for (let index = 0; index < 40; index++) {
      if (index === leavesAt) leave()
      if (index === returnsAt) {
        list.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }))
        list.scrollTop = list.scrollHeight
      }
      await frame()
    }
    const settled = view(null)
    // The reply goes on.
    render(name, [...history, reply(16)], 'streaming', false)
    await frames(8)
    return { atStart, before, settled, after: view(null) }
  },
  errors: () => errors,
  unmount: () => root.unmount(),
}
