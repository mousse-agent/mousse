// @vitest-environment jsdom
/** Unsent words of a pull request page: never lost by a send that fails or an app that closes, and never sent twice. */
import { beforeEach, expect, it, vi } from 'vitest'
import type { RemarkSend } from '../../src/shared/pullRequestRemarks'

const page = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
type Drafts = typeof import('../../src/renderer/stores/pullRequestDrafts')

/** The app after it was closed and opened: only what was stored is there. */
async function opened(): Promise<Drafts & { key: string }> {
  vi.resetModules()
  const drafts = await import('../../src/renderer/stores/pullRequestDrafts')
  return { ...drafts, key: drafts.draftKey(page) }
}
const clearText = (words: string) => (held: { text: string }) => (held.text === words ? { text: '' } : {})

beforeEach(() => localStorage.clear())

it('keeps the words when a send fails, and names the second try as one', async () => {
  const { key, setDraftText, sendDraft, pageDraft, usePullRequestDrafts } = await opened()
  setDraftText(key, 'Looks good')
  const asked: RemarkSend[] = []
  const send = (answer: string | null) => async (name: RemarkSend) => { asked.push(name); return answer }
  expect(await sendDraft(key, 'comment', 'Looks good', send('GitHub didn’t answer'), clearText('Looks good'))).toBe(false)
  expect(pageDraft(key).text).toBe('Looks good')
  expect(Object.values(usePullRequestDrafts.getState().sending)).toEqual([{ failed: 'GitHub didn’t answer' }])
  expect(await sendDraft(key, 'comment', 'Looks good', send(null), clearText('Looks good'))).toBe(true)
  expect(pageDraft(key).text).toBe('')
  expect(asked[0].tried).toBeUndefined()
  expect(asked[1]).toMatchObject({ key: asked[0].key, tried: expect.any(String) })
  // The same words again are a new comment, not the one that arrived.
  await sendDraft(key, 'comment', 'Looks good', send(null), clearText('Looks good'))
  expect(asked[2].key).not.toBe(asked[0].key)
  expect(asked[2].tried).toBeUndefined()
})

it('sends once while one is on its way, and keeps what was written meanwhile', async () => {
  const { key, setDraftText, sendDraft, pageDraft } = await opened()
  setDraftText(key, 'First')
  let answer: (value: null) => void = () => undefined
  const send = vi.fn(() => new Promise<null>((resolve) => { answer = resolve }))
  const first = sendDraft(key, 'comment', 'First', send, clearText('First'))
  expect(await sendDraft(key, 'comment', 'First', send, clearText('First'))).toBe(false)
  setDraftText(key, 'First, and more')
  answer(null)
  expect(await first).toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
  expect(pageDraft(key).text).toBe('First, and more')
})

it('knows after a restart that a send had begun', async () => {
  const before = await opened()
  before.setDraftReply(before.key, '44', 'Fixed')
  before.addLineComment(before.key, { path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'Rename it' })
  void before.sendDraft(before.key, 'reply:44', 'Fixed', () => new Promise(() => undefined), () => ({ replies: {} }))
  const after = await opened()
  expect(after.pageDraft(after.key)).toMatchObject({ replies: { 44: 'Fixed' }, lines: [{ body: 'Rename it' }] })
  const send = vi.fn(async (_name: RemarkSend) => null)
  await after.sendDraft(after.key, 'reply:44', 'Fixed', send, () => ({ replies: {} }))
  expect(send.mock.calls[0][0].tried).toEqual(expect.any(String))
  expect(after.pageDraft(after.key).replies).toEqual({})
})
