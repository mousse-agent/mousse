import { useRef, useState, type RefObject } from 'react'
import type { IssueDetail } from '../../shared/issues'
import type { ReviewVerdict } from '../../shared/pullRequestRemarks'
import type { PullRequestDetail } from '../../shared/pullRequests'
import { useDictation } from '../dictation/useDictation'
import { Check, ChevronDown, CircleCheck, CircleDot, CircleX, Eye, Mic, Pencil, Stop, X } from '../lib/icons'
import { forgetFailure, removeLineComment, sendDraft, setDraftText, setDraftVerdict, usePageDraft, useSending } from '../stores/pullRequestDrafts'
import { RowMenu } from './integrations/RowMenu'
import { useRemarkTools } from './PullRequestRemarks'
import { RemarkInput } from './RemarkInput'
import { CardPopover } from './sideCard/CardPopover'
import { Spinner } from './ui/Spinner'

const lineCount = (count: number): string => `${count} line ${count === 1 ? 'comment' : 'comments'}`

/** The comment box under the page: a comment, a review of a pull request, or closing an issue with a comment. */
export function CommentDock({ of }: { of: { kind: 'pull'; page: PullRequestDetail } | { kind: 'issue'; page: IssueDetail } }) {
  const { draft, actions, mentions } = useRemarkTools()
  const text = usePageDraft(draft, (held) => held.text)
  const lines = usePageDraft(draft, (held) => held.lines.length)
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
    const sent = await sendDraft(draft, 'comment', text, (sending) => actions.change({ type: 'comment', body: text, send: sending }, undefined, () => true), (held) => (held.text === text ? { text: '' } : {}))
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
            ? (of.page.state === 'open' || lines > 0) && <ReviewMenu page={of.page} />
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

/** Speech into the comment box, with the composer's own dictation. */
function Dictate({ input, text, draft, disabled, onText }: { input: RefObject<HTMLTextAreaElement | null>; text: string; draft: string; disabled: boolean; onText: (text: string) => void }) {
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

function ReviewMenu({ page }: { page: PullRequestDetail }) {
  const { draft, actions, mentions, viewer } = useRemarkTools()
  const { text, verdict, lines } = usePageDraft(draft, (held) => held)
  const { busy, failed } = useSending(draft, 'review')
  const comment = useSending(draft, 'comment')
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const written = text.trim() !== ''
  const own = viewer !== null && viewer.toLowerCase() === page.author.toLowerCase()
  const chosen: ReviewVerdict = own ? 'comment' : verdict
  const choices: Array<{ verdict: ReviewVerdict; label: string; detail: string }> = [
    { verdict: 'comment', label: 'Comment', detail: lines.length > 0 ? `With your ${lineCount(lines.length)}` : 'Without a decision' },
    { verdict: 'approve', label: 'Approve', detail: own ? 'Not on your own pull request' : 'Counts toward merging' },
    { verdict: 'request_changes', label: 'Request changes', detail: own ? 'Not on your own pull request' : 'Says it should not merge yet' }
  ]
  const missing = chosen === 'request_changes' && !written ? 'Say what should change' : chosen === 'comment' && !written && lines.length === 0 ? 'Write a comment first' : null
  const send = async () => {
    if (!actions || busy || comment.busy || missing) return
    const comments = lines.map(({ id: _id, ...line }) => line)
    const sent = await sendDraft(
      draft, 'review', JSON.stringify([chosen, text, comments, page.headSha]),
      (sending) => actions.change({ type: 'review', verdict: chosen, body: text, head: page.headSha, comments, send: sending }, undefined, () => true),
      (held) => ({ ...(held.text === text ? { text: '' } : {}), verdict: 'comment', lines: held.lines.filter((line) => !lines.some(({ id }) => id === line.id)) })
    )
    if (sent) setOpen(false)
  }
  return (
    <>
      <button ref={anchor} type="button" className="pr-panel-action pr-review-open" aria-haspopup="dialog" aria-expanded={open} disabled={comment.busy} onClick={() => setOpen(!open)}>
        Review{lines.length > 0 && <span className="pr-panel-count">{lines.length}</span>}<ChevronDown size={12} strokeWidth={2} aria-hidden="true" />
      </button>
      <CardPopover open={open} anchorRef={anchor} placement="above-end" label="Review" className="pr-review" initialFocusRef={input} sizeKey={`${text.length}:${failed}:${lines.length}`} onClose={() => setOpen(false)}>
        <RemarkInput label="Overall comment" value={text} busy={busy} mentions={mentions} inputRef={input} onChange={(next) => { forgetFailure(draft, 'review'); setDraftText(draft, next) }} onSend={() => void send()} />
        {lines.length > 0 && (
          <ul className="pr-review-lines" aria-label="Your line comments">
            {lines.map((line) => (
              <li key={line.id}>
                <code title={line.path}>{line.path.slice(line.path.lastIndexOf('/') + 1)}:{line.line}</code>
                <span title={line.body}>{line.body}</span>
                <button type="button" className="pr-remark-tool" title="Remove" aria-label={`Remove the comment on ${line.path} line ${line.line}`} disabled={busy} onClick={() => removeLineComment(draft, line.id)}><X size={13} strokeWidth={2} aria-hidden="true" /></button>
              </li>
            ))}
          </ul>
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
