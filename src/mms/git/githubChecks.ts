import type { PullRequestCheckLog, PullRequestIdentity } from '../../shared/pullRequests'
import { ghFailureText, type ExecutableRunner } from './ghRunner'
import { rethrowGitPolicyError } from './gitPolicy'

/**
 * The end of a failed check's log on GitHub Actions: the lines of the step that failed, up to its last error, as a person
 * would scroll to on GitHub. A log can be hundreds of megabytes, so it is read line by line and only its end is kept.
 */

/** The most lines of a log that are shown and sent, and the longest one. */
export const CHECK_LOG_LINES = 80
const LINE_CHARS = 400
/** Lines held while the log goes by; what follows the last error is dropped from them. */
const HELD_LINES = 400
/** A log that sends nothing for this long, or takes this long in all, is given up. */
const SILENCE_MS = 20_000
const TIMEOUT_MS = 90_000

const JOB_JQ = '{status, steps: [.steps[]? | {name, conclusion, from: .started_at, to: .completed_at}]}'

interface Step {
  name: string
  from: number
  to: number
}

/** GitHub's own ids of the run and job a check's page names, when that is an Actions job of this repository. */
export function actionsJob(url: string, { host, nameWithOwner }: Pick<PullRequestIdentity, 'host' | 'nameWithOwner'>): { job: string; run: string } | null {
  const match = /^https:\/\/([^/]+\/[^/]+\/[^/]+)\/actions\/runs\/(\d{1,20})\/job\/(\d{1,20})(?:[/?#]|$)/.exec(url)
  return match && match[1].toLowerCase() === `${host}/${nameWithOwner}`.toLowerCase() ? { run: match[2], job: match[3] } : null
}

const actionsOf = (page: PullRequestIdentity) => `repos/${page.nameWithOwner.split('/').map(encodeURIComponent).join('/')}/actions`

/** Whether each of these jobs or runs ran for `commit`, as GitHub says itself: a check's own link can name any it likes. */
export async function ranForCommit(run: ExecutableRunner, page: PullRequestIdentity, commit: string, of: 'job' | 'run', ids: readonly string[]): Promise<boolean> {
  const commits = await Promise.all(ids.map(async (id) => {
    try {
      return (await run('gh', ['api', '--hostname', page.host, `${actionsOf(page)}/${of}s/${id}`, '--jq', '.head_sha'])).stdout.trim()
    } catch (error) {
      rethrowGitPolicyError(error)
      if (/\(HTTP 404\)/.test(ghFailureText(error))) return null
      throw error
    }
  }))
  return commit !== '' && commits.every((ranFor) => ranFor === commit)
}

const none = (why: string): PullRequestCheckLog => ({ step: null, lines: [], truncated: false, none: why })

const BAD_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled'])

function failedStep(steps: unknown): Step | null {
  for (const entry of Array.isArray(steps) ? steps : []) {
    const { name, conclusion, from, to } = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
    if (typeof name !== 'string' || !BAD_CONCLUSIONS.has(String(conclusion))) continue
    return { name, from: Date.parse(String(from)), to: Date.parse(String(to)) }
  }
  return null
}

/** The time GitHub writes before each line, with more digits than a date takes. */
const STAMP = /^\uFEFF?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?Z ?/
/** Colours and other terminal codes. */
const TERMINAL_CODES = /\u001b(?:\[[0-?]*[ -/]*(?:[@-~]|$)|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g
const MARK = /^##\[(\w+)\]/

/** Keeps the end of one step of a log while the whole of it goes by. */
export class LogEnd {
  private held: Array<{ text: string; mark: string }> = []
  private dropped = false
  private inside: boolean

  constructor(private readonly step: Pick<Step, 'from' | 'to'> | null) {
    this.inside = !this.bounded
  }

  private get bounded(): boolean {
    return this.step !== null && !Number.isNaN(this.step.from) && !Number.isNaN(this.step.to)
  }

  add(raw: string): void {
    const stamp = STAMP.exec(raw)
    // A step's times are whole seconds, so its last line can be up to one later. A line without a time belongs to the one before.
    if (stamp && this.bounded) {
      const at = Date.parse(`${stamp[1]}Z`)
      this.inside = at >= this.step!.from && at <= this.step!.to
    }
    if (!this.inside) return
    const text = (stamp ? raw.slice(stamp[0].length) : raw).replace(TERMINAL_CODES, '').replace(CONTROLS, '')
    const mark = MARK.exec(text)?.[1] ?? ''
    this.held.push({ text: mark ? text.slice(mark.length + 4) : text, mark })
    if (this.held.length > HELD_LINES) {
      this.held.shift()
      this.dropped = true
    }
  }

  end(): { lines: string[]; truncated: boolean } {
    let lines = this.held
    const lastError = lines.map(({ mark }) => mark).lastIndexOf('error')
    if (lastError >= 0) lines = lines.slice(0, lastError + 1)
    // What the step runs and with which settings comes first in a group of its own; what it printed starts after it.
    const command = lines.map(({ text, mark }) => mark === 'group' && text.startsWith('Run ')).lastIndexOf(true)
    const printed = command < 0 ? -1 : lines.findIndex(({ mark }, index) => index > command && mark === 'endgroup')
    const cut = printed < 0 ? 0 : printed + 1
    const shown = lines.slice(cut).filter(({ text, mark }) => mark !== 'endgroup' && text.trim() !== '')
    return {
      lines: shown.slice(-CHECK_LOG_LINES).map(({ text }) => (text.length > LINE_CHARS ? `${text.slice(0, LINE_CHARS - 1)}…` : text.trimEnd())),
      truncated: shown.length > CHECK_LOG_LINES || (cut === 0 && this.dropped)
    }
  }
}

export async function readGitHubCheckLog(run: ExecutableRunner, page: PullRequestIdentity, job: string): Promise<PullRequestCheckLog> {
  const address = `${actionsOf(page)}/jobs/${job}`
  const failure = (error: unknown): PullRequestCheckLog => {
    rethrowGitPolicyError(error)
    const said = ghFailureText(error)
    if (/\(http 4(?:04|10)\)|log not found|has expired/i.test(said)) return none('GitHub doesn’t have this log, or no longer has it.')
    if (/\(http 403\)|must have [\w ]*(?:rights|access)/i.test(said) && !/rate limit/i.test(said)) return none('Your GitHub account can’t read this log.')
    return none(`The log could not be read. ${said.replace(/^gh: /, '')}`.trim())
  }
  let info: { status?: unknown; steps?: unknown }
  try {
    const { stdout } = await run('gh', ['api', '--hostname', page.host, address, '--jq', JOB_JQ])
    info = JSON.parse(stdout) as typeof info
  } catch (error) {
    return failure(error)
  }
  if (info.status !== 'completed') return none('GitHub has the log once the whole job is done.')
  const step = failedStep(info.steps)
  const log = new LogEnd(step)
  const read = (...flags: string[]) => run('gh', ['api', ...flags, '--hostname', page.host, `${address}/logs`], {
    silenceMs: SILENCE_MS,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    onLine: ({ text }) => log.add(text)
  })
  try {
    // A newer gh prints no answer with colours in it unless it is told to; an older one doesn't know the flag.
    await read('--allow-escape-sequences').catch((error: unknown) => {
      if (!/unknown flag/i.test(ghFailureText(error))) throw error
      return read()
    })
  } catch (error) {
    return failure(error)
  }
  const { lines, truncated } = log.end()
  return lines.length > 0 ? { step: step?.name ?? null, lines, truncated, none: null } : { ...none('This step wrote nothing to its log.'), step: step?.name ?? null }
}
