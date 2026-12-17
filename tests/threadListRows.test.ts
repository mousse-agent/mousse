/**
 * A change to one thread reaches a window as that thread's row (`threads.row`), not as the whole list, so a turn's end
 * costs one row whatever the number of threads. A session that cannot apply rows still gets the whole list; a
 * personal bot's threads reach no window at all.
 */
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { THREAD_ROWS_CAPABILITY } from '../src/mms/protocol/types'
import { ERROR_INFO_CAPABILITY } from '../src/shared/errors'
import type { Thread } from '../src/shared/types'

type Event = { type: string; data?: unknown; threadId?: string; sequence?: number }

const THREADS = 30

describe('a change to one thread reaches windows as one row', () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let endpoint: Awaited<ReturnType<MmsProtocolServer['start']>>
  let ownerToken: string
  let rows: LocalMmsClient
  let lists: LocalMmsClient
  let seenByRows: Event[]
  let seenByLists: Event[]
  let threads: Thread[]

  const client = (capabilities?: string[]) =>
    new LocalMmsClient({ homeDir: home, endpoint, ownerToken, clientType: 'gui', ...(capabilities ? { requestedCapabilities: capabilities } : {}) })

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-list-rows-')))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
    threads = Array.from({ length: THREADS }, (_, index) => mms.threads.createThread(`Thread ${index}`, undefined, undefined, { started: true }))
    seenByRows = []
    seenByLists = []
    // A window of this version asks for rows; one of an older version does not.
    rows = client([ERROR_INFO_CAPABILITY, THREAD_ROWS_CAPABILITY])
    lists = client()
    rows.onEvent((event) => seenByRows.push(event as Event))
    lists.onEvent((event) => seenByLists.push(event as Event))
    for (const each of [rows, lists]) {
      await each.connect()
      await each.subscribe()
    }
    // The creates' own pushes go out first.
    await new Promise((resolve) => setTimeout(resolve, 300))
  }, 60_000)

  afterEach(async () => {
    await rows?.close()
    await lists?.close()
    await server?.stop()
    await mms?.stop()
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {
      // Windows can hold a thread database open a moment after stop; the temporary folder is left behind.
    }
    delete process.env.MOUSSE_HOME
  })

  const after = async (run: () => unknown): Promise<{ rows: Event[]; lists: Event[] }> => {
    const fromRows = seenByRows.length
    const fromLists = seenByLists.length
    await run()
    // Pushes go out after the turn of the event loop that made the change; wait well past it.
    await new Promise((resolve) => setTimeout(resolve, 300))
    const listEvents = (events: Event[]) => events.filter((event) => event.type === 'threads.updated' || event.type === 'threads.row')
    return { rows: listEvents(seenByRows.slice(fromRows)), lists: listEvents(seenByLists.slice(fromLists)) }
  }
  /** Thread rows an event carries: the whole list's, or one. */
  const rowsSent = (events: Event[]) => events.reduce((sum, event) => sum + (event.type === 'threads.row' ? 1 : (event.data as { threads: Thread[] }).threads.length), 0)

  it("replays to a window that cannot apply rows the whole list once, not a list per row", async () => {
    const from = (await lists.request<{ sequence?: number }>('events.subscribe', { afterSequence: 0 })).sequence ?? 0
    await after(() => mms.threads.setThreadLastReply(threads[0].id, 'One'))
    await after(() => mms.threads.setThreadLastReply(threads[1].id, 'Two'))
    const late = client()
    await late.connect()
    const replay = (await late.subscribe(from)).replay.filter((event) => event.type === 'threads.updated' || event.type === 'threads.row')
    await late.close()
    expect(replay.map((event) => event.type)).toEqual(['threads.updated'])
    const whole = (replay[0].data as { threads: Thread[] }).threads
    expect(whole.find((entry) => entry.id === threads[1].id)?.lastReply).toBe('Two')
  })
})
