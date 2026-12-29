import { useEffect, useMemo, useState } from 'react'
import type { PullRequestTarget } from '../../../shared/pullRequestChanges'
import type { GuideCode, GuideStep, PullRequestGuide } from '../../../shared/pullRequestGuide'
import type { PullRequestFile } from '../../../shared/pullRequestFiles'
import { Check, ChevronRight, Eye, GitCommitHorizontal, RefreshCw } from '../../lib/icons'
import { openSettingsSection } from '../../lib/settingsNavigation'
import { useChangesStore } from '../../stores/changesStore'
import { draftKey } from '../../stores/pullRequestDrafts'
import { usePullRequestCommits, usePullRequestFiles } from '../../stores/pullRequestFilesStore'
import { cancelGuide, usePullRequestGuides, writeGuide } from '../../stores/pullRequestGuides'
import { plural, viewedState } from '../changes/changesModel'
import { AskMenu } from '../PullRequestAsk'
import { codePlace, codeRange } from '../pullRequestAskLogic'
import { codeLines } from '../pullRequestActivityLogic'
import { useKept } from '../pullRequestPanelMemory'
import { CodeLines } from '../PullRequestRemarks'
import { pullRequestViewedKey, type LinePlace } from './filesModel'
import { doneSteps, guideAge, guideSize, nextStep, shortNames, stepFiles } from './guideModel'
import './pullRequestGuide.css'

type OpenFile = (path: string, line: LinePlace | null) => void

/** Files a step names beside its title; the rest are a number there and named inside. */
const NAMED = 2

/** Text an agent wrote: nothing in it is a link or a picture, and only `code` looks different. */
function Words({ text }: { text: string }) {
  return <>{text.split(/`([^`]+)`/).map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part))}</>
}

/** A file of the guide. One the pull request no longer changes is only a name. */
function FileLink({ path, here, onOpen, className = 'pr-guide-file', children }: { path: string; here: boolean; onOpen: () => void; className?: string; children: string }) {
  return <button type="button" className={className} disabled={!here} title={here ? `Open ${path} in Files` : `${path} is not changed any more`} onClick={onOpen}>{children}</button>
}

function Excerpt({ code, name, here, current, onOpen }: { code: GuideCode; name: string; here: boolean; current: boolean; onOpen: OpenFile }) {
  const lines = useMemo(() => codeLines(code), [code])
  const { side, from } = codeRange(code)
  return (
    <div className="pr-guide-code">
      <FileLink path={code.path} here={here} className="pr-guide-place" onOpen={() => onOpen(code.path, current ? { side, line: from } : null)}>{codePlace(code, name)}</FileLink>
      <CodeLines lines={lines} path={code.path} label={`Lines of ${codePlace(code, code.path)}`} />
      {code.more && <p className="pr-guide-cut">It goes on in the file.</p>}
    </div>
  )
}

/** Counts the seconds a guide takes, so a long one is seen to go on. */
function Seconds({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [])
  return <span className="pr-guide-seconds" aria-hidden="true">{Math.max(0, Math.floor((now - since) / 1_000))} s</span>
}

function Step({ step, number, done, open, files, names, current, onToggle, onTick, onOpen }: {
  step: GuideStep
  number: number
  done: boolean
  open: boolean
  files: ReadonlyMap<string, PullRequestFile>
  /** `shortNames` of the guide's files. */
  names: ReadonlyMap<string, string>
  /** The guide is of what the page shows, so its lines are where it says. */
  current: boolean
  onToggle: () => void
  onTick: () => void
  onOpen: OpenFile
}) {
  const id = `pr-guide-step-${number}`
  const own = stepFiles(step, files).length
  const shown = new Set(step.code.map(({ path }) => path))
  const rest = step.files.filter((path) => !shown.has(path))
  const link = (path: string) => <FileLink key={path} path={path} here={files.has(path)} onOpen={() => onOpen(path, null)}>{names.get(path)!}</FileLink>
  return (
    <li className="pr-guide-step" data-done={done || undefined}>
      <button
        type="button"
        className="pr-guide-circle"
        aria-pressed={done}
        aria-label={`Step ${number}: ${done ? 'viewed' : `mark ${plural(own, 'file')} as viewed`}`}
        title={own === 0 ? undefined : done ? 'Mark as not viewed' : `Mark ${plural(own, 'file')} as viewed`}
        disabled={own === 0}
        onClick={onTick}
      >
        {done ? <Check size={13} strokeWidth={2.4} aria-hidden="true" /> : number}
      </button>
      <div className="pr-guide-main">
        <div className="pr-guide-head">
          <h3 className="pr-guide-title">
            <button type="button" className="pr-guide-toggle" aria-expanded={open} aria-controls={id} onClick={onToggle}><Words text={step.title} /></button>
          </h3>
          <span className="pr-guide-files">
            {step.files.slice(0, NAMED).map(link)}
            {step.files.length > NAMED && <span>{step.files.length - NAMED} more</span>}
          </span>
          <ChevronRight className="pr-guide-chevron" size={15} strokeWidth={1.8} aria-hidden="true" />
        </div>
        {step.text && <p className="pr-guide-text"><Words text={step.text} /></p>}
        {open && (
          <div className="pr-guide-inside" id={id}>
            {step.look && (
              <p className="pr-guide-look">
                <Eye size={16} strokeWidth={1.8} aria-hidden="true" />
                <span><strong>Look closely:</strong> <Words text={step.look} /></span>
              </p>
            )}
            {step.code.map((code, index) => <Excerpt key={index} code={code} name={names.get(code.path)!} here={files.has(code.path)} current={current} onOpen={onOpen} />)}
            <div className="pr-guide-foot">
              {rest.length > 0 && <div className="pr-guide-list">{shown.size > 0 && <span>Also in this step</span>}{rest.map(link)}</div>}
              <AskMenu subject={{ type: 'step', step }} ask="Ask about this" className="pr-panel-action pr-guide-ask" placement="below-end" />
            </div>
          </div>
        )}
      </div>
    </li>
  )
}

/** The files no step is about, and the ones the agent did not see: a guide is not all there is to read. */
function Outside({ guide, files, onOpen }: { guide: PullRequestGuide; files: ReadonlyMap<string, PullRequestFile>; onOpen: OpenFile }) {
  const [open, setOpen] = useKept('guide-outside', false)
  const all = guide.others.length + guide.notRead.length
  if (all === 0) return null
  const part = (why: string, paths: readonly string[]) => paths.length > 0 && (
    <>
      <p className="pr-guide-why">{why}</p>
      <ul className="pr-guide-paths">
        {paths.map((path) => <li key={path}><FileLink path={path} here={files.has(path)} onOpen={() => onOpen(path, null)}>{path}</FileLink></li>)}
      </ul>
    </>
  )
  return (
    <section className="pr-guide-outside">
      <button type="button" className="pr-guide-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight className="pr-guide-chevron" size={15} strokeWidth={1.8} aria-hidden="true" />
        Not in the guide
        <span>{guide.notRead.length > 0 ? `${plural(all, 'file')}, ${guide.notRead.length === all ? 'none of them read' : `${guide.notRead.length} of them not read`}` : plural(all, 'file')}</span>
      </button>
      {open && (
        <div className="pr-guide-outside-lists">
          {part('Read, but in no step', guide.others)}
          {part('Not read by the agent: over the size limit, generated, or without lines on GitHub', guide.notRead)}
        </div>
      )}
    </section>
  )
}

/** The order to read a pull request in, written by an agent once someone asks for it, with a tick for what was read. */
export function PullRequestGuideView({ target, headSha, fileCount, onOpen }: { target: PullRequestTarget; headSha: string; fileCount: number; onOpen: OpenFile }) {
  const key = draftKey(target)
  const guide = usePullRequestGuides((state) => state.guides[key] ?? null)
  const writing = usePullRequestGuides((state) => state.writing[key] ?? null)
  const failed = usePullRequestGuides((state) => state.failed[key] ?? null)
  const current = guide?.headSha === headSha
  const read = usePullRequestFiles(target, null, headSha)
  const commits = usePullRequestCommits(target, headSha, guide !== null && !current)
  const files = useMemo(() => new Map((read?.value?.files ?? []).map((file) => [file.path, file])), [read?.value])
  const names = useMemo(() => shortNames(guide?.steps.flatMap((step) => [...step.files, ...step.code.map(({ path }) => path)]) ?? []), [guide])
  const marks = useChangesStore((state) => state.viewed)
  const keyOf = (path: string) => pullRequestViewedKey(target, null, path)
  const done = guide ? doneSteps(guide.steps, files, (file) => viewedState(marks[keyOf(file.path)], file.version) === 'viewed') : []
  // Until a step is opened or closed by hand, the first unfinished one is open.
  const [opened, setOpened] = useKept<{ of: PullRequestGuide; steps: readonly number[] } | null>('guide-steps', null)
  const first = nextStep(done)
  const open = opened?.of === guide ? opened!.steps : first === null || !read?.value ? [] : [first]
  // It is written with this computer's own model and GitHub login, and the page is another's.
  const elsewhere = Boolean(target.threadId || target.projectId)

  const tick = (index: number) => {
    const { markViewed, clearViewed } = useChangesStore.getState()
    const own = stepFiles(guide!.steps[index], files)
    if (done[index]) return own.forEach((file) => clearViewed(keyOf(file.path)))
    own.forEach((file) => markViewed(keyOf(file.path), file.version))
    const next = nextStep(done.map((is, at) => is || at === index), index)
    setOpened({ of: guide!, steps: [...open.filter((at) => at !== index && at !== next), ...(next === null ? [] : [next])] })
  }

  const write = (label: string) => (elsewhere
    ? <p className="pr-guide-line">This page is read by another computer. Open the pull request there to write a guide.</p>
    : <button type="button" className="pr-panel-action" onClick={() => void writeGuide(target, headSha)}>{label}</button>)
  // No model chosen yet is a step to take, not a fault.
  const failure = failed && !writing && (
    <p className={`${failed.noModel ? 'pr-guide-line' : 'pr-panel-error'} pr-guide-failed`} role="alert">
      {failed.noModel ? failed.reason : `Couldn’t write the guide. ${failed.reason}`}
      {failed.noModel && <button type="button" className="pr-panel-action" onClick={() => openSettingsSection('agents', 'agents-title-model')}>Open settings</button>}
    </p>
  )
  const progress = writing && (
    <>
      <span className="pr-guide-doing" role="status">Reading the diff of {plural(fileCount, 'file')} and writing the steps…</span>
      <Seconds since={writing.since} />
      <button type="button" className="pr-panel-action" onClick={() => cancelGuide(target)}>Cancel</button>
    </>
  )

  if (!guide) {
    return (
      <div className="pr-guide pr-guide-none">
        {progress ? <div className="pr-guide-start">{progress}</div> : (
          <div className="pr-guide-start">
            <p className="pr-guide-line">An agent can read the diff and write the order to read it in.</p>
            {write('Write a guide')}
          </div>
        )}
        {failure}
      </div>
    )
  }
  const age = guideAge(guide, headSha, commits?.value ?? null)
  return (
    <div className="pr-guide">
      {(age || writing) && (
        <div className="pr-head-strip" data-tone="new">
          <GitCommitHorizontal size={15} strokeWidth={1.8} aria-hidden="true" />
          {progress || <><span className="pr-head-strip-text">{age}</span>{!elsewhere && write('Write again')}</>}
        </div>
      )}
      {failure}
      <div className="pr-guide-intro">
        <p className="pr-guide-line">{guideSize(guide)} Written by an agent from the diff, so check it against the code.</p>
        {!age && !writing && !elsewhere && (
          <button type="button" className="pr-panel-icon-btn" title="Write the guide again" aria-label="Write the guide again" onClick={() => void writeGuide(target, headSha)}>
            <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        <AskMenu subject={{ type: 'guide', guide }} ask="Ask about this" placement="below-end" />
      </div>
      <ol className="pr-guide-steps">
        {guide.steps.map((step, index) => (
          <Step
            key={index}
            step={step}
            number={index + 1}
            done={done[index]}
            open={open.includes(index)}
            files={files}
            names={names}
            current={current}
            onToggle={() => setOpened({ of: guide, steps: open.includes(index) ? open.filter((at) => at !== index) : [...open, index] })}
            onTick={() => tick(index)}
            onOpen={onOpen}
          />
        ))}
      </ol>
      <Outside guide={guide} files={files} onOpen={onOpen} />
      {read?.error && !read.value && <p className="pr-panel-error" role="alert">Couldn’t load the files, so steps can’t be ticked: {read.error}</p>}
    </div>
  )
}
