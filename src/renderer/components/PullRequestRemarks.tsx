import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { REACTIONS, remarkNodeId, type Reaction, type ReactionCount } from '../../shared/pullRequestRemarks'
import type { PullRequestComment, PullRequestReview } from '../../shared/pullRequests'
import { codeHighlighter } from '../chat/components/agent-elements/code-highlighter'
import { linePieces, watchNearViewport } from '../chat/components/agent-elements/code-colours'
import { insertQuoteToken, registerQuote } from '../lib/composerQuotes'
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, FileText, MessageSquarePlus, Pencil, Quote, Reply, SmilePlus, Trash2, Undo2 } from '../lib/icons'
import { useAppStore } from '../stores/appStore'
import { addDraftText, draftKey, forgetFailure, sendDraft, setDraftEdit, setDraftReply, usePageDraft, useSending } from '../stores/pullRequestDrafts'
import { useGitPullRequestStore } from '../stores/pullRequestStore'
import { RowMenu, type RowMenuItem } from './integrations/RowMenu'
import { AskMenu } from './PullRequestAsk'
import { PersonMark, readPeople, type PageActions } from './PullRequestPickers'
import { Body, LimitedList, savesTasks, type SaveTasks } from './PullRequestPanelParts'
import { applySuggestion, pathInCheckout, type SuggestionCheckout } from './applySuggestion'
import { RemarkInput, type Mentions } from './RemarkInput'
import {
  authorRole, botTest, firstWords, fullDate, quoted, remarkParts, shownCode, shownName, threadHolds, threadPlace, type ActivityThread, type CodeLine, type HostDetail, type SuggestedLines
} from './pullRequestActivityLogic'
import { JumpContext, useKept } from './pullRequestPanelMemory'
import { PANEL_LIMITS, commentFileTarget, openExternalUrl, relativeTime } from './pullRequestPanelLogic'
import { CardPopover } from './sideCard/CardPopover'
import { showToast } from './ui/Toast'

/** What every remark of a page needs, and what can be done with it. */
export interface RemarkTools {
  /** Where the page's unsent words are kept (`draftKey`). */
  draft: string
  page: { author: string; number: number }
  /** Null where the page can only be read. */
  actions: PageActions | null
  /** The login that reads the page; null when the host did not say, and then nothing is known to be the person's own. */
  viewer: string | null
  isBot: (login: string) => boolean
  reactions: Readonly<Record<string, readonly ReactionCount[]>>
  mentions: () => Mentions
  /** Adds words to the comment box and goes there. */
  compose: (text: string) => void
  onOpenFile: (comment: PullRequestComment) => void
  /** Where a suggested change can be written; null when the page is not of the thread's own checkout. */
  checkout: SuggestionCheckout | null
}

export const RemarkToolsContext = createContext<RemarkTools | null>(null)

/** The tools of the page that is shown; null while there is none. They change with the page, never with the clock. */
export function usePageTools(page: HostDetail | null, actions: PageActions | null, onOpenFile: (comment: PullRequestComment) => void, checkout: SuggestionCheckout | null): RemarkTools | null {
  const latest = useRef({ page, actions, onOpenFile, checkout })
  latest.current = { page, actions, onOpenFile, checkout }
  const key = page ? draftKey(page.identity) : null
  const activity = page?.activity
  return useMemo((): RemarkTools | null => {
    const { page, actions, checkout } = latest.current
    if (!page || !key) return null
    return {
      draft: key,
      page: { author: page.author, number: page.number },
      actions: actions && { target: actions.target, change: (...change) => latest.current.actions?.change(...change) ?? Promise.resolve('This page can only be read.') },
      viewer: activity?.viewer ?? null,
      isBot: botTest(activity),
      reactions: activity?.reactions ?? {},
      mentions: () => (latest.current.page ? mentionsOf(latest.current.page, actions, botTest(activity)) : { people: [], numbers: [] }),
      compose: (text) => {
        addDraftText(key, text)
        focusAtEnd('.pr-dock textarea')
      },
      onOpenFile: (comment) => latest.current.onOpenFile(comment),
      checkout
    }
  }, [key, activity, actions === null, page?.author, checkout?.threadId, checkout?.folder])
}

/** Whoever is on the page or in a list that was read, and the pages of the repository that were read. */
function mentionsOf(page: HostDetail, actions: PageActions | null, isBot: (login: string) => boolean): Mentions {
  const pull = 'reviews' in page ? page : null
  const people = new Map<string, string>()
  for (const login of [
    page.author, ...page.comments.map(({ author }) => author).reverse(), ...(pull?.reviews.map(({ author }) => author) ?? []),
    ...page.assignees, ...(pull?.reviewRequests ?? []), ...(actions ? readPeople(actions.target) : [])
  ]) if (login && !login.includes('/') && !isBot(login) && !people.has(login.toLowerCase())) people.set(login.toLowerCase(), login)
  const numbers = new Map<number, string>()
  for (const { number } of pull?.closingIssues ?? ('pullRequests' in page ? page.pullRequests.filter(({ repository }) => repository === page.identity.nameWithOwner) : [])) numbers.set(number, '')
  const { details, viewedDetails, viewedIssues } = useGitPullRequestStore.getState()
  for (const { detail } of [...Object.values(details), ...Object.values(viewedDetails), ...Object.values(viewedIssues)]) {
    if (detail && detail.identity.host === page.identity.host && detail.identity.nameWithOwner.toLowerCase() === page.identity.nameWithOwner.toLowerCase()) numbers.set(detail.number, detail.title)
  }
  numbers.delete(page.number)
  return { people: [...people.values()], numbers: [...numbers].map(([number, title]) => ({ number, title })).sort((a, b) => b.number - a.number) }
}

/** The thread whose file was opened last is marked, also when the page comes back. */
export const SelectedThreadContext = createContext<{ key: string | null; select: (key: string) => void }>({ key: null, select: () => undefined })

export function useRemarkTools(): RemarkTools {
  const tools = useContext(RemarkToolsContext)
  if (!tools) throw new Error('A remark is drawn on its page')
  return tools
}

/** Opens a folded part of the page when a link leads into it. */
export function useOpenFor(holds: (id: string) => boolean, open: () => void): void {
  const jump = useContext(JumpContext)
  useLayoutEffect(() => { if (jump && holds(jump.id)) open() }, [jump])
}

/** Frames given to the page to open what holds a remark before it is scrolled to. */
const JUMP_FRAMES = 40
const FOUND_MS = 2_400

/** Scrolls to the remark a link leads to, once it is drawn in `box`, and marks it for a moment. */
export function useGoToRemark(box: RefObject<HTMLElement | null>, jump: { id: string } | null): void {
  useEffect(() => {
    if (!jump) return
    let frames = 0
    let frame = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const look = () => {
      const found = box.current?.querySelector<HTMLElement>(`[data-remark-id="${CSS.escape(jump.id)}"]`)
      if (!found) {
        if (++frames < JUMP_FRAMES) frame = requestAnimationFrame(look)
        return
      }
      found.scrollIntoView({ block: 'center' })
      found.dataset.found = ''
      timer = setTimeout(() => { delete found.dataset.found }, FOUND_MS)
    }
    frame = requestAnimationFrame(look)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [jump])
}

export function Age({ at, now, before = '', after = '' }: { at: string | null; now: number; before?: string; after?: string }) {
  const age = at ? relativeTime(at, now) : ''
  return age ? <time className="pr-panel-time" dateTime={at!} title={fullDate(at)}>{before}{age === 'now' ? 'just now' : `${age} ago`}{after}</time> : null
}

/** An icon button beside a remark, named by its tooltip. */
export function ToolButton({ label, icon: Glyph, onClick, className = '' }: { label: string; icon: typeof Reply; onClick: () => void; className?: string }) {
  return (
    <button type="button" className={`pr-remark-tool ${className}`} title={label} aria-label={label} onClick={onClick}>
      <Glyph size={15} strokeWidth={1.8} aria-hidden="true" />
    </button>
  )
}

// ---------------------------------------------------------------------------------------------
// Code
// ---------------------------------------------------------------------------------------------

const THEMES: Parameters<typeof codeHighlighter.highlight>[0]['themes'] = ['github-light', 'github-dark']
const MARKS = { same: ' ', added: '+', removed: '-' } as const

/** Lines of a diff with their numbers, coloured once they come near. */
export function CodeLines({ lines, path, label }: { lines: readonly CodeLine[]; path: string; label: string }) {
  const box = useRef<HTMLDivElement>(null)
  const code = useMemo(() => lines.map(({ text }) => text).join('\n'), [lines])
  const [near, setNear] = useState(false)
  const [tokens, setTokens] = useState<ReturnType<typeof codeHighlighter.highlight>>(null)
  useEffect(() => (box.current && !near ? watchNearViewport(box.current, (shown) => { if (shown) setNear(true) }) : undefined), [near])
  useEffect(() => {
    if (!near) return
    let current = true
    const language = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
    const known = codeHighlighter.highlight({ code, language: language as never, themes: THEMES }, (later) => { if (current) setTokens(later) })
    if (known) setTokens(known)
    return () => { current = false }
  }, [near, code, path])
  return (
    <div ref={box} className="pr-code scrollbar-ultra-thin" role="group" aria-label={label} tabIndex={0}>
      <div className="pr-code-lines">
        {lines.map((line, index) => {
          const pieces = tokens?.tokens[index] ? linePieces(tokens.tokens[index], line.text) : null
          return (
            <div key={index} className="pr-code-line" data-kind={line.kind}>
              <span className="pr-code-number" aria-hidden="true">{line.oldLine}</span>
              <span className="pr-code-number" aria-hidden="true">{line.newLine}</span>
              <span className="pr-code-mark">{MARKS[line.kind]}</span>
              <code>{pieces ? pieces.map((piece, at) => (piece.colour ? <span key={at} className={piece.colour}>{piece.text}</span> : piece.text)) : line.text}</code>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------------------------
// Reactions
// ---------------------------------------------------------------------------------------------

const FACES: Record<Reaction, { face: string; name: string }> = {
  THUMBS_UP: { face: '👍', name: 'Thumbs up' },
  THUMBS_DOWN: { face: '👎', name: 'Thumbs down' },
  LAUGH: { face: '😄', name: 'Laugh' },
  HOORAY: { face: '🎉', name: 'Hooray' },
  CONFUSED: { face: '😕', name: 'Confused' },
  HEART: { face: '❤️', name: 'Heart' },
  ROCKET: { face: '🚀', name: 'Rocket' },
  EYES: { face: '👀', name: 'Eyes' }
}

type Remark = PullRequestComment | PullRequestReview

const NO_REACTIONS: readonly ReactionCount[] = []

function useReactions(remark: Remark): { counts: readonly ReactionCount[]; react: ((content: Reaction) => void) | null } {
  const { reactions, actions, viewer } = useRemarkTools()
  const counts = reactions[remark.id] ?? NO_REACTIONS
  return {
    counts,
    react: actions && viewer
      ? (content) => void actions.change({ type: 'react', remark: remarkNodeId(remark), content, on: !counts.some((held) => held.content === content && held.mine) })
      : null
  }
}

/** Under a remark: its reactions and, outside a thread, what one does most with it. */
function RemarkFoot({ remark, thread }: { remark: Remark; thread: ActivityThread | null }) {
  const { actions, compose } = useRemarkTools()
  const { counts, react } = useReactions(remark)
  const words = !thread && remark.body.trim() !== ''
  if (counts.length === 0 && !words) return null
  return (
    <div className="pr-remark-foot">
      {REACTIONS.flatMap((content) => counts.filter((held) => held.content === content)).map(({ content, count, mine }) => {
        const { face, name } = FACES[content]
        const label = `${name}, ${count}${mine ? ', with yours' : ''}`
        return react
          ? <button key={content} type="button" className="pr-remark-reaction" aria-pressed={mine} title={mine ? `Take your ${name.toLowerCase()} back` : name} aria-label={label} onClick={() => react(content)}><span aria-hidden="true">{face}</span>{count}</button>
          : <span key={content} className="pr-remark-reaction" title={name} role="img" aria-label={label}><span aria-hidden="true">{face}</span>{count}</span>
      })}
      {words && (
        <>
          <ReactionPicker remark={remark} />
          {actions && <button type="button" className="pr-remark-do" onClick={() => compose(`@${shownName(remark.author)} `)}><Reply size={15} strokeWidth={1.8} aria-hidden="true" />Reply</button>}
          <AddToChat remark={remark} place={null} wide />
          <AskMenu subject={{ type: 'remark', remark }} className="pr-remark-do" placement="below-start" />
        </>
      )}
    </div>
  )
}

/** `end`: its button is at the end of the line. */
function ReactionPicker({ remark, end = false }: { remark: Remark; end?: boolean }) {
  const { counts, react } = useReactions(remark)
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const first = useRef<HTMLButtonElement>(null)
  if (!react) return null
  return (
    <>
      <button ref={anchor} type="button" className="pr-remark-tool" title="Add a reaction" aria-label="Add a reaction" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
        <SmilePlus size={15} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <CardPopover open={open} anchorRef={anchor} placement={end ? 'below-end' : 'below-start'} label="Add a reaction" className="pr-faces" initialFocusRef={first} onClose={() => setOpen(false)}>
        {REACTIONS.map((content, index) => (
          <button
            key={content}
            ref={index === 0 ? first : undefined}
            type="button"
            className="pr-face"
            title={FACES[content].name}
            aria-label={FACES[content].name}
            aria-pressed={counts.some((held) => held.content === content && held.mine)}
            onClick={() => { setOpen(false); anchor.current?.focus(); react(content) }}
          >
            {FACES[content].face}
          </button>
        ))}
      </CardPopover>
    </>
  )
}

// ---------------------------------------------------------------------------------------------
// One comment or review
// ---------------------------------------------------------------------------------------------

function copyText(text: string, what: string): void {
  const key = 'pull-request-copied'
  void Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(
    () => showToast({ key, message: `${what} copied` }),
    () => showToast({ key, tone: 'error', message: `Couldn’t copy the ${what.toLowerCase()}` })
  )
}

/** Puts a remark into the thread's unsent message as a quote that says whose it is and where. */
function addToChat(remark: Remark, place: string | null, number: number): void {
  const { activeThreadId, composerDrafts, setComposerDraft } = useAppStore.getState()
  const draft = composerDrafts[activeThreadId ?? '__blank__'] ?? ''
  const token = registerQuote(`${shownName(remark.author)} on ${place ?? `#${number}`} (${remark.url}):\n\n${remark.body}`)
  setComposerDraft(activeThreadId, insertQuoteToken(draft, draft.length, draft.length, token).value)
}

/** How long the button says that it did. */
const ADDED_MS = 2_000

function AddToChat({ remark, place, wide = false }: { remark: Remark; place: string | null; wide?: boolean }) {
  const { page } = useRemarkTools()
  const [added, setAdded] = useState(0)
  useEffect(() => {
    if (!added) return
    const timer = setTimeout(() => setAdded(0), ADDED_MS)
    return () => clearTimeout(timer)
  }, [added])
  const Glyph = added ? Check : MessageSquarePlus
  const label = added ? 'Added to your message' : 'Add to chat'
  return (
    <button type="button" className={wide ? 'pr-remark-do' : 'pr-remark-tool'} title={wide ? 'Quote it in your message in the chat' : label} aria-label={label} onClick={() => { addToChat(remark, place, page.number); setAdded(added + 1) }}>
      <Glyph size={15} strokeWidth={1.8} aria-hidden="true" />{wide && (added ? 'Added' : 'Add to chat')}
    </button>
  )
}

/** `thread` is the one the remark is in; without it the remark is on the conversation. */
function RemarkActions({ remark, thread, onEdit, onDelete }: { remark: Remark; thread: ActivityThread | null; onEdit: (() => void) | null; onDelete: (() => void) | null }) {
  const tools = useRemarkTools()
  const { actions, draft, compose } = tools
  const quote = () => (thread ? replyWith(draft, thread.key, quoted(remark.body)) : compose(quoted(remark.body)))
  const canReply = actions !== null && (!thread || thread.host?.canReply !== false)
  const items: RowMenuItem[] = [
    ...(canReply && remark.body.trim() ? [{ label: 'Quote in a reply', icon: Quote, action: 'quote', onSelect: quote }] : []),
    { label: 'Copy link', icon: Copy, action: 'copy-link', onSelect: () => copyText(remark.url, 'Link') },
    ...(remark.body.trim() ? [{ label: 'Copy text', icon: Copy, action: 'copy-text', onSelect: () => copyText(remark.body, 'Text') }] : []),
    { label: 'Open on GitHub', icon: ExternalLink, action: 'open', onSelect: () => openExternalUrl(remark.url) },
    ...(onEdit ? [{ label: 'Edit', icon: Pencil, separated: true, action: 'edit', onSelect: onEdit }] : []),
    ...(onDelete ? [{ label: 'Delete…', icon: Trash2, danger: true, separated: !onEdit, action: 'delete', onSelect: onDelete }] : [])
  ]
  return (
    <span className="pr-remark-tools">
      {thread && (
        <span className="pr-remark-quick">
          <ReactionPicker remark={remark} end />
          {remark.body.trim() && <AddToChat remark={remark} place={threadPlace(thread, true)} />}
        </span>
      )}
      <RowMenu label={`Actions for the comment by ${shownName(remark.author)}`} buttonClassName="pr-remark-tool" iconSize={15} items={items} />
    </span>
  )
}

/** Adds words to a thread's reply and goes there. */
function replyWith(draft: string, thread: string, text: string): void {
  setDraftReply(draft, thread, text, true)
  focusAtEnd(`[data-reply-to="${CSS.escape(thread)}"] textarea`)
}

export function focusAtEnd(selector: string): void {
  requestAnimationFrame(() => {
    const area = document.querySelector<HTMLTextAreaElement>(selector)
    area?.focus()
    area?.setSelectionRange(area.value.length, area.value.length)
    area?.scrollIntoView({ block: 'nearest' })
  })
}

function EditRemark({ remark, edit }: { remark: Remark; edit: { from: string; to: string } }) {
  const { draft, actions, mentions } = useRemarkTools()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = () => setDraftEdit(draft, remark.id, null)
  const save = async () => {
    if (saving || !actions || !edit.to.trim()) return
    if (edit.to === edit.from) return close()
    setSaving(true)
    setError(null)
    const refused = await actions.change({ type: 'edit', remark: remarkNodeId(remark), ...edit }, undefined, () => true)
    setSaving(false)
    if (refused) setError(refused)
    else close()
  }
  return (
    <div className="pr-remark-edit">
      <RemarkInput label="Edit the comment" value={edit.to} busy={saving} mentions={mentions} autoFocus onChange={(to) => setDraftEdit(draft, remark.id, { ...edit, to })} onSend={() => void save()} onEscape={edit.to === edit.from ? close : undefined} />
      {error && <p className="pr-panel-error" role="alert">{error}</p>}
      <div className="pr-edit-actions">
        <button type="button" className="pr-panel-action" disabled={saving} onClick={close}>Cancel</button>
        <button type="button" className="pr-panel-action pr-edit-save" disabled={saving || !edit.to.trim()} aria-busy={saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </div>
  )
}

function RemarkBody({ remark, thread, saveTasks }: { remark: Remark; thread: ActivityThread | null; saveTasks: SaveTasks | null }) {
  const parts = useMemo(() => remarkParts(remark.body, thread), [remark.body, thread])
  if (parts.length < 2 && parts[0]?.type !== 'suggestion') return <Body text={remark.body} truncated={remark.bodyTruncated} url={remark.url} clip={remark.id} saveTasks={saveTasks} />
  return (
    <>
      {parts.map((part, index) => (part.type === 'text'
        ? <Body key={index} text={part.text} truncated={remark.bodyTruncated && index === parts.length - 1} url={remark.url} clip={`${remark.id}:${index}`} />
        : (
          <Suggestion key={index} path={thread?.path ?? ''} lines={part.lines} edit={part.edit} />
        )))}
    </>
  )
}

function Suggestion({ path, lines, edit }: { path: string; lines: CodeLine[]; edit: SuggestedLines | null }) {
  const { checkout } = useRemarkTools()
  const file = checkout && pathInCheckout(path, checkout)
  const [step, setStep] = useState<'open' | 'busy' | 'applied'>('open')
  const [refusal, setRefusal] = useState<string | null>(null)
  const apply = async () => {
    if (!checkout || !file || !edit) return
    setStep('busy')
    const reason = await applySuggestion(checkout.threadId, file, edit, () => setStep('open'))
    setRefusal(reason)
    setStep(reason === null ? 'applied' : 'open')
  }
  return (
    <div className="pr-suggestion">
      <div className="pr-suggestion-head">
        Suggested change
        {file && edit && (step === 'applied'
          ? <span className="pr-suggestion-applied" role="status"><Check size={13} strokeWidth={2} aria-hidden="true" />Applied</span>
          : <button type="button" className="pr-panel-action" disabled={step === 'busy'} aria-busy={step === 'busy'} title="Change the file in the thread’s folder" onClick={() => void apply()}>Apply locally</button>)}
      </div>
      {refusal && <p className="pr-panel-error" role="alert">{refusal}</p>}
      <CodeLines lines={lines} path={path} label="Suggested change" />
    </div>
  )
}

/** A comment or review with who wrote it, their role and when. `verdict` is what a review decided. */
export const RemarkView = memo(function RemarkView({ remark, now, thread = null, verdict, mark = null }: {
  remark: Remark
  now: number
  thread?: ActivityThread | null
  verdict?: ReactNode
  mark?: 'approved' | 'changes' | null
}) {
  const { page, isBot, viewer, actions, draft } = useRemarkTools()
  const edit = usePageDraft(draft, ({ edits }) => edits[remark.id])
  const [deleting, setDeleting] = useState(false)
  const at = 'createdAt' in remark ? remark.createdAt : remark.submittedAt
  const role = authorRole(remark, page, isBot)
  const own = actions !== null && viewer !== null && remark.author.toLowerCase() === viewer.toLowerCase()
  const outdated = 'outdated' in remark && remark.outdated && remark.state !== 'commented'
  const name = shownName(remark.author)
  return (
    <article className="pr-remark" data-remark-id={remark.id}>
      <PersonMark name={name} mark={mark} outdated={outdated} />
      <div className="pr-remark-main">
        <header className="pr-remark-head">
          <span className="pr-remark-who">
            <span className="pr-panel-author">{name}</span>
            {role && <span className="pr-remark-role">{role}</span>}
            {verdict}
            <Age at={at} now={now} after={outdated ? ', before the latest commits' : ''} />
            {remark.edited && (remark.editedAt
              ? <Age at={remark.editedAt} now={now} before="edited " />
              : <span className="pr-panel-time">edited</span>)}
          </span>
          <RemarkActions
            remark={remark}
            thread={thread}
            // A text that was cut when it was read can't be saved whole.
            onEdit={own && !remark.bodyTruncated && remark.body.trim() ? () => setDraftEdit(draft, remark.id, { from: remark.body, to: remark.body }) : null}
            onDelete={own && 'createdAt' in remark ? () => setDeleting(true) : null}
          />
        </header>
        {edit && actions ? <EditRemark remark={remark} edit={edit} /> : <RemarkBody remark={remark} thread={thread} saveTasks={own ? savesTasks(actions, (text) => ({ type: 'edit', remark: remarkNodeId(remark), ...text })) : null} />}
        {deleting && (
          <div className="pr-remark-delete" role="group" aria-label="Delete this comment?">
            Delete this comment?
            <button type="button" className="pr-panel-action" autoFocus onClick={() => setDeleting(false)}>Keep</button>
            <button type="button" className="pr-panel-action pr-remark-delete-now" onClick={() => { setDeleting(false); void actions?.change({ type: 'delete', remark: remarkNodeId(remark) }) }}>Delete</button>
          </div>
        )}
        {!edit && <RemarkFoot remark={remark} thread={thread} />}
      </div>
    </article>
  )
})

// ---------------------------------------------------------------------------------------------
// A thread on lines of the diff
// ---------------------------------------------------------------------------------------------

function ThreadReply({ thread, onResolve }: { thread: ActivityThread; onResolve: (() => void) | null }) {
  const { draft, actions, mentions } = useRemarkTools()
  const text = usePageDraft(draft, ({ replies }) => replies[thread.key] ?? '')
  const place = `reply:${thread.key}`
  const { busy, failed } = useSending(draft, place)
  // A thread whose first comment is gone is answered by the one that is left; the host puts it in the same thread.
  const to = thread.root.inReplyTo ?? thread.root.id
  const send = () => {
    if (!actions || !text.trim()) return
    void sendDraft(draft, place, text, (begin) => actions.change({ type: 'reply', to, body: text, send: begin() }, undefined, () => true),
      ({ replies }) => { const { [thread.key]: held, ...others } = replies; return held === text ? { replies: others } : {} })
  }
  return (
    <div className="pr-thread-foot" data-reply-to={thread.key}>
      {failed && <p className="pr-panel-error" role="alert">Your reply is still here. {failed}</p>}
      <RemarkInput label="Reply" value={text} busy={busy} mentions={mentions} onChange={(next) => { forgetFailure(draft, place); setDraftReply(draft, thread.key, next) }} onSend={send}>
        <span className="pr-write-tools">
          {text.trim() && <button type="button" className="pr-panel-action pr-send" disabled={busy} aria-busy={busy} title="Send (Ctrl+Enter)" onClick={send}>{busy ? 'Sending…' : failed ? 'Send again' : 'Reply'}</button>}
          <ThreadFix thread={thread} />
          {onResolve && <ResolveButton thread={thread} onResolve={onResolve} />}
        </span>
      </RemarkInput>
    </div>
  )
}

function ThreadFix({ thread }: { thread: ActivityThread }) {
  return thread.host?.resolved ? null : <AskMenu subject={{ type: 'thread', thread }} />
}

function ResolveButton({ thread, onResolve }: { thread: ActivityThread; onResolve: () => void }) {
  const resolved = thread.host?.resolved === true
  const Glyph = resolved ? Undo2 : Check
  return <button type="button" className="pr-panel-action pr-thread-resolve" onClick={onResolve}><Glyph size={13} strokeWidth={2} aria-hidden="true" />{resolved ? 'Open again' : 'Resolve'}</button>
}

/**
 * A thread on lines of the diff. `inDiff` says where in the file itself it stands: under its line, where the code is
 * above it, or in the list after the file.
 */
export const ThreadView = memo(function ThreadView({ thread, now, inDiff }: { thread: ActivityThread; now: number; inDiff?: 'line' | 'file' }) {
  const { actions, onOpenFile } = useRemarkTools()
  const resolved = thread.host?.resolved === true
  const [open, setOpen] = useKept(`thread:${thread.key}`, false)
  const selected = useContext(SelectedThreadContext)
  useOpenFor((id) => threadHolds(thread, id), () => setOpen(true))
  const code = useMemo(() => (inDiff === 'line' ? [] : shownCode(thread)), [thread, inDiff])
  const place = threadPlace(thread, !inDiff)
  const replies = thread.replies.length
  if (resolved && !open) {
    return (
      <button type="button" className="pr-row pr-row-fold pr-thread-resolved" data-thread-key={thread.key} aria-expanded="false" title={place} onClick={() => setOpen(true)}>
        <Check size={15} strokeWidth={1.8} aria-hidden="true" />
        <span className="pr-row-text">Resolved: “{firstWords(thread.root.body) || 'a comment'}”{inDiff !== 'line' && <> in <code>{threadPlace(thread)}</code></>}{replies > 0 && <span className="pr-panel-time">{replies} {replies === 1 ? 'reply' : 'replies'}</span>}</span>
        <ChevronRight size={14} strokeWidth={2} aria-hidden="true" />
      </button>
    )
  }
  const canResolve = actions !== null && thread.host?.canResolve === true
  const resolve = canResolve ? () => { setOpen(false); void actions.change({ type: 'resolve', thread: thread.host!.id, resolved: !resolved }) } : null
  return (
    <div className="pr-thread" data-thread-key={thread.key} data-selected={selected.key === thread.key || undefined}>
      {(inDiff !== 'line' || resolved) && (
        <div className="pr-thread-head">
          {inDiff !== 'line' && (
            <>
              <FileText size={14} strokeWidth={1.8} aria-hidden="true" />
              <span className="pr-thread-place" title={place}><bdi>{place}</bdi></span>
            </>
          )}
          {thread.outdated && <span className="pr-panel-badge" title="The code this is about has changed since">Outdated</span>}
          {resolved && <span className="pr-panel-badge" data-tone="passing">{thread.host?.resolvedBy ? `Resolved by ${shownName(thread.host.resolvedBy)}` : 'Resolved'}</span>}
          <span className="pr-thread-tools">
            {resolved && <ToolButton label="Fold this thread" icon={ChevronDown} onClick={() => setOpen(false)} />}
            {!inDiff && commentFileTarget(thread.root) && <ToolButton label="Open the file" icon={ExternalLink} onClick={() => { selected.select(thread.key); onOpenFile(thread.root) }} />}
          </span>
        </div>
      )}
      {code.length > 0 && <CodeLines lines={code} path={thread.path} label={`Code at ${place}`} />}
      <div className="pr-thread-remarks">
        <RemarkView remark={thread.root} now={now} thread={thread} />
        {replies > 0 && (
          <LimitedList
            name={`replies:${thread.key}`}
            items={thread.replies}
            initial={PANEL_LIMITS.repliesPerThread}
            newest
            noun={{ one: 'reply', many: 'replies' }}
            className="pr-thread-replies"
            holds={(reply, id) => reply.id === id}
            render={(reply) => <li key={reply.id}><RemarkView remark={reply} now={now} thread={thread} /></li>}
          />
        )}
        {actions && thread.host?.canReply !== false
          ? <ThreadReply thread={thread} onResolve={resolve} />
          : <div className="pr-thread-foot"><ThreadFix thread={thread} />{resolve && <ResolveButton thread={thread} onResolve={resolve} />}</div>}
      </div>
    </div>
  )
})
