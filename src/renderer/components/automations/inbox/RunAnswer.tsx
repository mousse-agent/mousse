// What a run said and made, under the last step it came to: its last reply, whole, and its files. A short file shows
// where it is listed; any other opens beside the run.
import { useEffect, useRef, useState, type MouseEvent } from 'react'
import type { InboxRun, RunAnswer as Answer } from '../../../../shared/automationInbox'
import type { HandedFile } from '../../../../shared/handedFiles'
import { Markdown, restoreMousseHref } from '../../../chat/components/agent-elements/markdown'
import { useTallEnoughToFold } from '../../../chat/components/agent-elements/message-fold'
import { ReplyImageMessage, THREAD_IMAGES, TranscriptThread } from '../../../chat/components/agent-elements/thread-images'
import { FileSpreadsheet, FileText, GitPullRequest, Image, type IconComponent } from '../../../lib/icons'
import { closeRailPages } from '../../../lib/railPages'
import type { HandedFileTarget } from '../../../stores/filesStore'
import { useAppStore } from '../../../stores/appStore'
import { clearViewedPullRequest } from '../../../stores/pullRequestStore'
import { classifyLink, routeLink } from '../../../utils/chatLinks'
import { viewKindForPath } from '../../../utils/fileEditor'
import { readAnswer } from './inboxStore'
import { continueRun } from './runThread'
import { PR_CHECKS, usePrChecks } from './RunParts'

/** A reply taller than this folds, once it is well over it. */
const FOLD_HEIGHT = 420
/** The largest text file and picture shown where they are listed. */
const SHORT_TEXT_BYTES = 2_000
const SHORT_PICTURE_BYTES = 3 * 1024 * 1024

export function fileIcon(path: string): IconComponent {
  if (viewKindForPath(path) === 'image') return Image
  return /\.(csv|tsv|xlsx?)$/i.test(path) ? FileSpreadsheet : FileText
}

/** What an ended run said; undefined while it is read, null when it couldn't be. */
function useAnswer(run: InboxRun, attempt: number): Answer | null | undefined {
  const [read, setRead] = useState<{ key: string; answer: Answer | null }>()
  const key = `${run.id}\n${run.endedAt ?? ''}\n${attempt}`
  const { id, endedAt } = run
  useEffect(() => {
    if (!endedAt) return
    let live = true
    readAnswer({ id, endedAt }).then((answer) => { if (live) setRead({ key, answer }) }, () => { if (live) setRead({ key, answer: null }) })
    return () => { live = false }
  }, [key, id, endedAt])
  return read?.key === key ? read.answer : undefined
}

export function RunAnswer({ run, onFile }: { run: InboxRun; onFile: (file: HandedFileTarget) => void }) {
  const [attempt, setAttempt] = useState(0)
  const answer = useAnswer(run, attempt)
  if (!run.endedAt) return null
  if (answer === null) {
    return <p className="mail-note" role="alert">Its reply couldn’t be read. <button type="button" className="mail-link" onClick={() => setAttempt((count) => count + 1)}>Try again</button></p>
  }
  const { messageId, text, files } = answer ?? {}
  if (!text && !files?.length && !run.pr) return null
  const threadId = run.threadId ?? ''
  return (
    <div className="mail-answer" data-testid="mail-answer">
      {text ? <Reply key={run.id} run={run} messageId={messageId ?? null} text={text} /> : null}
      {messageId ? files?.map((file) => (
        <FileRow key={file.id} file={file} target={{ threadId, messageId, fileId: file.id, name: file.name, path: file.path, size: file.size, type: file.type }} onOpen={onFile} />
      )) : null}
      {run.pr ? <PullRequestRow run={run} number={run.pr.number} /> : null}
    </div>
  )
}

/** The reply, folded when it is long. Its links open where they show: a web page in the person's browser, a file in the run's thread. */
function Reply({ run, messageId, text }: { run: InboxRun; messageId: string | null; text: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const tall = useTallEnoughToFold(ref, text, FOLD_HEIGHT, FOLD_HEIGHT * 1.3)
  const follow = (event: MouseEvent) => {
    const raw = (event.target as Element).closest?.('a[href]')?.getAttribute('href')
    const href = raw ? restoreMousseHref(raw) : ''
    const link = href ? classifyLink(href) : undefined
    if (!link || link.kind === 'thread' || link.kind === 'reject') return
    event.preventDefault()
    event.stopPropagation()
    if (link.kind === 'web') window.open(link.url, '_blank', 'noopener,noreferrer')
    else if (link.kind === 'bot') { closeRailPages(); routeLink(href) }
    else void continueRun(run).then(() => routeLink(href, { threadId: run.threadId }))
  }
  return (
    <TranscriptThread.Provider value={run.threadId ?? null}>
      <ReplyImageMessage.Provider value={messageId}>
        <div ref={ref} className="mail-reply" data-folded={(tall && !open) || undefined} onClickCapture={follow}>
          <Markdown content={text} images={THREAD_IMAGES} />
        </div>
        {tall ? <button type="button" className="mail-link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show all'}</button> : null}
      </ReplyImageMessage.Provider>
    </TranscriptThread.Provider>
  )
}

function FileRow({ file, target, onOpen }: { file: HandedFile; target: HandedFileTarget; onOpen: (file: HandedFileTarget) => void }) {
  const Icon = fileIcon(file.path)
  return (
    <div className="mail-file" data-testid="mail-file">
      <button type="button" className="mail-btn mail-file-btn" title={`Open ${file.name}`} onClick={() => onOpen(target)}>
        <Icon size={14} aria-hidden="true" />
        <span className="mail-file-name">{file.name}</span>
        {file.caption ? <span className="mail-file-caption">{file.caption}</span> : null}
      </button>
      <ShortFile file={file} target={target} />
    </div>
  )
}

/** A short text, a small table or a picture, shown where its file is listed. Nothing for another file, or one that can't be read here. */
function ShortFile({ file, target }: { file: HandedFile; target: HandedFileTarget }) {
  const kind = viewKindForPath(file.path)
  const short = kind === 'image' ? file.type === 'image' && file.size <= SHORT_PICTURE_BYTES
    : (kind === 'markdown' || kind === 'text') && file.type === 'text' && file.size <= SHORT_TEXT_BYTES
  const [shown, setShown] = useState<{ text: string } | { url: string }>()
  const { threadId, messageId, fileId } = target
  useEffect(() => {
    if (!short) return
    let live = true
    let url: string | undefined
    void window.mousse.threads.handedFile(threadId, messageId, fileId).then((asset) => {
      const data = asset.data instanceof Uint8Array ? asset.data : Uint8Array.from(asset.data as ArrayLike<number>)
      if (!live) return
      if (kind === 'image') setShown({ url: url = URL.createObjectURL(new Blob([data as BlobPart], { type: asset.mimeType })) })
      else setShown({ text: new TextDecoder().decode(data) })
    }).catch(() => undefined)
    return () => {
      live = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [short, kind, threadId, messageId, fileId])
  if (!shown) return null
  if ('url' in shown) return <img className="mail-file-picture" src={shown.url} alt={file.caption ?? file.name} />
  return <div className="mail-reply mail-file-text"><Markdown content={kind === 'markdown' ? shown.text : asMarkdown(file.path, shown.text)} /></div>
}

/** A plain text file as Markdown: a comma or tab separated one as a table, any other as it is written. */
export function asMarkdown(path: string, text: string): string {
  const mark = /\.csv$/i.test(path) ? ',' : /\.tsv$/i.test(path) ? '\t' : undefined
  const lines = text.trim().split(/\r?\n/)
  // One with quoted cells is left as written, rather than cut in the wrong places.
  if (!mark || text.includes('"') || lines.length < 2) return `\`\`\`text\n${text.trim().replace(/```/g, '``\u200b`')}\n\`\`\``
  const row = (line: string) => `| ${line.split(mark).map((cell) => cell.trim().replace(/\|/g, '\\|')).join(' | ')} |`
  return [row(lines[0]!), row(lines[0]!.replace(new RegExp(`[^${mark}]+`, 'g'), '---')), ...lines.slice(1).map(row)].join('\n')
}

/** The run thread's pull request and its checks; it opens there. */
function PullRequestRow({ run, number }: { run: InboxRun; number: number }) {
  const checks = usePrChecks(run.threadId, run.pr)
  const open = () => void continueRun(run).then(() => {
    clearViewedPullRequest()
    useAppStore.getState().openSurfaceKind('pullRequest')
  })
  return (
    <div className="mail-file">
      <button type="button" className="mail-btn mail-file-btn" data-testid="mail-pr" title={`Open #${number} in its thread`} onClick={open}>
        <GitPullRequest size={14} aria-hidden="true" />
        <span className="mail-file-name">#{number}</span>
        {PR_CHECKS[checks] ? <span className="mail-file-caption">{PR_CHECKS[checks]}</span> : null}
      </button>
    </div>
  )
}
