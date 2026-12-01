/**
 * Stage 4 of #2287 over two paired computers: the caller's windows learn where it is with the owner's project list
 * (loading, ready or failed) from the service, with the owner's project rows, through the window's own calls
 * (`bridge.computerProjects`, `bridge.computerProjects.retry`) and the pushed `projects.updated`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bridgeProtocolEvent } from '../../../src/main/mms/protocolEventBridge'
import { PresentationState } from '../../../src/main/mms/PresentationState'
import { projectEventFor } from '../../../src/mms/protocol/threadVisibility'
import type { RemoteListsPort } from '../../../src/mms/protocol/remoteListsPort'
import { eventually, pairProfiles, type Pair } from './harness'

describe('a computer\'s project list state reaches the windows of another', () => {
  let pair: Pair
  beforeAll(async () => {
    pair = await pairProfiles()
  }, 120_000)
  afterAll(() => pair?.close(), 60_000)

  const states = async () =>
    ((await pair.dispatch('bridge.computerProjects', {}, true)).computers as Array<{ node: string; kind: string; live?: boolean }>)

  it('is ready once the owner has answered, with its project in the pushed list', async () => {
    const opened = await pair.dispatch('projects.open', { node: pair.ownerOnCaller, path: pair.folder() })
    const projectId = (opened.project ?? opened).id as string
    await eventually(async () => {
      expect(await states()).toContainEqual(expect.objectContaining({ node: pair.ownerOnCaller, kind: 'ready', live: true }))
    }, 30_000)
    // The window's view of the last push: the owner's row, and the owner's state with it.
    const remote = (pair.caller as unknown as { remoteLists?: RemoteListsPort }).remoteLists
    await eventually(() => {
      const last = pair.events.filter((event) => event.type === 'projects.updated').at(-1)!
      // As the window's process passes it on: the rows, then the states on their own channel.
      const told: Array<[string, unknown]> = []
      bridgeProtocolEvent(projectEventFor('gui', last, remote), (channel, data) => told.push([channel, data]), new PresentationState())
      expect(told.map(([channel]) => channel)).toEqual(['projects:updated', 'projects:computers'])
      expect((told[0]![1] as Array<{ id: string }>).map((project) => project.id)).toContain(projectId)
      expect(told[1]![1]).toContainEqual(expect.objectContaining({ node: pair.ownerOnCaller, kind: 'ready' }))
    }, 30_000)
  }, 90_000)

  it('turning "Let my other devices work here" off on the owner fails its lists at once as refused, with no Devices revision', async () => {
    await eventually(async () => {
      expect(await states()).toContainEqual(expect.objectContaining({ node: pair.ownerOnCaller, kind: 'ready', live: true }))
    }, 30_000)
    await pair.ownerLocal('netEngine.workOnThreads', { enabled: false })
    try {
      // The open lists stream is ended for the caller, not left waiting for a record that never comes.
      await eventually(async () => {
        const state = (await states()).find((entry) => entry.node === pair.ownerOnCaller) as Record<string, unknown> | undefined
        expect(state).toMatchObject({ kind: 'failed', failure: 'denied' })
        expect(state?.devices).toBeUndefined()
      }, 5_000)
    } finally {
      await pair.ownerLocal('netEngine.workOnThreads', { enabled: true })
    }
  }, 60_000)

  it('Retry reads the owner again and answers its state; a call without a computer is refused', async () => {
    const retried = await pair.dispatch('bridge.computerProjects.retry', { node: pair.ownerOnCaller }, true)
    expect(retried.computer).toMatchObject({ node: pair.ownerOnCaller })
    await expect(pair.dispatch('bridge.computerProjects.retry', {}, true)).rejects.toMatchObject({ code: 'bad_request' })
  }, 60_000)
})
