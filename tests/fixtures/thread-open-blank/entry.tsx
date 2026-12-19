import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { UIMessage } from 'ai'
import { MessageList } from '../../../src/renderer/chat/components/agent-elements/message-list'
import { useAppStore } from '../../../src/renderer/stores/appStore'
import '../../../src/renderer/styles/app.css'
import { setReplyPacing } from '../../../src/renderer/lib/replyPacingSetting'
import { QueuedMessages } from '../../../src/renderer/components/QueuedMessages'
import type { ThreadQueue } from '../../../src/renderer/hooks/useThreadQueue'

// Streamed text shows as it arrives: the reply's line is read on the first frames.
setReplyPacing(false)

useAppStore.setState({ activeThreadId: 'fixture', profileId: 'profile' })

const tool = (id: string, step: number) => ({
  type: 'tool-Bash',
  toolCallId: `${id}-${step}`,
  state: 'output-available',
  input: { command: `npm run step-${step}`, label: `Run step ${step}` },
  output: { stdout: `step ${step} finished`, exitCode: 0 },
})

/**
 * A finished turn that did a lot of work: many tool calls, folded behind its Worked line, and a short answer. Its
 * height estimate counts every call, so it sits far above what the folded row measures.
 */
function turn(thread: string, index: number): UIMessage[] {
  return [
    { id: `${thread}-u-${index}`, role: 'user', parts: [{ type: 'text', text: `Prompt ${index}` }] },
    ...Array.from({ length: 4 }, (_, message) => ({
      id: `${thread}-w-${index}-${message}`,
      role: 'assistant',
      parts: Array.from({ length: 6 }, (_, step) => tool(`${thread}-${index}-${message}`, step)),
    })),
    { id: `${thread}-a-${index}`, role: 'assistant', parts: [{ type: 'text', text: `Answer ${index}: done.` }] },
  ] as UIMessage[]
}

/** A thread of `count` turns whose last turn is still running: its prompt and the start of its reply. */
function thread(name: string, count: number, prompt?: string): UIMessage[] {
  const finished = Array.from({ length: count - 1 }, (_, index) => turn(name, index)).flat()
  return [
    ...finished,
    {
      id: `${name}-u-live`,
      role: 'user',
      parts: [{ type: 'text', text: prompt ?? 'Keep going' }],
      ...(prompt && { metadata: { origin: { kind: 'agent', threadId: 'parent' } } }),
    },
    { id: `${name}-a-live`, role: 'assistant', parts: [{ type: 'text', text: 'Working on it: live-reply-sentinel' }] },
  ] as UIMessage[]
}

const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => {
  if (event.message === 'ResizeObserver loop completed with undelivered notifications.') event.preventDefault()
  else errors.push(event.message)
})
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
const container = () => document.querySelector<HTMLElement>('.an-message-list')!

/** What the transcript shows: rows that reach into its viewport, the space under the content, the live reply's place. */
function view() {
  const box = container().getBoundingClientRect()
  const rows = [...container().querySelectorAll<HTMLElement>('[data-turn-key]')].filter((row) => {
    const rect = row.getBoundingClientRect()
    return rect.bottom > box.top && rect.top < box.bottom
  })
  const reserve = container().querySelector<HTMLElement>('[data-end-reserve]')?.getBoundingClientRect().height ?? 0
  let live: number | null = null
  const walker = document.createTreeWalker(container(), NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.includes('live-reply-sentinel')) live = node.parentElement!.getBoundingClientRect().bottom - box.top
  }
  const promptFolded = [...container().querySelectorAll('button')].some((button) => button.textContent === 'Show full message')
  return { rowsInView: rows.length, reserve: Math.round(reserve), live, clientHeight: container().clientHeight, windowed: container().dataset.windowed === 'true', promptFolded }
}

/** A queue holding one long message, as the composer queues a follow-up while the turn runs. */
function queueOf(name: string): ThreadQueue {
  const noop = () => {}
  const later = async () => {}
  return {
    threadId: name,
    items: [{
      id: `${name}-queued`,
      threadId: name,
      content: 'A follow-up queued while the reply runs, long enough to wrap onto several lines. '.repeat(8),
      enqueuedAt: new Date(0).toISOString(),
      order: 0,
      intent: 'normal',
      state: 'pending',
    }],
    opening: null,
    busyIds: {},
    error: null,
    clearError: noop,
    notice: null,
    clearNotice: noop,
    draftMoved: false,
    dismissDraftMoved: noop,
    editDraft: null,
    startEdit: noop,
    updateEdit: noop,
    closeEdit: noop,
    hold: null,
    steer: later,
    beginComposerSteer: () => null,
    endComposerSteer: noop,
    steersOnTheWay: [],
    sendingNext: new Set(),
    remove: later,
    reorder: later,
    edit: async () => 'saved',
  } as ThreadQueue
}

function render(name: string, messages: UIMessage[], width: number, openingTurn?: { runId: string }, queue?: ThreadQueue) {
  flushSync(() =>
    root.render(
      <div style={{ height: 760, width, display: 'flex', flexDirection: 'column' }}>
        <MessageList key={name} messages={messages} status="streaming" threadId={name} openingTurn={openingTurn ?? null} afterTurns={queue ? <QueuedMessages queue={queue} /> : undefined} />
      </div>,
    ),
  )
}

async function sampleFrames(frames: number) {
  const samples = [view()]
  for (let index = 0; index < frames; index++) {
    await frame()
    samples.push(view())
  }
  return samples
}

;(window as unknown as { qa: unknown }).qa = {
  /** Opens thread `name` the way a switch does: a new transcript for it, mounted with its turns. Samples every frame. */
  open: async (name: string, count: number, frames: number) => {
    render(name, thread(name, count), 900)
    return sampleFrames(frames)
  },
  /**
   * Opens running thread `name` whole, then shows only its newest part, which starts inside the running turn (after
   * its prompt and some of its work): the turn shows without its prompt, under another key. With `opening`, the run
   * of that prompt is still opening, so a Starting row stands under the turn once its prompt is gone. Samples every
   * frame.
   */
  openNewestPart: async (name: string, count: number, frames: number, opening = false) => {
    const run = opening ? { runId: `${name}-run` } : undefined
    const all = thread(name, count).map((message) =>
      run && message.id === `${name}-u-live` ? ({ ...message, turnId: run.runId } as UIMessage) : message,
    )
    const live = all.findIndex((message) => message.id === `${name}-u-live`)
    const work = Array.from({ length: 12 }, (_, step) => ({
      id: `${name}-lw-${step}`,
      role: 'assistant',
      parts: [{ type: 'text', text: `Step ${step} notes.` }, tool(`${name}-live`, step)],
    })) as UIMessage[]
    const whole = [...all.slice(0, live + 1), ...work, ...all.slice(live + 1)]
    render(name, whole, 900, run)
    await frame()
    await frame()
    render(name, whole.slice(live + 1 + 6), 900, run)
    return sampleFrames(frames)
  },
  /**
   * Opens running thread `name` with a long reply, narrows it as the side panel opening beside it does, then widens it
   * back as the panel closes: the reply wraps onto fewer lines and the content gets shorter. Samples every frame after
   * the panel closes. With `queued`, a long message waits in the queue under the reply and wraps again too.
   */
  panelOpenClose: async (name: string, frames: number, queued = false) => {
    const paragraph = 'The reply wraps onto more lines while the side panel takes room beside the conversation. '.repeat(6)
    const messages = thread(name, 3).map((message) =>
      message.id === `${name}-a-live`
        ? ({ ...message, parts: [{ type: 'text', text: `${Array.from({ length: 12 }, () => paragraph).join('\n\n')}\n\nWorking on it: live-reply-sentinel` }] } as UIMessage)
        : message,
    )
    const queue = queued ? queueOf(name) : undefined
    render(name, messages, 900, undefined, queue)
    for (let index = 0; index < 10; index++) await frame()
    render(name, messages, 440, undefined, queue)
    for (let index = 0; index < 10; index++) await frame()
    render(name, messages, 900, undefined, queue)
    return sampleFrames(frames)
  },
  openSubagent: async () => {
    const name = 'subagent'
    render(name, [], 440)
    await frame()
    await frame()
    const prompt = 'Check how the running subagent transcript opens.\n'.repeat(80)
    render(name, thread(name, 1, prompt), 440)
    return sampleFrames(8)
  },
  errors: () => errors,
  unmount: () => root.unmount(),
}
