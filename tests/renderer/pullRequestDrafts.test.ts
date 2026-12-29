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
const comment = { path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'Rename it', head: 'a'.repeat(40), anchor: { before: [], lines: ['const a = 1'], after: [] } } as const
const clearText = (words: string) => (held: { text: string }) => (held.text === words ? { text: '' } : {})

beforeEach(() => localStorage.clear())

it('keeps the words when a send fails, and names the second try as one', async () => {
  const { key, setDraftText, sendDraft, pageDraft, usePullRequestDrafts } = await opened()
  setDraftText(key, 'Looks good')
  const asked: RemarkSend[] = []
  const send = (answer: string | null) => async (begin: () => RemarkSend) => { asked.push(begin()); return answer }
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
  // Nor is what failed before the host was asked one it could have.
  expect(await sendDraft(key, 'comment', 'Looks good', async () => { throw { code: 'x', message: 'The files could not be read' } }, clearText('Looks good'))).toBe(false)
  expect(Object.values(usePullRequestDrafts.getState().sending)).toEqual([{ failed: 'The files could not be read' }])
  await sendDraft(key, 'comment', 'Looks good', send(null), clearText('Looks good'))
  expect(asked[3].tried).toBeUndefined()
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
  before.addLineComment(before.key, structuredClone(comment) as never)
  void before.sendDraft(before.key, 'reply:44', 'Fixed', (begin) => { begin(); return new Promise(() => undefined) }, () => ({ replies: {} }))
  const after = await opened()
  expect(after.pageDraft(after.key)).toMatchObject({ replies: { 44: 'Fixed' }, lines: [{ body: 'Rename it' }] })
  const asked: RemarkSend[] = []
  const send = vi.fn(async (begin: () => RemarkSend) => { asked.push(begin()); return null })
  await after.sendDraft(after.key, 'reply:44', 'Fixed', send, () => ({ replies: {} }))
  expect(asked[0].tried).toEqual(expect.any(String))
  expect(after.pageDraft(after.key).replies).toEqual({})
})

it('leaves a line comment out of the review while it is written, and once its code changed', async () => {
  const { key, addLineComment, changeLineComment, pageDraft, readyLines } = await opened()
  const add = (body: string, change = {}) => { const id = addLineComment(key, { ...structuredClone(comment) as never as Parameters<typeof addLineComment>[1], body }); changeLineComment(key, id, change); return id }
  add('ready')
  add('being written', { open: true })
  add('its code changed', { lostIn: 'b'.repeat(40) })
  add(' ')
  expect(readyLines(pageDraft(key).lines).map(({ body }) => body)).toEqual(['ready'])
  expect(pageDraft(key).lines).toHaveLength(4)
})

it('looks for a line comment that was tried alone before it goes out with the review', async () => {
  const { key, addLineComment, linePlace, sendDraft } = await opened()
  const id = addLineComment(key, structuredClone(comment) as never)
  await sendDraft(key, linePlace(id), 'Rename it', async (begin) => { begin(); return 'GitHub didn’t answer' }, () => ({}))
  const asked: RemarkSend[] = []
  const send = vi.fn(async (begin: () => RemarkSend) => { asked.push(begin()); return null })
  await sendDraft(key, 'review', 'the review', send, () => ({ lines: [] }), [linePlace(id)])
  expect(asked[0].tried).toEqual(expect.any(String))
})

it('puts discarded line comments back as they were', async () => {
  const { key, addLineComment, removeLineComments, pageDraft } = await opened()
  const ids = [0, 1].map(() => addLineComment(key, structuredClone(comment) as never))
  const before = pageDraft(key).lines
  const undo = removeLineComments(key, ids)
  expect(pageDraft(key).lines).toEqual([])
  undo()
  expect(pageDraft(key).lines).toEqual(before)
})

it('follows the lines of an unsent comment through pushes, and holds it back only while its code is another', async () => {
  const drafts = await opened()
  const { placeLines } = await import('../../src/renderer/components/pullRequestFiles/placeLines')
  const pushed: Record<string, string> = { b: 'new\nx\ny\nconst a = 1\n', c: 'new\nx\ny\nconst a = 2\n', d: 'x\ny\nconst a = 1\n' }
  let head = ''
  window.mousse = { pullRequests: {
    files: async () => ({ headSha: head, files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, version: head }], truncated: false }),
    file: async () => ({ original: { content: 'x\ny\n' }, modified: { content: pushed[head[0]] } })
  } } as never
  drafts.addLineComment(drafts.key, structuredClone(comment) as never)
  const after = async (commit: string) => {
    head = commit.repeat(40)
    await placeLines(drafts.key, page as never, head)
    const [line] = drafts.pageDraft(drafts.key).lines
    return { line: line.line, of: line.head[0], sent: drafts.readyLines([line]).length }
  }
  expect(await after('b')).toEqual({ line: 4, of: 'b', sent: 1 })
  expect(await after('c')).toEqual({ line: 4, of: 'b', sent: 0 })
  // The push was taken back.
  expect(await after('b')).toEqual({ line: 4, of: 'b', sent: 1 })
  expect(await after('d')).toEqual({ line: 3, of: 'd', sent: 1 })
})

it('sends no review with lines of two commits when a push is seen while they are looked for', async () => {
  const drafts = await opened()
  const { placeLines } = await import('../../src/renderer/components/pullRequestFiles/placeLines')
  const [b, c] = ['b', 'c'].map((commit) => commit.repeat(40))
  const [placed] = [{ ...structuredClone(comment), path: 'src/b.ts', head: b }, structuredClone(comment)].map((line) => drafts.addLineComment(drafts.key, line as never))
  window.mousse = { pullRequests: {
    files: async () => ({ headSha: b, files: ['src/a.ts', 'src/b.ts'].map((path) => ({ path, status: 'modified', additions: 1, deletions: 0, version: b })), truncated: false }),
    file: async () => {
      drafts.changeLineComment(drafts.key, placed, { head: c, line: 90 })
      return { original: { content: 'x\ny\n' }, modified: { content: 'x\ny\nconst a = 1\n' } }
    }
  } } as never
  await expect(placeLines(drafts.key, page as never, b)).rejects.toThrow('Send it again')
})
