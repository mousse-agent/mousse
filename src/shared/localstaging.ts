/**
 * The Localstaging checklist: what the localstaging script says is in a version (`localstaging.json` beside the app,
 * written by `scripts/localstaging.mjs`), the owner's works / broken marks on it, and the calls between the window
 * and main. Only Mousse localstaging has a manifest; the normal app answers null and shows nothing.
 */

/** A PR in the version. */
export interface LocalstagingPullRequest {
  number: number
  title: string
  /** One line from the PR body (its Problem or Change section); the title when the script had none. */
  summary?: string
  url: string
  /** The PR's head commit in this version. A mark holds only while the head is the same. */
  head: string
  files: string[]
  /** It changes only tests, docs or scripts: nothing to try in the app. */
  nothingToTry: boolean
}

/** A ready PR the script could not put in, and why. */
export interface LocalstagingLeftOut {
  number: number
  title: string
  url: string
  reason: string
  /** The script's plain-words reason, such as "#3299 clashes with #3314 in native/net-helper/ENGINE_COMMIT". */
  line: string
}

export interface LocalstagingManifest {
  /** The version id, such as `20261217-1430-1a2b3c4`. */
  id: string
  version: string
  /** Master's commit the PRs were combined onto. */
  base: string
  commit: string
  builtAt: string
  /** `owner/name` on GitHub. */
  repo: string
  included: LocalstagingPullRequest[]
  leftOut: LocalstagingLeftOut[]
}

export type LocalstagingVerdict = 'works' | 'broken'

/** A comment "Send to #N" posted on the PR. */
export interface LocalstagingComment {
  id: number
  url: string
  postedAt: string
}

/** The owner's mark on one PR head. */
export interface LocalstagingMark {
  verdict: LocalstagingVerdict
  /** What went wrong, as typed; kept while the PR is marked, also after it is sent. */
  note?: string
  /** The version the mark was made in; a later version with the same PR head keeps showing it. */
  versionId: string
  markedAt: string
  comment?: LocalstagingComment
}

/** What the panel shows: the version, and the marks on its PRs by PR number (only those whose head matches). */
export interface LocalstagingPanelState {
  manifest: LocalstagingManifest
  marks: Record<number, LocalstagingMark>
}

export type LocalstagingResult =
  | { ok: true; state: LocalstagingPanelState; comment?: LocalstagingComment }
  | { ok: false; error: string; state?: LocalstagingPanelState }

export const LOCALSTAGING_IPC = {
  get: 'localstaging:get',
  mark: 'localstaging:mark',
  note: 'localstaging:note',
  send: 'localstaging:send',
  undoSend: 'localstaging:undo-send'
} as const

/** The longest note sent; the field stops there. */
export const LOCALSTAGING_NOTE_MAX = 4000

const REPO = /^[\w.-]+\/[\w.-]+$/
const SHA = /^[0-9a-f]{7,64}$/i

const text = (value: unknown): value is string => typeof value === 'string'
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/** The manifest as the panel reads it; null when it is missing or not a manifest. Unknown fields are dropped. Pure. */
export function parseLocalstagingManifest(raw: unknown): LocalstagingManifest | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (!text(value.id) || !value.id || !text(value.base) || !SHA.test(value.base) || !text(value.repo) || !REPO.test(value.repo)) return null
  if (!Array.isArray(value.included)) return null
  const included: LocalstagingPullRequest[] = []
  for (const item of value.included) {
    const pr = (item ?? {}) as Record<string, unknown>
    if (!count(pr.number) || !text(pr.title) || !text(pr.head) || !SHA.test(pr.head)) continue
    included.push({
      number: pr.number,
      title: pr.title,
      ...(text(pr.summary) && pr.summary.trim() ? { summary: pr.summary.trim() } : {}),
      url: text(pr.url) ? pr.url : `https://github.com/${value.repo}/pull/${pr.number}`,
      head: pr.head,
      files: Array.isArray(pr.files) ? pr.files.filter(text) : [],
      nothingToTry: pr.nothingToTry === true
    })
  }
  const leftOut: LocalstagingLeftOut[] = []
  for (const item of Array.isArray(value.leftOut) ? value.leftOut : []) {
    const pr = (item ?? {}) as Record<string, unknown>
    if (!count(pr.number) || !text(pr.title)) continue
    leftOut.push({
      number: pr.number,
      title: pr.title,
      url: text(pr.url) ? pr.url : `https://github.com/${value.repo}/pull/${pr.number}`,
      reason: text(pr.reason) ? pr.reason : '',
      line: text(pr.line) && pr.line ? pr.line : `#${pr.number} left out`
    })
  }
  return {
    id: value.id,
    version: text(value.version) ? value.version : '',
    base: value.base,
    commit: text(value.commit) ? value.commit : '',
    builtAt: text(value.builtAt) ? value.builtAt : '',
    repo: value.repo,
    included,
    leftOut
  }
}

const short = (sha: string) => sha.slice(0, 7)

/**
 * The comment "Send to #N" posts: the note, then where it was seen, so the PR's author can tell it from a review and
 * can rule out the other PRs in the same build. Pure.
 */
export function brokenCommentBody(manifest: LocalstagingManifest, pr: LocalstagingPullRequest, note: string): string {
  const others = manifest.included.filter((other) => other.number !== pr.number).map((other) => `#${other.number}`)
  const together = others.length ? `, built together with ${others.join(', ')}` : ', with no other PR'
  return [
    '**Broken in Mousse localstaging**',
    '',
    note.trim(),
    '',
    `Version \`${manifest.id}\`: master \`${short(manifest.base)}\` with this PR at \`${short(pr.head)}\`${together}.`
  ].join('\n')
}
