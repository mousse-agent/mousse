import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CircleAlert, Clock, FileText, Pencil, Trash2 } from '../../lib/icons'
import {
  changeLineComment, editLineComment, forgetFailure, linePlace, linesTaken, sendDraft, usePageDraft, usePullRequestDrafts, useSending, type PendingLineComment
} from '../../stores/pullRequestDrafts'
import { Dictate, discardLines } from '../PullRequestDock'
import { shownName, threadPlace, type CodeLine } from '../pullRequestActivityLogic'
import { useKept } from '../pullRequestPanelMemory'
import { Body } from '../PullRequestPanelParts'
import { PersonMark } from '../PullRequestPickers'
import { CodeLines, ToolButton, useRemarkTools } from '../PullRequestRemarks'
import { RemarkInput } from '../RemarkInput'

/** `BotReach.ts:38-40`. */
export const linePlaceText = ({ path, line, startLine }: Pick<PendingLineComment, 'path' | 'line' | 'startLine'>): string => threadPlace({ path, line, startLine: startLine ?? null })

/** Why a comment stays, and the code it was about, which nothing else shows any more. */
function Lost({ line }: { line: PendingLineComment }) {
  const { anchor, side } = line
  const first = line.startLine ?? line.line
  const code = useMemo(() => anchor.lines.map((text, at): CodeLine => ({
    kind: 'same', oldLine: side === 'LEFT' ? first + at : null, newLine: side === 'LEFT' ? null : first + at, text
  })), [anchor, side, first])
  return (
    <>
      <CodeLines lines={code} path={line.path} label="The code as it was" />
      <p className="pr-line-lost" role="status"><CircleAlert size={14} strokeWidth={1.8} aria-hidden="true" />This code changed after you wrote this, so it stays here and is not sent.</p>
    </>
  )
}

/** The form of a comment on lines: Write or Preview, dictation, and what to do with it. */
function LineForm({ line, focus, onMoved, note, busy, actions, onSend, onLeave }: {
  line: PendingLineComment
  /** It takes the keys each time this goes up. */
  focus: number
  /** It goes, perhaps to stand elsewhere, while the person is not in it. */
  onMoved: () => void
  note: ReactNode
  busy: boolean
  actions: ReactNode
  onSend: () => void
  onLeave: () => void
}) {
  const { draft, mentions } = useRemarkTools()
  const [preview, setPreview] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const form = useRef<HTMLDivElement>(null)
  /** It was opened, and the keys are still on their way to it. */
  const coming = useRef(focus > 0)
  // The keys go on in the file once the form is gone.
  useLayoutEffect(() => {
    const box = form.current
    return () => {
      if (box?.contains(document.activeElement)) box.closest<HTMLElement>('.pr-file')?.focus({ preventScroll: true })
      else if (!coming.current) onMoved()
    }
  }, [])
  const change = (body: string) => {
    forgetFailure(draft, linePlace(line.id))
    editLineComment(draft, line.id, body)
  }
  // The diff makes room for it in one of the next frames; before that it can't have the focus.
  useEffect(() => {
    if (!focus) return
    coming.current = true
    let frames = 0
    const take = () => {
      const area = input.current
      area?.focus({ preventScroll: true })
      if (document.activeElement !== area && ++frames < 30) {
        frame = requestAnimationFrame(take)
        return
      }
      coming.current = false
      area?.setSelectionRange(area.value.length, area.value.length)
      form.current?.scrollIntoView({ block: 'nearest' })
    }
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(take) })
    return () => cancelAnimationFrame(frame)
  }, [focus])
  const where = line.startLine ? `Comment on lines ${line.startLine} to ${line.line}` : `Comment on line ${line.line}`
  return (
    <div ref={form} className="pr-thread pr-line-form" data-remark-id={line.id}>
      {note}
      <RemarkInput
        className="pr-line-write"
        label={line.lostIn ? 'Comment' : where}
        value={line.body}
        busy={busy}
        preview={preview}
        mentions={mentions}
        inputRef={input}
        onChange={change}
        onSend={onSend}
        onEscape={line.body.trim() ? undefined : onLeave}
      >
        <span className="pr-write-tools">
          <button type="button" className="pr-write-mode" aria-pressed={!preview} onClick={() => setPreview(false)}>Write</button>
          <button type="button" className="pr-write-mode" aria-pressed={preview} onClick={() => setPreview(true)}>Preview</button>
          <Dictate input={input} text={line.body} draft={`${draft}\u0000${line.id}`} disabled={busy || preview} onText={change} />
          <span className="pr-line-do">{actions}</span>
        </span>
      </RemarkInput>
    </div>
  )
}

/** A comment on lines that is not sent: its form while it is written, then as it will read. */
export const LineComment = memo(function LineComment({ id, inDiff, fresh, onMoved }: {
  id: string
  inDiff: 'line' | 'file'
  /** Goes up each time its form is opened by a press on its lines; 0 when it was not the last one. */
  fresh: number
  onMoved: (id: string) => void
}) {
  const { draft, actions, viewer } = useRemarkTools()
  const line = usePageDraft(draft, ({ lines }) => lines.find((candidate) => candidate.id === id))
  // While one of the review is edited: its words before. What is typed is in the review at once, so sending it has them.
  const [before, setBefore] = useKept<string | null>(`line-edit:${id}`, null)
  const [editing, setEditing] = useState(false)
  const { busy, failed } = useSending(draft, linePlace(id))
  if (!line || !actions) return null

  const written = line.body.trim() !== ''
  const can = written && !busy && !line.lostIn
  const add = () => { if (can) changeLineComment(draft, id, { open: undefined }) }
  const sendNow = async () => {
    if (!can) return
    const { path, line: last, startLine, side, body, head } = line
    // On the commit it was written on, whose lines these are.
    const sent = await sendDraft(
      draft, linePlace(id), body,
      (begin) => actions.change({ type: 'review', verdict: 'comment', body: '', head, comments: [{ path, line: last, ...(startLine ? { startLine } : {}), side, body }], send: begin() }, undefined, () => true),
      ({ lines }) => ({ lines: lines.filter((other) => other.id !== id) })
    )
    if (sent) linesTaken(draft, [line])
  }
  const place = inDiff === 'file' && !line.lostIn && (
    <div className="pr-thread-head"><FileText size={14} strokeWidth={1.8} aria-hidden="true" /><span className="pr-thread-place"><bdi>{linePlaceText(line)}</bdi></span></div>
  )
  const lost = line.lostIn && <Lost line={line} />
  if (line.open || before !== null) {
    const leave = () => {
      if (line.open) return discardLines(draft, [line])
      editLineComment(draft, id, before ?? line.body)
      setBefore(null)
    }
    const keep = () => { if (written) setBefore(null) }
    return (
      <LineForm
        line={line}
        focus={fresh + Number(editing)}
        onMoved={() => onMoved(id)}
        busy={busy}
        note={<>{place}{lost}{failed && <p className="pr-panel-error" role="alert">Your comment is still here. {failed}</p>}</>}
        onSend={line.open ? add : keep}
        onLeave={leave}
        actions={line.open ? (
          <>
            <button type="button" className="pr-panel-action" disabled={busy} onClick={leave}>Cancel</button>
            <button type="button" className="pr-panel-action" disabled={!can} aria-busy={busy} onClick={() => void sendNow()}>{busy ? 'Sending…' : failed ? 'Send again' : 'Comment now'}</button>
            <button type="button" className="pr-panel-action pr-send" disabled={!can} title="Add to review (Ctrl+Enter)" onClick={add}>Add to review</button>
          </>
        ) : (
          <>
            <button type="button" className="pr-panel-action" onClick={leave}>Cancel</button>
            <button type="button" className="pr-panel-action pr-send" disabled={!written} title="Save (Ctrl+Enter)" onClick={keep}>Save</button>
          </>
        )}
      />
    )
  }
  return (
    <div className="pr-thread" data-remark-id={id}>
      {place}
      {lost}
      <Written
        line={line}
        viewer={viewer}
        state={<span className="pr-not-sent"><Clock size={13} strokeWidth={1.8} aria-hidden="true" />Not sent</span>}
        tools={(
          <>
            <ToolButton label="Edit" icon={Pencil} onClick={() => { setEditing(true); setBefore(line.body) }} />
            <ToolButton label="Remove" icon={Trash2} onClick={() => discardLines(draft, [line])} />
          </>
        )}
      />
    </div>
  )
})

function Written({ line, viewer, state, tools }: { line: PendingLineComment; viewer: string | null; state: ReactNode; tools?: ReactNode }) {
  const name = shownName(viewer ?? 'You')
  return (
    <div className="pr-thread-remarks">
      <article className="pr-remark">
        <PersonMark name={name} />
        <div className="pr-remark-main">
          <header className="pr-remark-head">
            <span className="pr-remark-who"><span className="pr-panel-author">{name}</span>{state}</span>
            {tools && <span className="pr-remark-tools">{tools}</span>}
          </header>
          <Body text={line.body} truncated={false} url="" clip={line.id} />
        </div>
      </article>
    </div>
  )
}

/** One the host has taken, until the page is read with it. */
export function TakenLine({ id }: { id: string }) {
  const { draft, viewer } = useRemarkTools()
  const line = usePullRequestDrafts(({ taken }) => taken[draft]?.find((candidate) => candidate.id === id))
  return line ? <div className="pr-thread"><Written line={line} viewer={viewer} state={<span className="pr-panel-time">just now</span>} /></div> : null
}
