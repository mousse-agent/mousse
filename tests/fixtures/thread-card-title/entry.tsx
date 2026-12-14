import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { ThreadChip } from '../../../src/renderer/components/ThreadChip'
import { ThreadCardBody } from '../../../src/renderer/components/ThreadsSidebar'
import { useAppStore } from '../../../src/renderer/stores/appStore'
import type { Thread } from '../../../src/shared/types'
import '../../../src/renderer/styles/app.css'

const NOW = new Date().toISOString()
const IN_A_DAY = new Date(Date.now() + 24 * 3600_000).toISOString()
const LONG = 'Fix the hover card so a private thread that archives itself shows its lock and clock before a title long enough to need more than three lines of the card to show it whole'
const thread = (id: string, name: string, extra: Partial<Thread> = {}): Thread =>
  ({ id, name, createdAt: NOW, updatedAt: NOW, startedAt: NOW, localOnly: true, expiresAt: IN_A_DAY, ...extra }) as Thread

/** Each thread link's card: a long title (wraps, cut at three lines), a short one, and a title the model still works on. */
const LINKS: Record<string, Thread> = {
  long: thread('t-long', LONG),
  short: thread('t-short', 'Fix login'),
  provisional: thread('t-provisional', 'Fix the login page', { titleSource: 'provisional' }),
}
const ROW = thread('t-row', LONG)
useAppStore.setState({ profileReady: true, threads: [...Object.values(LINKS), ROW] })

const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => errors.push(String(event.error?.stack ?? event.message)))
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
const box = (element: Element) => { const { top, bottom, left, right } = element.getBoundingClientRect(); return { top, bottom, left, right } }

/** The lock, the clock and the title's first line of text inside `title`, and how many lines the title shows. */
function measure(title: HTMLElement) {
  const lock = title.querySelector('[aria-label="Private"]')
  const clock = title.querySelector('.thread-expiry-icon svg')
  const walker = document.createTreeWalker(title, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => node.parentElement?.closest('.sr-only') || !node.textContent?.trim() ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  })
  const text = walker.nextNode()
  const range = document.createRange()
  if (text) range.selectNodeContents(text)
  const first = text ? range.getClientRects()[0] : undefined
  const lineHeight = parseFloat(getComputedStyle(title).lineHeight)
  return {
    lock: lock ? box(lock) : null,
    clock: clock ? box(clock) : null,
    text: first ? { top: first.top, bottom: first.bottom, left: first.left, right: first.right } : null,
    lines: Math.round(title.getBoundingClientRect().height / lineHeight),
    clipped: { vertical: title.scrollHeight > title.clientHeight + 1, sideways: title.scrollWidth > title.clientWidth + 1 },
  }
}

function Page({ link }: { link: Thread }) {
  return (
    <div style={{ padding: '520px 24px 24px' }}>
      <ThreadChip threadId={link.id} />
      <div className="threads-sidebar-thread threads-sidebar-card" style={{ width: 280, marginTop: 24 }}>
        <ThreadCardBody
          thread={ROW}
          threadId={ROW.id}
          isRenaming={false}
          renamingName=""
          isGeneratingTitle={false}
          fullTitle={ROW.name}
          pullRequests={[]}
          onRename={() => {}}
          onCancelRename={() => {}}
        />
      </div>
    </div>
  )
}

;(window as unknown as { qa: unknown }).qa = {
  /** Draws the link of `name` and opens its card as a resting pointer does; reports that card's title and the row's. */
  card: async (name: string) => {
    flushSync(() => root.render(<Page link={LINKS[name]!} />))
    await frame()
    const link = document.querySelector('a.thread-chip')!
    link.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
    for (let index = 0; index < 100 && !document.querySelector('.thread-chip-card'); index++) await wait(20)
    await frame(); await frame()
    const title = document.querySelector<HTMLElement>('.thread-chip-card .threads-sidebar-card-title')
    const row = document.querySelector<HTMLElement>('.threads-sidebar-card > .threads-sidebar-card-body .threads-sidebar-card-title')
    const result = { card: title ? measure(title) : null, row: row ? measure(row) : null }
    link.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }))
    return result
  },
  errors: () => errors,
  unmount: () => root.unmount(),
}
