// @vitest-environment jsdom
/**
 * The thread side card's Scheduled jobs: the jobs the thread's agent made, from the thread's background work (the
 * picture the daemon pushes, `thread.backgroundWork`). One row each with its name, cadence and next run or Paused; a
 * row opens its job in Automations; nothing shows for a thread that made none. Where the section sits is checked in the
 * real app (screenshot on the PR).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScheduledJobsSection } from '../../src/renderer/components/sideCard/ScheduledJobsSection'
import { useInboxStore } from '../../src/renderer/components/automations/inbox/inboxStore'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ThreadBackgroundWork } from '../../src/shared/backgroundWork'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const appInitial = useAppStore.getInitialState()
const inboxInitial = useInboxStore.getInitialState()
const AT = '2026-12-04T10:00:00.000Z'
const thread = (id: string, extra: Partial<Thread> = {}) => ({ id, name: id, createdAt: AT, updatedAt: AT, ...extra }) as Thread
const work = (threadId: string, jobs: ThreadBackgroundWork['jobs']): ThreadBackgroundWork => ({ threadId, items: [], providerWork: false, ...(jobs ? { jobs } : {}) })

let host: HTMLElement
let root: Root
let pictures: Record<string, ThreadBackgroundWork>
const text = () => host.textContent?.replace(/\s+/g, ' ').trim() ?? ''

beforeEach(() => {
  pictures = {}
  ;(window as unknown as { mousse: unknown }).mousse = {
    threads: { backgroundWork: vi.fn(async (id: string) => pictures[id] ?? work(id, undefined)), onBackgroundWork: () => () => undefined }
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(appInitial)
  useInboxStore.setState(inboxInitial)
})

const render = async (threadId: string) => {
  await act(async () => root.render(createElement(ScheduledJobsSection, { threadId, projectId: null })))
}

describe('the side card\'s Scheduled jobs', () => {
  it('lists each job the thread made with its cadence and next run or Paused; a row opens the job in Automations', async () => {
    const next = new Date(Date.now() + 2 * 3_600_000).toISOString()
    pictures.t1 = work('t1', [
      { id: 'job-1', name: 'Check the nightly build', schedule: { kind: 'interval', minutes: 120 }, nextRunAt: next },
      { id: 'job-2', name: 'Summarise new issues', schedule: { kind: 'interval', minutes: 240 }, nextRunAt: null, paused: true }
    ])
    useAppStore.setState({ threads: [thread('t1')] })
    await render('t1')
    expect(text()).toContain('Scheduled jobs')
    const rows = [...host.querySelectorAll('li')]
    expect(rows.map((row) => row.querySelector('.lineage-name')?.textContent)).toEqual(['Check the nightly build', 'Summarise new issues'])
    expect(rows[0]!.textContent).toContain('Every 2 hours')
    expect(rows[1]!.textContent).toContain('Every 4 hours')
    expect(rows[1]!.textContent).toContain('Paused')
    expect(rows[0]!.textContent).not.toContain('Paused')

    await act(async () => { rows[0]!.querySelector<HTMLButtonElement>('button[title="Open Check the nightly build in Automations"]')!.click() })
    expect(useInboxStore.getState().filter).toEqual({ automationId: 'job-1' })
    expect(useAppStore.getState().scheduledOpen).toBe(true)
  })

  it('moves a next run said as "tomorrow" on to today at midnight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      vi.setSystemTime(new Date(2026, 11, 4, 23, 59, 30))
      pictures.t1 = work('t1', [{ id: 'job-1', name: 'Check the nightly build', schedule: { kind: 'interval', minutes: 1440 }, nextRunAt: new Date(2026, 11, 5, 9, 0).toISOString() }])
      useAppStore.setState({ threads: [thread('t1')] })
      await render('t1')
      expect(host.querySelector('.lineage-status')!.textContent).toMatch(/^tomorrow /)
      await act(async () => { vi.advanceTimersByTime(60_000) })
      expect(host.querySelector('.lineage-status')!.textContent).not.toMatch(/tomorrow/)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows nothing for a thread that made none', async () => {
    useAppStore.setState({ threads: [thread('t2')] })
    await render('t2')
    expect(host.innerHTML).toBe('')
  })

  it('on a thread of another computer, shows its jobs without opening them here', async () => {
    const id = 'nod_0123456789abcdefghjkmnpqrs:t3'
    pictures[id] = work(id, [{ id: 'job-9', name: 'Back up the photos', schedule: { kind: 'manual' }, nextRunAt: null }])
    useAppStore.setState({ threads: [thread(id, { node: 'nod_0123456789abcdefghjkmnpqrs' } as Partial<Thread>)] })
    await render(id)
    expect(text()).toContain('Back up the photos')
    expect(text()).toContain('Only when run')
    expect(host.querySelector('li button')).toBeNull()
  })
})
