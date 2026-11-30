// @vitest-environment jsdom
/**
 * A window holds each other computer's project list state as the service pushes it (`projects:computers`), reads it
 * when it starts and when a computer comes online, never on a timer, and keeps the newest of a push and a read.
 */
import { describe, expect, it, vi } from 'vitest'
import { computerProjectsOf, followComputerProjects, retryComputerProjects, useComputerProjectsStore } from '../../src/renderer/lib/computerProjects'
import { NO_COMPUTERS, useComputersStore } from '../../src/renderer/lib/computers'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ComputerProjectList } from '../../src/shared/bridge/computerProjects'
import type { ComputerStatus } from '../../src/shared/netEngine/computerStatus'
import type { Project } from '../../src/shared/types'

const PC = 'nod_pc'
const LAPTOP = 'nod_laptop'
const status = (kind: 'online' | 'offline', revision: number): ComputerStatus => ({
  kind,
  since: revision,
  links: { out: kind === 'online' ? 'ready' : 'down', in: kind === 'online' },
  facts: { calls: true, accepted: true },
  revision
})
const project = (id: string, node?: string): Project => ({ id, name: id, path: `/${id}`, createdAt: '2026-11-01T00:00:00Z', order: 0, ...(node ? { node } : {}) }) as Project

describe('the computers\' project lists in a window', () => {
  it('follows pushes and reads, keeps the newest, reads again when a computer comes online, and shows a Retry as loading', async () => {
    vi.useFakeTimers()
    let push: (computers: ComputerProjectList[]) => void = () => undefined
    const answers: Record<string, () => Promise<unknown>> = {}
    const request = vi.fn(async (method: string, params?: unknown) => (answers[method] ? await answers[method]!() : (() => { throw new Error(`unexpected ${method} ${JSON.stringify(params)}`) })()))
    ;(window as unknown as { mousse: unknown }).mousse = {
      platformRequest: { request },
      projects: { onComputers: (cb: typeof push) => { push = cb; return () => undefined } }
    }
    useComputersStore.setState({ ...NO_COMPUTERS, statuses: { [PC]: status('offline', 1) } })
    useAppStore.setState({ profileId: 'p1', profileReady: true, projects: [project('mine'), project(`${PC}:web`, PC)] } as never)

    // Starting: one read. The PC's list is ready, with its row from the projects list the window holds.
    let slowRead: (value: unknown) => void = () => undefined
    answers['bridge.computerProjects'] = () => new Promise((resolve) => { slowRead = resolve })
    followComputerProjects()
    expect(request).toHaveBeenCalledWith('bridge.computerProjects', {})
    // A push arrives before the read answers, and is newer than what the read says.
    push([{ node: PC, kind: 'ready', revision: 5, live: true }, { node: LAPTOP, kind: 'loading', revision: 4 }])
    slowRead({ computers: [{ node: PC, kind: 'loading', revision: 3 }, { node: LAPTOP, kind: 'loading', revision: 4 }] })
    await vi.runAllTimersAsync()
    const pc = computerProjectsOf(useComputerProjectsStore.getState(), PC)
    expect(pc).toMatchObject({ kind: 'ready', revision: 5 })
    expect(pc.kind === 'ready' && pc.projects.map((row) => row.id)).toEqual([`${PC}:web`])
    expect(computerProjectsOf(useComputerProjectsStore.getState(), LAPTOP)).toMatchObject({ kind: 'loading' })
    // A computer the service does not name lists nothing here, once it has answered.
    expect(computerProjectsOf(useComputerProjectsStore.getState(), 'nod_other')).toMatchObject({ kind: 'ready', projects: [] })

    // New rows of the PC follow the projects list; nothing is read for that.
    request.mockClear()
    useAppStore.setState({ projects: [project('mine'), project(`${PC}:web`, PC), project(`${PC}:api`, PC)] } as never)
    const rows = computerProjectsOf(useComputerProjectsStore.getState(), PC)
    expect(rows.kind === 'ready' && rows.projects).toHaveLength(2)

    // No timer reads it; the PC coming online does.
    answers['bridge.computerProjects'] = async () => ({ computers: [{ node: PC, kind: 'ready', revision: 6, live: true }] })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(request).not.toHaveBeenCalled()
    useComputersStore.setState({ statuses: { [PC]: status('online', 2) } })
    await vi.runAllTimersAsync()
    expect(request).toHaveBeenCalledWith('bridge.computerProjects', {})
    // A whole set drops a computer the service no longer lists.
    expect(useComputerProjectsStore.getState().lists[LAPTOP]).toBeUndefined()

    // Retry: loading while the service reads again, then what it answered.
    push([{ node: PC, kind: 'failed', revision: 7, failure: 'error', code: 'deadline_exceeded' }])
    let retried: (value: unknown) => void = () => undefined
    answers['bridge.computerProjects.retry'] = () => new Promise((resolve) => { retried = resolve })
    const retrying = retryComputerProjects(PC)
    expect(request).toHaveBeenCalledWith('bridge.computerProjects.retry', { node: PC })
    expect(computerProjectsOf(useComputerProjectsStore.getState(), PC)).toMatchObject({ kind: 'loading' })
    retried({ computer: { node: PC, kind: 'failed', revision: 8, failure: 'error', code: 'deadline_exceeded' } })
    await retrying
    expect(computerProjectsOf(useComputerProjectsStore.getState(), PC)).toMatchObject({ kind: 'failed', revision: 8 })

    // Another profile's lists are not this one's; before its service answers, a computer is not known yet, and when
    // the service cannot be asked, that is what pickers say.
    answers['bridge.computerProjects'] = async () => { throw new Error('no service') }
    useAppStore.setState({ profileId: 'p2' } as never)
    expect(useComputerProjectsStore.getState().byNode).toEqual({})
    expect(computerProjectsOf(useComputerProjectsStore.getState(), PC)).toEqual({ kind: 'unknown' })
    await vi.runAllTimersAsync()
    expect(computerProjectsOf(useComputerProjectsStore.getState(), PC)).toMatchObject({ kind: 'failed' })
    vi.useRealTimers()
  })
})
