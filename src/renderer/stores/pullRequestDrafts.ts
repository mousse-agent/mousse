import { create } from 'zustand'
import type { RemarkSend, ReviewLineComment, ReviewVerdict } from '../../shared/pullRequestRemarks'
import { pullRequestIdentityKey, type PullRequestIdentity } from '../../shared/pullRequests'
import { useAppStore } from './appStore'

/**
 * What a person wrote on the page of a pull request or issue and has not sent: the comment box, which is also a review's
 * overall comment, the line comments that wait for that review, replies and edits. Kept per profile and page in this
 * window's storage, so it is there after another tab, another thread or a restart.
 */

export interface PendingLineComment extends ReviewLineComment {
  id: string
}

export interface PageDraft {
  text: string
  verdict: ReviewVerdict
  /** Line comments that go out with the review, in the order they were written. */
  lines: readonly PendingLineComment[]
  /** By the id of the thread's first comment. */
  replies: Readonly<Record<string, string>>
  /** By the id of the comment or review. */
  edits: Readonly<Record<string, { from: string; to: string }>>
  /** Words whose sending began and that the host has not confirmed, by where they were written. */
  sends: Readonly<Record<string, { key: string; tried: string; of: string }>>
}

const EMPTY: PageDraft = { text: '', verdict: 'comment', lines: [], replies: {}, edits: {}, sends: {} }
const STORAGE_KEY = 'mousse.pullRequestDrafts'
const MAX_PAGES = 100
const SAVE_MS = 300

/** A page's drafts are this person's: another profile in the same window has its own. */
export function draftKey(page: PullRequestIdentity): string {
  return `${useAppStore.getState().profileId}\u0000${pullRequestIdentityKey(page)}`
}

function saved(): Record<string, PageDraft> {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}') as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value as Record<string, Partial<PageDraft>>).map(([key, draft]) => [key, { ...EMPTY, ...draft }]))
  } catch {
    // A broken list starts empty.
    return {}
  }
}

interface DraftsState {
  /** The page written on last comes last, and goes last when there are too many. */
  pages: Readonly<Record<string, PageDraft>>
  /** What became of each sending from this window, by page and place: on its way, or why it failed. */
  sending: Readonly<Record<string, { failed: string | null }>>
}

export const usePullRequestDrafts = create<DraftsState>(() => ({ pages: saved(), sending: {} }))

let timer: ReturnType<typeof setTimeout> | undefined

function save(): void {
  clearTimeout(timer)
  timer = undefined
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(usePullRequestDrafts.getState().pages))
  } catch {
    // Storage full or unavailable: the words are still there until the window closes.
  }
}
if (typeof window !== 'undefined') window.addEventListener?.('pagehide', () => { if (timer) save() })

const isEmpty = (draft: PageDraft): boolean =>
  !draft.text && draft.lines.length === 0 && [draft.replies, draft.edits, draft.sends].every((held) => Object.keys(held).length === 0)

function update(key: string, change: (draft: PageDraft) => Partial<PageDraft>, now = false): void {
  usePullRequestDrafts.setState(({ pages: { [key]: held = EMPTY, ...others } }) => {
    const next = { ...held, ...change(held) }
    const pages = isEmpty(next) ? others : { ...others, [key]: next }
    const extra = Object.keys(pages).length - MAX_PAGES
    return { pages: extra > 0 ? Object.fromEntries(Object.entries(pages).slice(extra)) : pages }
  })
  if (now) save()
  else timer ??= setTimeout(save, SAVE_MS)
}

function put<T>(held: Readonly<Record<string, T>>, name: string, value: T | null): Record<string, T> {
  const { [name]: _before, ...others } = held
  return value === null ? others : { ...others, [name]: value }
}

const below = (held: string | undefined, text: string): string => (held?.trim() ? `${held.trimEnd()}\n\n${text}` : text)

export const pageDraft = (key: string): PageDraft => usePullRequestDrafts.getState().pages[key] ?? EMPTY

export function usePageDraft<T>(key: string, select: (draft: PageDraft) => T): T {
  return usePullRequestDrafts((state) => select(state.pages[key] ?? EMPTY))
}

export const setDraftText = (key: string, text: string): void => update(key, () => ({ text }))
export const setDraftVerdict = (key: string, verdict: ReviewVerdict): void => update(key, () => ({ verdict }))
/** `add` keeps what is there and puts the words under it. */
export const setDraftReply = (key: string, thread: string, text: string, add = false): void =>
  update(key, ({ replies }) => ({ replies: put(replies, thread, (add ? below(replies[thread], text) : text) || null) }))
export const addDraftText = (key: string, text: string): void => update(key, (draft) => ({ text: below(draft.text, text) }))
export const setDraftEdit = (key: string, remark: string, edit: { from: string; to: string } | null): void => update(key, ({ edits }) => ({ edits: put(edits, remark, edit) }))

// The Files view writes these; the review carries them.
export function addLineComment(key: string, comment: ReviewLineComment): string {
  const id = crypto.randomUUID()
  update(key, ({ lines }) => ({ lines: [...lines, { ...comment, id }] }))
  return id
}
export const editLineComment = (key: string, id: string, body: string): void => update(key, ({ lines }) => ({ lines: lines.map((line) => (line.id === id ? { ...line, body } : line)) }))
export const removeLineComment = (key: string, id: string): void => update(key, ({ lines }) => ({ lines: lines.filter((line) => line.id !== id) }))

/**
 * Names the sending of `words` from one place of the page. Saved before the host is asked, so words whose sending was
 * cut off, even by a restart, are looked for on the host before they are sent again. Other words are a new sending.
 */
function beginSend(key: string, place: string, words: string): RemarkSend {
  const held = pageDraft(key).sends[place]
  if (held?.of === words) return { key: held.key, tried: held.tried }
  const send = { key: crypto.randomUUID(), tried: new Date().toISOString(), of: words }
  update(key, ({ sends }) => ({ sends: put(sends, place, send) }), true)
  return { key: send.key }
}

const placeKey = (key: string, place: string): string => `${key}\u0000${place}`

function setSending(key: string, place: string, state: { failed: string | null } | null): void {
  usePullRequestDrafts.setState(({ sending }) => ({ sending: put(sending, placeKey(key, place), state) }))
}

/** Whether what was written at `place` is on its way, and why the last sending of it failed. */
export function useSending(key: string, place: string): { busy: boolean; failed: string | null } {
  const state = usePullRequestDrafts(({ sending }) => sending[placeKey(key, place)])
  return { busy: state !== undefined && state.failed === null, failed: state?.failed ?? null }
}

export const forgetFailure = (key: string, place: string): void => {
  if (usePullRequestDrafts.getState().sending[placeKey(key, place)]?.failed) setSending(key, place, null)
}

/**
 * Sends what was written at `place`, one sending at a time. `send` resolves with why it was refused. The words are only
 * taken away (`sent`) once the host has them; until then they stay, whatever happens. Resolves with whether it was sent.
 */
export async function sendDraft(key: string, place: string, words: string, send: (send: RemarkSend) => Promise<string | null>, sent: (draft: PageDraft) => Partial<PageDraft>): Promise<boolean> {
  const state = usePullRequestDrafts.getState().sending[placeKey(key, place)]
  if (state && state.failed === null) return false
  setSending(key, place, { failed: null })
  let failed: string | null
  try {
    failed = await send(beginSend(key, place, words))
  } catch (error) {
    failed = error instanceof Error ? error.message : String(error)
  }
  setSending(key, place, failed === null ? null : { failed: failed || 'It was not sent.' })
  if (failed !== null) return false
  update(key, (draft) => ({ ...sent(draft), sends: put(draft.sends, place, null) }), true)
  return true
}
