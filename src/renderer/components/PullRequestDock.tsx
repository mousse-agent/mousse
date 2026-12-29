import { useMemo, useRef, useState, type RefObject } from 'react'
import type { IssueDetail } from '../../shared/issues'
import { MAX_REVIEW_COMMENTS, type ReviewVerdict } from '../../shared/pullRequestRemarks'
import type { PullRequestDetail } from '../../shared/pullRequests'
import { useDictation } from '../dictation/useDictation'
import { Check, ChevronDown, CircleAlert, CircleCheck, CircleDot, CircleX, Clock, Eye, Mic, Pencil, Stop, Trash2, X } from '../lib/icons'
import { forgetFailure, linePlace, linesTaken, pageDraft, readyLines, removeLineComments, sendDraft, setDraftText, setDraftVerdict, usePageDraft, useSending, type PendingLineComment } from '../stores/pullRequestDrafts'
import { setPullRequestPlace } from '../stores/pullRequestFilesStore'
import { RowMenu } from './integrations/RowMenu'
import { placeLines } from './pullRequestFiles/placeLines'
import { useRemarkTools } from './PullRequestRemarks'
import { RemarkInput } from './RemarkInput'
import { CardPopover } from './sideCard/CardPopover'
import { Spinner } from './ui/Spinner'
import { showToast } from './ui/Toast'

const counted = (count: number, what = 'comment'): string => `${count} ${what}${count === 1 ? '' : 's'}`

/** The line comments of the review: the ones that go out with it, and the ones whose code changed, which stay. */
function useReviewLines(draft: string): { ready: PendingLineComment[]; left: PendingLineComment[] } {
  const lines = usePageDraft(draft, (held) => held.lines)
  return useMemo(() => ({ ready: readyLines(lines), left: lines.filter((line) => !line.open && line.lostIn) }), [lines])
}

/** Takes comments that were not sent away, with an Undo. */
export function discardLines(draft: string, lines: readonly PendingLineComment[]): void {
  const undo = removeLineComments(draft, lines.map(({ id }) => id))
  if (!lines.some(({ body }) => body.trim())) return
  showToast({ key: 'line-comments-discarded', message: lines.length === 1 ? 'Comment discarded' : `${lines.length} comments discarded`, action: { label: 'Undo', run: undo } })
}

/** The comment box under the page: a comment, a review of a pull request, or closing an issue with a comment. */
export function CommentDock({ of }: { of: { kind: 'pull'; page: PullRequestDetail } | { kind: 'issue'; page: IssueDetail } }) {
  const { draft, actions, mentions } = useRemarkTools()
  const text = usePageDraft(draft, (held) => held.text)
  const { ready } = useReviewLines(draft)
  const comment = useSending(draft, 'comment')
  const review = useSending(draft, 'review')
  const [preview, setPreview] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const busy = comment.busy || review.busy
  const written = text.trim() !== ''
  if (!actions) return null

  const change = (next: string) => {
    forgetFailure(draft, 'comment')
    forgetFailure(draft, 'review')
    setDraftText(draft, next)
  }
  const send = async (): Promise<boolean> => {
    if (busy || !written) return false
    const sent = await sendDraft(draft, 'comment', text, (begin) => actions.change({ type: 'comment', body: text, send: begin() }, undefined, () => true), (held) => (held.text === text ? { text: '' } : {}))
    if (sent) setPreview(false)
    return sent
  }
  /** The comment goes first: an issue is never closed without the words that say why. */
  const setOpen = async (open: boolean, reason?: 'completed' | 'not_planned') => {
    if (written && !await send()) return
    await actions.change({ type: 'state', open, ...(reason ? { reason } : {}) })
  }
  const Look = preview ? Pencil : Eye
  return (
    <div className="pr-dock">
      {comment.failed && <p className="pr-panel-error" role="alert">Your comment is still here. {comment.failed}</p>}
      <RemarkInput label="Write a comment" value={text} busy={busy} preview={preview && written} mentions={mentions} inputRef={input} onChange={change} onSend={() => void send()}>
        <span className="pr-write-tools">
          {written && (
            <button type="button" className="pr-remark-tool" title={preview ? 'Write' : 'Preview'} aria-label={preview ? 'Write' : 'Preview'} onClick={() => setPreview(!preview)}>
              <Look size={15} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
          <Dictate input={input} text={text} draft={draft} disabled={busy || preview} onText={change} />
          {written && <button type="button" className="pr-panel-action pr-send" disabled={busy} aria-busy={comment.busy} title="Send (Ctrl+Enter)" onClick={() => void send()}>{comment.busy ? 'Sending…' : comment.failed ? 'Send again' : 'Comment'}</button>}
          {of.kind === 'pull'
            ? (of.page.state === 'open' || ready.length > 0) && <ReviewMenu page={of.page} />
            : of.page.state === 'open'
              ? (
                <RowMenu
                  label="Close issue"
                  buttonClassName="pr-panel-action"
                  placement="above-end"
                  disabled={busy}
                  trigger={<>Close issue<ChevronDown size={12} strokeWidth={2} aria-hidden="true" /></>}
                  items={[
                    { label: written ? 'Comment and close as completed' : 'Close as completed', icon: CircleCheck, action: 'close', onSelect: () => void setOpen(false, 'completed') },
                    { label: written ? 'Comment and close as not planned' : 'Close as not planned', icon: CircleX, action: 'close-not-planned', onSelect: () => void setOpen(false, 'not_planned') }
                  ]}
                />
              )
              : <button type="button" className="pr-panel-action" disabled={busy} onClick={() => void setOpen(true)}><CircleDot size={13} strokeWidth={1.8} aria-hidden="true" />{written ? 'Comment and reopen' : 'Reopen issue'}</button>}
        </span>
      </RemarkInput>
    </div>
  )
}

/** Speech into a comment, with the composer's own dictation. */
export function Dictate({ input, text, draft, disabled, onText }: { input: RefObject<HTMLTextAreaElement | null>; text: string; draft: string; disabled: boolean; onText: (text: string) => void }) {
  const dictation = useDictation({
    disabled,
    draftKey: draft,
    onTranscript: (heard, instead) => {
      const held = input.current?.value ?? text
      if (instead && held.includes(instead)) return onText(held.replace(instead, () => heard))
      const at = input.current?.selectionStart ?? held.length
      const before = held.slice(0, at)
      const after = held.slice(at)
      onText(`${before}${before && !/\s$/.test(before) ? ' ' : ''}${heard}${after && !/^\s/.test(after) ? ' ' : ''}${after}`)
      input.current?.focus()
    }
  })
  const { isRecording, recordingPending, transcribing, downloading } = dictation
  const problem = dictation.error?.message ?? dictation.missing?.message ?? null
  const working = recordingPending || transcribing || downloading !== null
  const label = downloading ? `Downloading ${downloading}. Stop` : isRecording ? 'Stop and write it down' : transcribing ? 'Writing it down' : 'Dictate'
  const press = () => {
    dictation.dismissError()
    if (downloading) dictation.cancelDownload()
    else if (isRecording) dictation.stop()
    else dictation.start()
  }
  return (
    <>
      {(problem ?? dictation.notice) && <span className="pr-panel-time" role="status">{problem ?? dictation.notice}</span>}
      {isRecording && <span className="pr-panel-time" role="status">Listening</span>}
      <button type="button" className="pr-remark-tool" title={label} aria-label={label} aria-pressed={isRecording} disabled={disabled || recordingPending || transcribing} onClick={press}>
        {isRecording ? <Stop size={15} strokeWidth={1.8} aria-hidden="true" /> : working ? <Spinner size={13} /> : <Mic size={15} strokeWidth={1.8} aria-hidden="true" />}
      </button>
    </>
  )
}

/** The review: its overall comment, its line comments, the decision, and Send. `label` names it where nothing else does. */
function ReviewMenu({ page, label }: { page: PullRequestDetail; label?: string }) {
  const { draft, actions, mentions, viewer } = useRemarkTools()
  const text = usePageDraft(draft, (held) => held.text)
  const verdict = usePageDraft(draft, (held) => held.verdict)
  const { ready, left } = useReviewLines(draft)
  const { busy, failed } = useSending(draft, 'review')
  const comment = useSending(draft, 'comment')
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const written = text.trim() !== ''
  const own = viewer !== null && viewer.toLowerCase() === page.author.toLowerCase()
  const chosen: ReviewVerdict = own ? 'comment' : verdict
  const choices: Array<{ verdict: ReviewVerdict; label: string; detail: string }> = [
    { verdict: 'comment', label: 'Comment', detail: ready.length > 0 ? `With your ${counted(ready.length, 'line comment')}` : 'Without a decision' },
    { verdict: 'approve', label: 'Approve', detail: own ? 'Not on your own pull request' : 'Counts toward merging' },
    { verdict: 'request_changes', label: 'Request changes', detail: own ? 'Not on your own pull request' : 'Says it should not merge yet' }
  ]
  const missing = ready.length > MAX_REVIEW_COMMENTS
    ? `One review takes ${MAX_REVIEW_COMMENTS} line comments. Send some with Comment now`
    : chosen === 'request_changes' && !written ? 'Say what should change' : chosen === 'comment' && !written && ready.length === 0 ? 'Write a comment first' : null
  const send = async () => {
    if (!actions || busy || comment.busy || missing) return
    let went = ready
    const sent = await sendDraft(
      draft, 'review', JSON.stringify([chosen, text, ready.map(({ id, body }) => [id, body])]),
      async (begin) => {
        let head = page.headSha
        if (ready.length > 0) {
          // After a push the lines are looked for first. A comment that can't go is said before anything is sent.
          const placed = await placeLines(draft, actions.target, page.headSha)
          head = placed.head
          went = readyLines(placed.lines).filter(({ id }) => ready.some((line) => line.id === id))
          if (went.length < ready.length) return `The code under ${counted(ready.length - went.length, 'comment')} changed in a later push. Send it again to leave ${ready.length - went.length === 1 ? 'that one' : 'those'} out.`
        }
        const comments = went.map(({ path, line, startLine, side, body }) => ({ path, line, ...(startLine ? { startLine } : {}), side, body }))
        return actions.change({ type: 'review', verdict: chosen, body: text, head, comments, send: begin() }, undefined, () => true)
      },
      (held) => ({ ...(held.text === text ? { text: '' } : {}), verdict: 'comment', lines: held.lines.filter((line) => !went.some(({ id, body }) => id === line.id && body === line.body)) }),
      ready.map(({ id }) => linePlace(id))
    )
    if (!sent) return
    linesTaken(draft, went)
    setOpen(false)
  }
  const row = (line: PendingLineComment) => (
    <li key={line.id}>
      <button type="button" className="pr-review-line" title={`${line.path}, line ${line.line}`} onClick={() => { setOpen(false); setPullRequestPlace(page.identity, { view: 'files', commit: null, comment: line.id }) }}>
        <code>{line.path.slice(line.path.lastIndexOf('/') + 1)}:{line.line}</code>
        <span>{line.body}</span>
      </button>
      <button type="button" className="pr-remark-tool" title="Remove" aria-label={`Remove the comment on ${line.path} line ${line.line}`} disabled={busy} onClick={() => discardLines(draft, [line])}><X size={13} strokeWidth={2} aria-hidden="true" /></button>
    </li>
  )
  return (
    <>
      <button ref={anchor} type="button" className={`pr-panel-action pr-review-open${label ? ' pr-send' : ''}`} aria-haspopup="dialog" aria-expanded={open} disabled={comment.busy} onClick={() => setOpen(!open)}>
        {label ?? 'Review'}{!label && ready.length > 0 && <span className="pr-panel-count">{ready.length}</span>}<ChevronDown size={12} strokeWidth={2} aria-hidden="true" />
      </button>
      <CardPopover open={open} anchorRef={anchor} placement="above-end" label="Review" className="pr-review" initialFocusRef={input} sizeKey={`${text.length}:${failed}:${ready.length}:${left.length}`} onClose={() => setOpen(false)}>
        <RemarkInput label="Overall comment" value={text} busy={busy} mentions={mentions} inputRef={input} onChange={(next) => { forgetFailure(draft, 'review'); setDraftText(draft, next) }} onSend={() => void send()} />
        {ready.length > 0 && <ul className="pr-review-lines" aria-label="Your line comments">{ready.map(row)}</ul>}
        {left.length > 0 && (
          <>
            <p className="pr-picker-foot">Not sent, their code changed:</p>
            <ul className="pr-review-lines" aria-label="Line comments that are not sent">{left.map(row)}</ul>
          </>
        )}
        <div role="radiogroup" aria-label="Decision" data-mousse-decision="">
          {choices.map((choice) => {
            const off = own && choice.verdict !== 'comment'
            return (
              <button key={choice.verdict} type="button" role="radio" aria-checked={chosen === choice.verdict} aria-disabled={off || undefined} disabled={busy} data-verdict={choice.verdict} className="row-menu-item pr-review-choice" onClick={() => { if (!off) setDraftVerdict(draft, choice.verdict) }}>
                <span className="pr-picker-tick" aria-hidden="true">{chosen === choice.verdict && <Check size={14} strokeWidth={2} />}</span>
                <span className="row-menu-item-label">{choice.label}</span>
                <span className="row-menu-item-detail">{choice.detail}</span>
              </button>
            )
          })}
        </div>
        {failed && <p className="pr-picker-foot pr-picker-error" role="alert">Your review is still here. {failed}</p>}
        <div className="pr-edit-actions">
          <button type="button" className="pr-panel-action pr-send" aria-busy={busy} aria-disabled={missing !== null || undefined} disabled={busy} title={missing ?? 'Send (Ctrl+Enter)'} onClick={() => void send()}>{busy ? 'Sending…' : failed ? 'Send again' : 'Send review'}</button>
        </div>
      </CardPopover>
    </>
  )
}

/** Under the files: the comments that wait for the review, while there are any. */
export function ReviewBar({ page }: { page: PullRequestDetail }) {
  const { draft, actions } = useRemarkTools()
  const { ready, left } = useReviewLines(draft)
  const { busy } = useSending(draft, 'review')
  if (!actions || ready.length + left.length === 0) return null
  return (
    <div className="pr-review-bar">
      <span className="pr-review-bar-text" role="status">
        {ready.length > 0 && <span><Clock size={14} strokeWidth={1.8} aria-hidden="true" />{counted(ready.length)}<span className="pr-review-bar-where"> in your review</span>, not sent yet</span>}
        {left.length > 0 && <span className="pr-review-bar-left"><CircleAlert size={14} strokeWidth={1.8} aria-hidden="true" />{ready.length > 0 ? `${left.length} left out, the code changed` : `${counted(left.length)} can’t be sent, the code changed`}</span>}
      </span>
      <button type="button" className="pr-panel-action" aria-label="Discard" title="Discard" disabled={busy} onClick={() => discardLines(draft, [...ready, ...left])}><Trash2 size={13} strokeWidth={1.8} aria-hidden="true" /><span>Discard</span></button>
      <ReviewMenu page={page} label="Submit review" />
    </div>
  )
}
