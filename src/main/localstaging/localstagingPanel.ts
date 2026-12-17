import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ipcMain } from 'electron'
import { atomicWriteJsonSync } from '../../mms/data/AtomicFs'
import { classifyGhFailure, defaultRunner, isMissingExecutable, processMessage, type ExecutableRunner } from '../../mms/git/ghRunner'
import { userAction } from '../../mms/git/gitPolicy'
import { logError } from '../../mms/log/diag'
import type { AppFlavour } from '../../shared/appFlavour'
import {
  brokenCommentBody,
  LOCALSTAGING_IPC,
  LOCALSTAGING_NOTE_MAX,
  parseLocalstagingManifest,
  type LocalstagingComment,
  type LocalstagingManifest,
  type LocalstagingMark,
  type LocalstagingPanelState,
  type LocalstagingResult,
  type LocalstagingVerdict
} from '../../shared/localstaging'

/** The manifest the localstaging script writes beside the app (`resources/app/localstaging.json`). */
export const MANIFEST_FILE = 'localstaging.json'

/** The marks file in localstaging's own home. */
export const MARKS_FILE = join('localstaging', 'marks.json')

/** Marks kept at most, newest first; older PR heads drop off. */
const MARKS_KEPT = 500

/** The manifest in `appPath`; null when there is none or it cannot be read. */
export function readLocalstagingManifest(appPath: string): LocalstagingManifest | null {
  try {
    return parseLocalstagingManifest(JSON.parse(readFileSync(join(appPath, MANIFEST_FILE), 'utf8')))
  } catch {
    return null
  }
}

/** A mark belongs to a PR head, not to a version: a new version with the same head keeps it. */
const markKey = (number: number, head: string) => `${number}@${head}`

export interface MarksStore {
  read(): Record<string, LocalstagingMark>
  write(marks: Record<string, LocalstagingMark>): void
}

/** `<home>/localstaging/marks.json`, replaced atomically. Unreadable reads as no marks. */
export function marksFile(home: string): MarksStore {
  const path = join(home, MARKS_FILE)
  return {
    read() {
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as { marks?: unknown }
        return raw.marks && typeof raw.marks === 'object' ? raw.marks as Record<string, LocalstagingMark> : {}
      } catch {
        return {}
      }
    },
    write(marks) {
      atomicWriteJsonSync(path, { version: 1, marks })
    }
  }
}

/** What went wrong with a `gh` call, in plain words. */
function ghError(error: unknown): string {
  if (isMissingExecutable(error)) return 'GitHub CLI (gh) was not found. Install it and sign in with gh auth login.'
  const message = processMessage(error)
  const kind = classifyGhFailure(message)
  if (kind === 'unauthenticated') return 'GitHub CLI is not signed in. Run gh auth login, then try again.'
  if (kind === 'rate-limited') return 'GitHub is limiting requests right now. Try again in a minute.'
  return message.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? 'GitHub did not answer.'
}

/**
 * The checklist behind the Localstaging panel: one version's manifest and the owner's marks on its PRs. "Send to #N"
 * posts the note as a comment on that PR from the owner's `gh` account, and only on a PR in this version.
 */
export class LocalstagingPanel {
  constructor(private readonly options: { manifest: LocalstagingManifest; store: MarksStore; runGh?: ExecutableRunner; now?: () => Date }) {}

  state(): LocalstagingPanelState {
    const all = this.options.store.read()
    const marks: Record<number, LocalstagingMark> = {}
    for (const pr of this.options.manifest.included) {
      const mark = all[markKey(pr.number, pr.head)]
      if (mark?.verdict === 'works' || mark?.verdict === 'broken') marks[pr.number] = mark
    }
    return { manifest: this.options.manifest, marks }
  }

  /** Marks a PR works or broken, or clears its mark (null). A note and a sent comment stay with a broken mark. */
  mark(number: number, verdict: LocalstagingVerdict | null): LocalstagingResult {
    const pr = this.pr(number)
    if (!pr) return this.refuse(number)
    this.update(pr, (current) => verdict === null ? undefined : {
      ...current,
      verdict,
      versionId: this.options.manifest.id,
      markedAt: this.now()
    })
    return { ok: true, state: this.state() }
  }

  /** Keeps the note typed for a broken PR, so it is still there after a restart. */
  note(number: number, note: string): LocalstagingResult {
    const pr = this.pr(number)
    if (!pr) return this.refuse(number)
    const text = String(note).slice(0, LOCALSTAGING_NOTE_MAX)
    this.update(pr, (current) => current ? { ...current, note: text } : undefined)
    return { ok: true, state: this.state() }
  }

  /** Marks the PR broken and posts the note on it, saying it comes from this localstaging version. */
  async send(number: number, note: string): Promise<LocalstagingResult> {
    const pr = this.pr(number)
    if (!pr) return this.refuse(number)
    const text = String(note).trim()
    if (!text) return { ok: false, error: 'Write what went wrong first.', state: this.state() }
    if (text.length > LOCALSTAGING_NOTE_MAX) return { ok: false, error: `Keep the note under ${LOCALSTAGING_NOTE_MAX} characters.`, state: this.state() }
    const { repo } = this.options.manifest
    let comment: LocalstagingComment
    try {
      const { stdout } = await this.gh([
        'api', '-X', 'POST', `repos/${repo}/issues/${pr.number}/comments`,
        '-f', `body=${brokenCommentBody(this.options.manifest, pr, text)}`,
        '--jq', '{id: .id, url: .html_url}'
      ], `Send to #${pr.number}`)
      const posted = JSON.parse(stdout) as { id?: unknown; url?: unknown }
      if (typeof posted.id !== 'number' || typeof posted.url !== 'string') throw new Error('GitHub did not say which comment it made.')
      comment = { id: posted.id, url: posted.url, postedAt: this.now() }
    } catch (error) {
      return { ok: false, error: `Could not post on #${pr.number}: ${ghError(error)}`, state: this.state() }
    }
    this.update(pr, (current) => ({
      ...current,
      verdict: 'broken',
      note: text,
      versionId: current?.versionId ?? this.options.manifest.id,
      markedAt: current?.markedAt ?? this.now(),
      comment
    }))
    return { ok: true, state: this.state(), comment }
  }

  /** Deletes the comment "Send to #N" posted; the PR stays marked broken with its note. */
  async undoSend(number: number): Promise<LocalstagingResult> {
    const pr = this.pr(number)
    if (!pr) return this.refuse(number)
    const comment = this.state().marks[pr.number]?.comment
    if (!comment) return { ok: true, state: this.state() }
    try {
      await this.gh(['api', '-X', 'DELETE', `repos/${this.options.manifest.repo}/issues/comments/${comment.id}`], `Undo the comment on #${pr.number}`)
    } catch (error) {
      return { ok: false, error: `Could not remove the comment on #${pr.number}: ${ghError(error)}`, state: this.state() }
    }
    this.update(pr, (current) => {
      if (!current) return undefined
      const { comment: _removed, ...rest } = current
      return rest
    })
    return { ok: true, state: this.state() }
  }

  private gh(args: string[], label: string) {
    return (this.options.runGh ?? defaultRunner)('gh', args, { userRequested: userAction('button', label), timeoutMs: 30_000 })
  }

  private pr(number: number) {
    return this.options.manifest.included.find((pr) => pr.number === number)
  }

  private refuse(number: number): LocalstagingResult {
    return { ok: false, error: `#${number} is not in this localstaging version.`, state: this.state() }
  }

  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString()
  }

  private update(pr: { number: number; head: string }, change: (current: LocalstagingMark | undefined) => LocalstagingMark | undefined): void {
    const all = this.options.store.read()
    const key = markKey(pr.number, pr.head)
    const next = change(all[key])
    if (next) all[key] = next
    else delete all[key]
    const kept = Object.entries(all)
      .sort(([, a], [, b]) => (b.markedAt ?? '').localeCompare(a.markedAt ?? ''))
      .slice(0, MARKS_KEPT)
    this.options.store.write(Object.fromEntries(kept))
  }
}

const number = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) ? value : -1)

/**
 * Answers the window's Localstaging panel. Only Mousse localstaging with a manifest beside its app has a panel; every
 * other app answers null, reads nothing and shows nothing. Each call reads the marks from disk, so a second window
 * sees the same marks.
 */
export function startLocalstagingPanel(options: { flavour: AppFlavour; appPath: string; home: string; runGh?: ExecutableRunner }): LocalstagingPanel | null {
  const manifest = options.flavour.id === 'localstaging' ? readLocalstagingManifest(options.appPath) : null
  const panel = manifest ? new LocalstagingPanel({ manifest, store: marksFile(options.home), runGh: options.runGh }) : null
  for (const channel of Object.values(LOCALSTAGING_IPC)) ipcMain.removeHandler(channel)
  ipcMain.handle(LOCALSTAGING_IPC.get, () => panel?.state() ?? null)
  if (!panel) return null
  const guarded = <T>(work: () => T | Promise<T>) => async (): Promise<T | LocalstagingResult> => {
    try {
      return await work()
    } catch (error) {
      logError('localstaging', 'The Localstaging panel could not save', error)
      return { ok: false, error: 'Could not save the mark. Try again.' }
    }
  }
  ipcMain.handle(LOCALSTAGING_IPC.mark, (_event, pr: unknown, verdict: unknown) =>
    guarded(() => panel.mark(number(pr), verdict === 'works' || verdict === 'broken' ? verdict : null))())
  ipcMain.handle(LOCALSTAGING_IPC.note, (_event, pr: unknown, note: unknown) =>
    guarded(() => panel.note(number(pr), typeof note === 'string' ? note : ''))())
  ipcMain.handle(LOCALSTAGING_IPC.send, (_event, pr: unknown, note: unknown) =>
    guarded(() => panel.send(number(pr), typeof note === 'string' ? note : ''))())
  ipcMain.handle(LOCALSTAGING_IPC.undoSend, (_event, pr: unknown) => guarded(() => panel.undoSend(number(pr)))())
  return panel
}
