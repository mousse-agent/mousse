import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { PausedRunNotice } from '../../../src/renderer/chat/components/PausedRunNotice'
import { ComposerNoticeProvider, ComposerNoticeSlot, ComposerNoticeSource, type ComposerNoticeProps } from '../../../src/renderer/components/ComposerNotice'
import { BackgroundWorkRow } from '../../../src/renderer/components/BackgroundWorkRow'
import { useAppStore } from '../../../src/renderer/stores/appStore'
import type { SubagentSummary } from '../../../src/shared/subagents'
import type { TurnState } from '../../../src/shared/types'
import '../../../src/renderer/styles/app.css'
import '../../../src/renderer/styles/geist-fonts.css'

/**
 * The bottom of a thread's chat, in the order OrchestratorChat renders it: the notice sources, the background work
 * island, the notice slot, then the composer. Each case sets up subagents (some paused by a usage limit) and notices
 * that belong to nothing of them.
 */
const NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const subagent = (id: string, title: string, state: SubagentSummary['state'], provider: string): SubagentSummary => ({
  childThreadId: id, title, activity: 'idle', state, latestDelegationId: `d-${id}`, unread: false, provider, model: null,
  workspace: null, role: null, createdAt: iso(NOW - 600_000), updatedAt: iso(NOW - 60_000), waitingOn: [], tasks: []
} as unknown as SubagentSummary)
const paused = (id: string, hours: number): TurnState => ({
  threadId: id, turnId: `run:${id}`, phase: 'paused', updatedAt: iso(NOW),
  pause: { runId: `run:${id}`, until: iso(NOW + hours * 3_600_000), estimated: false, autoResume: true, provider: 'claude', limitKind: 'five_hour' }
} as TurnState)

interface Case {
  subagents: SubagentSummary[]
  paused: string[]
  /** Notices that are not about the subagents. */
  notices: ComposerNoticeProps[]
}

const SENT_FAILED: ComposerNoticeProps = { tone: 'error', title: 'Could not send the message. The computer it runs on is offline.', onDismiss: () => undefined, actions: [{ label: 'Retry', onClick: () => undefined }] }
const DRAFT_MOVED: ComposerNoticeProps = { tone: 'info', title: 'Your edit is back in the composer', onDismiss: () => undefined }

const CASES: Record<string, Case> = {
  // The reported case: one subagent paused by a usage limit.
  paused: { subagents: [subagent('c1', 'QUIC consultant (Neon 2)', 'paused', 'claude')], paused: ['c1'], notices: [] },
  // A paused subagent and a notice about something else: that notice keeps its row, and the island stays above it.
  'paused-and-notice': { subagents: [subagent('c1', 'QUIC consultant (Neon 2)', 'paused', 'claude')], paused: ['c1'], notices: [SENT_FAILED] },
  // Several subagents, two of them paused, with an info notice.
  several: {
    subagents: [subagent('c1', 'QUIC consultant (Neon 2)', 'paused', 'claude'), subagent('c2', 'Transport reviewer', 'paused', 'codex'), subagent('c3', 'Docs writer', 'working', 'claude')],
    paused: ['c1', 'c2'],
    notices: [DRAFT_MOVED]
  },
  // No subagent is paused: the island shows as always, above a notice.
  working: { subagents: [subagent('c3', 'Docs writer', 'working', 'claude')], paused: [], notices: [SENT_FAILED] }
}

;(window as unknown as { mousse: unknown }).mousse = {
  orchestrator: { abort: () => undefined },
  threads: { stopBackground: () => undefined },
  subagents: { list: async () => [], onUpdated: () => () => undefined }
}
const client = { resumeNow: async () => undefined, cancel: async () => undefined }
const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => errors.push(event.message))
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))

function Bottom({ entry }: { entry: Case }) {
  return (
    <div className="app">
      <div className="chat-workspace">
        <div className="chat" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', height: 420 }}>
          <div className="chat-input-area">
            <ComposerNoticeProvider>
              <PausedRunNotice threadId="p" client={client} />
              {entry.notices.map((notice, index) => <ComposerNoticeSource key={index} notice={notice} />)}
              <BackgroundWorkRow threadId="p" subagents={entry.subagents} work={undefined} onStopAll={() => undefined} />
              <ComposerNoticeSlot />
              <div data-mousse="composer" className="composer" style={{ minHeight: 96, padding: '12px 14px', boxSizing: 'border-box' }}>Sends into this reply now · Ctrl+Enter sends it after</div>
            </ComposerNoticeProvider>
          </div>
        </div>
      </div>
    </div>
  )
}

const rect = (element: Element | null) => {
  if (!element) return null
  const box = element.getBoundingClientRect()
  return { left: box.left, top: box.top, right: box.right, bottom: box.bottom }
}

;(window as unknown as { qa: unknown }).qa = {
  show: (name: string, width: number) => {
    const entry = CASES[name]!
    document.body.style.width = `${width}px`
    flushSync(() => root.render(<></>))
    useAppStore.setState({
      threads: [{ id: 'p' }, ...entry.subagents.map((sub) => ({ id: sub.childThreadId, lineage: { parentThreadId: 'p', rootThreadId: 'p', relationship: 'subagent' } }))] as never,
      turnStates: Object.fromEntries(entry.paused.map((id) => [id, paused(id, 2 + entry.paused.indexOf(id))]))
    })
    flushSync(() => root.render(<Bottom key={`${name}-${width}`} entry={entry} />))
  },
  ready: () => Boolean(document.querySelector('.bgi .bgi-bar')),
  frames: async (count: number) => { for (let index = 0; index < count; index++) await frame() },
  measure: () => ({
    island: rect(document.querySelector('.bgi')),
    notices: [...document.querySelectorAll('.composer-notice')].map((row) => ({ box: rect(row), text: row.textContent })),
    composer: rect(document.querySelector('.composer')),
    islandNotice: document.querySelector<HTMLElement>('.bgi')?.dataset.notice ?? null,
    islandText: document.querySelector('.bgi-closed')?.textContent ?? '',
    tryNow: rect(document.querySelector('.bgi-notice-btn')),
    noticeText: (() => {
      const text = document.querySelector<HTMLElement>('.bgi-notice-text > span')
      return text ? { width: text.getBoundingClientRect().width, scroll: text.scrollWidth } : null
    })()
  }),
  errors: () => errors,
  unmount: () => root.unmount()
}
