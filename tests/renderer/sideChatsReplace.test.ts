/**
 * A side chat's transcript is read whole. A replacement of a long one (an undo, a branch switch) comes as its newest
 * part with `earlier`: the older rows the panel holds stay, and when the part does not begin among them the whole
 * transcript is read again, so the panel never ends up showing only the newest part.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadSideChat, useSideChatsStore, watchSideChats } from '../../src/renderer/stores/sideChatsStore'
import type { ChatMessage, ThreadMessagesSnapshot } from '../../src/shared/types'

const message = (index: number, content = `${index}`): ChatMessage =>
  ({ id: `m${index}`, role: 'user', content, timestamp: new Date(Date.UTC(2026, 10, 1, 0, 0, index)).toISOString() }) as ChatMessage
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => message(from + at))

let deliver: (snapshot: ThreadMessagesSnapshot) => void
const getMessages = vi.fn<(threadId: string) => Promise<ChatMessage[]>>()
let stop: () => void

beforeEach(async () => {
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 0))
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => clearTimeout(handle))
  const off = () => () => undefined
  vi.stubGlobal('window', {
    mousse: {
      orchestrator: {
        getMessages,
        onThreadMessage: off,
        onThreadMessageUpdated: off,
        onThreadMessages: (cb: typeof deliver) => { deliver = cb; return () => undefined }
      }
    }
  })
  getMessages.mockReset().mockResolvedValue(rows(0, 300))
  stop = watchSideChats()
  await loadSideChat('side')
})

afterEach(() => {
  stop()
  useSideChatsStore.setState({ openByParent: {}, transcripts: {} })
  vi.unstubAllGlobals()
})

const shown = () => useSideChatsStore.getState().transcripts.side?.map((row) => row.id)

describe("a replacement of a long side chat's transcript", () => {
  it('keeps the rows before where its newest part begins', () => {
    // An undo took back the last 10 rows; the newest 200 of the 290 left come, with the 90 before them named.
    deliver({ threadId: 'side', messages: rows(90, 290), replace: true, earlier: { before: 'm90', count: 90 } })
    expect(shown()).toEqual(rows(0, 290).map((row) => row.id))
    expect(getMessages).toHaveBeenCalledTimes(1)
  })

  it('reads the whole transcript again when its newest part begins at a row the panel does not hold', async () => {
    const branch = [...rows(0, 50), ...Array.from({ length: 200 }, (_, at) => message(1000 + at))]
    // `getMessages` answers the whole transcript: its handler reads every page (tests/sideChatTranscriptIpc.test.ts).
    getMessages.mockResolvedValue(branch)
    deliver({ threadId: 'side', messages: branch.slice(50), replace: true, earlier: { before: 'm1000', count: 50 } })
    await vi.waitFor(() => expect(shown()).toEqual(branch.map((row) => row.id)))
  })
})

describe('a replacement while a sent prompt is not saved yet', () => {
  const painted = { ...message(500, 'again'), id: 'optimistic:p' }
  const hold = (extra: ChatMessage[]) =>
    useSideChatsStore.setState((state) => ({ transcripts: { ...state.transcripts, side: [...rows(0, 300), ...extra] } }))

  it('keeps the prompt until its saved copy comes, and drops what an undo took back', () => {
    hold([painted])
    deliver({ threadId: 'side', messages: rows(0, 290), replace: true })
    expect(shown()).toEqual([...rows(0, 290).map((row) => row.id), 'optimistic:p'])
    deliver({ threadId: 'side', messages: [...rows(0, 290), { ...painted, id: 'm-saved' }], replace: true })
    expect(shown()).toEqual([...rows(0, 290).map((row) => row.id), 'm-saved'])
  })
})
