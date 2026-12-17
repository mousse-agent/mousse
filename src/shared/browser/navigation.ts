/**
 * What becomes of a page a managed browser loads, in a few plain classes shared by every user of
 * the browser worker (bots, thread agents, group chats) and by the person watching a bot's browser.
 *
 * - A navigation is **done** once its page has committed and its document is ready. Waiting longer
 *   for every image and script (`load`) is reported as **still loading**, never as a failure: the
 *   agent can carry on or wait (`browser_wait` with `document-ready`).
 * - A navigation that **fails** opened no page: the site can't be reached, the site's headers
 *   refused it, the browser refused the address itself (an unsafe port, its own rules, a
 *   certificate it does not trust), or the browser can't start. Chromium's own code (`net::ERR_…`)
 *   is kept for details.
 * - A page that **opened** is never a failure because of what is on it or the status it came with.
 *   What it shows comes as plain notes: a sign-in form, a cookie banner or a consent dialog over
 *   the page, a human check (part of the page, or over all of it), the HTTP status of an error
 *   page (401, 403, 404, 429, 5xx).
 *
 * Browser-safe.
 */

export type BrowserProblemKind = 'unreachable' | 'blocked' | 'needs-you' | 'browser-refused' | 'cannot-start'

/**
 * Why a site needs a person. No page is classed this way any more (such a page opens with a note);
 * kept so a problem from an older worker or computer still reads.
 */
export type BrowserNeedsYouReason = 'sign-in' | 'consent' | 'human-check'

/** Why the browser refused an address itself. */
export type BrowserRefusedReason = 'unsafe-port' | 'browser-rules' | 'certificate'

export interface BrowserProblem {
  kind: BrowserProblemKind
  /** For `needs-you`: what the person is needed for; for `browser-refused`: why the browser would not go. */
  reason?: BrowserNeedsYouReason | BrowserRefusedReason
  /** Chromium's own code (`net::ERR_NAME_NOT_RESOLVED`) or the HTTP status (`HTTP 403`): details only. */
  code?: string
  /** The site, for the plain line. */
  host?: string
  /** For `cannot-start`: why, in plain words. */
  cause?: string
}

/** What a page that opened shows: plain facts, never a failure. */
export type BrowserPageNote =
  | { kind: 'sign-in-form' }
  | { kind: 'cookie-banner' }
  /** A consent dialog that covers the page. */
  | { kind: 'consent-wall' }
  /** A human check: part of the page (a form's check), or over the whole page (`covers`). */
  | { kind: 'human-check'; covers?: true }
  /** The site answered with an error status and a page (401, 403, 404, 429, 5xx…): it is open. */
  | { kind: 'http-status'; status: number; retryAfterSeconds?: number }

/** A navigation's outcome. */
export interface BrowserNavigation {
  /** Where the tab is: the address it went to, or the one it really ended on (`replaced`). */
  url: string
  /**
   * `ready`: the page committed, its document is ready and it loaded. `loading`: it committed (or
   * the site has not answered yet) and is still loading: not a failure. `failed`: see `problem`.
   */
  state: 'ready' | 'loading' | 'failed'
  /** Why it failed (only when `failed`). */
  problem?: BrowserProblem
  /** What the page that opened shows that the agent may deal with. */
  notes?: BrowserPageNote[]
  /** The address started a download instead of opening a page: the tab stays where it was. */
  download?: { name: string }
  /** Another navigation (the page's own, or a newer one) replaced the one asked for: `url` is where the tab is. */
  replaced?: { asked: string }
}

/** The error code of a browser call that failed for one of these reasons. */
export const BROWSER_PROBLEM_CODES = {
  unreachable: 'site_unreachable',
  blocked: 'site_blocked',
  'needs-you': 'needs_person',
  'browser-refused': 'browser_refused',
  'cannot-start': 'browser_cannot_start'
} as const satisfies Record<BrowserProblemKind, string>

export type BrowserProblemCode = (typeof BROWSER_PROBLEM_CODES)[BrowserProblemKind]

const KIND_OF_CODE = Object.fromEntries(Object.entries(BROWSER_PROBLEM_CODES).map(([kind, code]) => [code, kind])) as Record<BrowserProblemCode, BrowserProblemKind>

/** The class of a browser error code, when it is one of these. */
export function browserProblemKindOfCode(code: string | undefined): BrowserProblemKind | undefined {
  return code ? KIND_OF_CODE[code as BrowserProblemCode] : undefined
}

/** The browser refusing an address by its own rules (an extension, a policy, an address it never opens). */
const BROWSER_RULES = /^net::ERR_(BLOCKED_BY_CLIENT|BLOCKED_BY_ADMINISTRATOR|NETWORK_ACCESS_DENIED|ACCESS_DENIED|DISALLOWED_URL_SCHEME|BLOCKED_BY_PRIVATE_NETWORK_ACCESS_CHECKS|BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS)$/
/** A secure connection the browser does not trust. */
const CERTIFICATE_ERRORS = /^net::ERR_(CERT_[A-Z_]+|INSECURE_RESPONSE|SSL_PINNED_KEY_NOT_IN_CERT_CHAIN|BAD_SSL_CLIENT_AUTH_CERT)$/
/** The site's own answer refusing the page (its headers). */
const SITE_REFUSALS = /^net::ERR_(BLOCKED_BY_RESPONSE|BLOCKED_BY_CSP)$/

/** The main document's answer, when the site gave one. */
export interface BrowserNavigationResponse { status: number; retryAfterSeconds?: number }

/** How a navigation Chromium reported as failed went, in a class or as an opened page with a note. */
export type BrowserNavigationFailure =
  | { kind: 'aborted' }
  | { kind: 'problem'; problem: Omit<BrowserProblem, 'host'> }
  | { kind: 'status'; note: Extract<BrowserPageNote, { kind: 'http-status' }> }

/**
 * The class of Chromium's navigation error (`Page.navigate`'s `errorText`), with the site's answer
 * when it gave one. `net::ERR_ABORTED` is no failure (a download, or another navigation replaced
 * it). An error status with an empty body (`ERR_HTTP_RESPONSE_CODE_FAILURE`) is the site's answer:
 * the tab shows a page for it (Chromium's own) with a note of the status, whatever it is. The
 * browser refusing the address itself (an unsafe port, its own rules, a certificate it does not
 * trust) is `browser-refused`. Everything else is a site that can't be reached.
 */
export function classifyNavigationFailure(errorText: string, response?: BrowserNavigationResponse): BrowserNavigationFailure {
  const code = errorText.trim()
  if (code === 'net::ERR_ABORTED') return { kind: 'aborted' }
  if (code === 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' && response) {
    const status = response.status
    return { kind: 'status', note: { kind: 'http-status', status, ...(response.retryAfterSeconds !== undefined ? { retryAfterSeconds: response.retryAfterSeconds } : {}) } }
  }
  if (code === 'net::ERR_UNSAFE_PORT') return { kind: 'problem', problem: { kind: 'browser-refused', reason: 'unsafe-port', code } }
  if (BROWSER_RULES.test(code)) return { kind: 'problem', problem: { kind: 'browser-refused', reason: 'browser-rules', code } }
  if (CERTIFICATE_ERRORS.test(code)) return { kind: 'problem', problem: { kind: 'browser-refused', reason: 'certificate', code } }
  if (SITE_REFUSALS.test(code)) return { kind: 'problem', problem: { kind: 'blocked', code } }
  return { kind: 'problem', problem: { kind: 'unreachable', code } }
}

/** `Retry-After` in seconds (a number of seconds, or a date), when it names a wait. */
export function retryAfterSeconds(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Math.min(86_400, Number(trimmed))
  const at = Date.parse(trimmed)
  return Number.isFinite(at) ? Math.max(0, Math.min(86_400, Math.round((at - now) / 1000))) : undefined
}

/**
 * What a page that opened shows, read where its scripts can't reach (`readPageSigns`). Only what is
 * visible counts.
 */
export interface BrowserPageSigns {
  status?: number
  title?: string
  url?: string
  /**
   * A human check: `part` of the page (a widget a form uses, a visible box), or the `page` itself
   * (an interstitial with almost nothing else, or an overlay over most of the viewport that the
   * page behind can't be reached through). An invisible badge is none.
   */
  humanCheck?: 'part' | 'page'
  /** A visible password field. */
  signInForm?: boolean
  /** A consent dialog: a `banner` the page can be used beside, or a `wall` that covers and blocks it. */
  consent?: 'banner' | 'wall'
  /** The page runs scripts of its own, so a check may still appear (a challenge page builds it after it loads). */
  scripted?: boolean
}

/**
 * What a page that opened shows, as notes: a sign-in form, a cookie banner or a consent dialog over
 * the page, a human check (part of the page or over all of it), and any error status it came with
 * (400 and up). A page that opened is never a failure, whatever it shows. The page's title and
 * classes alone decide nothing.
 */
export function classifyOpenedPage(signs: BrowserPageSigns, response?: BrowserNavigationResponse): { notes: BrowserPageNote[] } {
  const status = response?.status ?? signs.status ?? 0
  const notes: BrowserPageNote[] = []
  if (signs.signInForm) notes.push({ kind: 'sign-in-form' })
  if (signs.consent === 'banner') notes.push({ kind: 'cookie-banner' })
  if (signs.consent === 'wall') notes.push({ kind: 'consent-wall' })
  if (signs.humanCheck === 'part') notes.push({ kind: 'human-check' })
  if (signs.humanCheck === 'page') notes.push({ kind: 'human-check', covers: true })
  if (status >= 400) {
    const wait = response?.retryAfterSeconds
    notes.push({ kind: 'http-status', status, ...(wait !== undefined ? { retryAfterSeconds: wait } : {}) })
  }
  return { notes }
}

export function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const host = new URL(url).hostname.replace(/^www\./, '')
    return host || undefined
  } catch {
    return undefined
  }
}

const NEEDS = { 'sign-in': 'a sign-in', consent: 'a consent choice', 'human-check': 'a human check' } as const

/** The problem in plain words for an agent: what happened, as a fact. */
export function browserProblemForAgent(problem: BrowserProblem): string {
  const site = problem.host ?? 'The site'
  const details = problem.code ? ` (${problem.code})` : ''
  switch (problem.kind) {
    case 'unreachable':
      return `Can't reach ${problem.host ?? 'the site'}${details}: the address may be wrong, or the site or the connection is down.`
    case 'blocked':
      return `${site} refused this browser${details}.`
    case 'needs-you':
      if (problem.reason === 'sign-in') return `${site} asks for a sign-in this browser can't show${details}.`
      return `${problem.reason === 'consent' ? 'A consent dialog' : 'A human check'} covers ${site === 'The site' ? 'the' : `${site}'s`} page${details}.`
    case 'browser-refused':
      if (problem.reason === 'certificate') return `${site}'s certificate is not trusted${details}, so this browser won't open it.`
      if (problem.reason === 'unsafe-port') return `This browser won't open that address: its port is one browsers refuse${details}.`
      return `This browser's own rules refuse that address${details}.`
    case 'cannot-start':
      return `The browser can't start${problem.cause ? `: ${problem.cause}` : ''}.`
  }
}

/** Who reads a page's notes: a bot (signing in is its owner's, with passwords they saved) or another agent. */
export type BrowserNoteReader = 'bot' | 'agent'

/** A page's note in plain words for an agent: what the page shows, as a fact. */
export function browserNoteForAgent(note: BrowserPageNote, reader: BrowserNoteReader = 'agent'): string {
  switch (note.kind) {
    case 'sign-in-form':
      return reader === 'bot'
        ? 'This page shows a sign-in form. Your owner can sign in here by taking over your browser; a password they saved for this site can fill its password field (browser_act fill with secret; secret_request for: {signIn} asks for one).'
        : 'This page shows a sign-in form.'
    case 'cookie-banner':
      return 'This page shows a cookie banner; the page can be used beside it.'
    case 'consent-wall':
      return 'A consent dialog covers this page.'
    case 'human-check':
      return note.covers ? 'A human check covers this page.' : 'This page shows a human check as part of it; the rest of the page can be used.'
    case 'http-status': {
      const status = note.status
      if (status === 429) return `The site asked to slow down (HTTP 429${note.retryAfterSeconds !== undefined ? `, Retry-After ${note.retryAfterSeconds} s` : ''}). The page is open.`
      if (status === 404 || status === 410) return `The page was not found (HTTP ${status}). It is open.`
      if (status === 401 || status === 407) return `The site asks for a sign-in (HTTP ${status}). The page is open.`
      if (status === 403 || status === 451) return `The site refused access (HTTP ${status}). The page is open.`
      if (status >= 500) return `The site had an error (HTTP ${status}). The page is open.`
      return `The site answered HTTP ${status}. The page is open.`
    }
  }
}

/** The problem for the person watching: one short line, and the details for its tooltip. */
export function browserProblemForPerson(problem: BrowserProblem): { line: string; detail: string } {
  const site = problem.host ?? 'The site'
  const code = problem.code ? ` (${problem.code})` : ''
  switch (problem.kind) {
    case 'unreachable':
      return { line: `Can't reach ${problem.host ?? 'the site'}`, detail: `Check the address, or try again later${code}.` }
    case 'blocked':
      return { line: `${site} refused this browser`, detail: `The site refused this browser${code}. Trying again won't help.` }
    case 'needs-you':
      return { line: `${site} needs you: ${NEEDS[(problem.reason as BrowserNeedsYouReason | undefined) ?? 'sign-in']}`, detail: `Take over to do it${code}.` }
    case 'browser-refused':
      if (problem.reason === 'certificate') return { line: `${site}'s certificate isn't trusted`, detail: `The browser won't open it${code}.` }
      return { line: 'The browser won\'t open that address', detail: problem.reason === 'unsafe-port' ? `Its port is one browsers refuse${code}.` : `Its own rules refuse it${code}.` }
    case 'cannot-start':
      return { line: 'The browser can\'t start', detail: problem.cause ?? 'Try again later.' }
  }
}

/**
 * What the person watching a bot's browser is told of a page that opened: a human check, a consent
 * dialog over the page, or a sign-in form, each of which they can do for the bot. A cookie banner
 * or an error status they see in the picture.
 */
export function browserNoteForPerson(notes: readonly BrowserPageNote[] | undefined, host: string | undefined): BrowserProblem | undefined {
  const has = (test: (note: BrowserPageNote) => boolean) => notes?.some(test) ?? false
  const reason: BrowserNeedsYouReason | undefined = has((note) => note.kind === 'human-check' && note.covers === true) ? 'human-check'
    : has((note) => note.kind === 'consent-wall') ? 'consent'
      : has((note) => note.kind === 'sign-in-form') ? 'sign-in'
        : has((note) => note.kind === 'human-check') ? 'human-check'
          : undefined
  return reason ? { kind: 'needs-you', reason, ...(host ? { host } : {}) } : undefined
}

/** The plain message of an error for a navigation that failed (the worker's error message). */
export function browserProblemMessage(problem: BrowserProblem): string {
  return browserProblemForAgent(problem)
}
