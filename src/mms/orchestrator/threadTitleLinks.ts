import { cleanTitleText, type LinkedTitleContext } from '../../shared/threadTitleText'
import type { CodeHost } from '../git/CodeHost'

const MAX_TITLE_LINKS = 2
const TITLE_LINK_TIMEOUT_MS = 3_000
const LINK_TITLE_MAX_CHARS = 160
const LINK_BODY_MAX_CHARS = 220
const POSITIVE_INTEGER = /^[1-9]\d{0,14}$/
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/

export interface GitHubTitleLink {
  readonly url: string
  readonly host: string
  readonly nameWithOwner: string
  readonly kind: 'pull' | 'issue'
  readonly number: number
  readonly label: string
}

/**
 * Extracts up to {@link maxLinks} unique GitHub pull request or issue links from user message text.
 * Strips trailing punctuation, ignores query/hash suffixes and extra path segments (such as `/files`),
 * and only accepts `github.com` links with safe repository segments and positive numbers.
 */
export function extractGitHubTitleLinks(texts: readonly string[], maxLinks = MAX_TITLE_LINKS): GitHubTitleLink[] {
  const seen = new Set<string>()
  const links: GitHubTitleLink[] = []
  for (const text of texts) {
    if (!text) continue
    for (const match of text.matchAll(/https:\/\/[^\s<>"')\]`]+/gi)) {
      const candidate = match[0].replace(/[.,;:!?]+$/, '')
      let parsed: URL
      try {
        parsed = new URL(candidate)
      } catch {
        continue
      }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) continue
      const host = parsed.hostname.toLowerCase()
      if (host !== 'github.com') continue
      const segments = parsed.pathname.split('/').filter(Boolean)
      const [owner, repo, kindSegment, numberSegment] = segments
      if (!owner || !repo || !numberSegment || !POSITIVE_INTEGER.test(numberSegment)) continue
      if (!SAFE_SEGMENT.test(owner) || !SAFE_SEGMENT.test(repo) || owner.startsWith('-') || repo.startsWith('-')) continue
      const kind = kindSegment === 'pull' ? 'pull' : kindSegment === 'issues' ? 'issue' : null
      if (!kind) continue
      const number = Number(numberSegment)
      if (!Number.isSafeInteger(number)) continue
      const key = `${host}/${owner.toLowerCase()}/${repo.toLowerCase()}/${kind}/${number}`
      if (seen.has(key)) continue
      seen.add(key)
      const nameWithOwner = `${owner}/${repo}`
      const segment = kind === 'pull' ? 'pull' : 'issues'
      links.push({
        url: `https://${host}/${nameWithOwner}/${segment}/${number}`,
        host,
        nameWithOwner,
        kind,
        number,
        label: kind === 'pull' ? `PR #${number}` : `issue #${number}`
      })
      if (links.length >= maxLinks) return links
    }
  }
  return links
}

async function withTimeoutAndSignal<T>(
  work: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T | null> {
  if (signal?.aborted) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      work.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
        timer.unref?.()
        if (signal) {
          onAbort = () => resolve(null)
          signal.addEventListener('abort', onAbort, { once: true })
        }
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Looks up up to two linked GitHub pull requests or issues in parallel, each bounded by a 3-second timeout.
 * Never throws; any failure, timeout, or missing `gh` reports the link as unavailable so the title model can
 * fall back to action plus number (e.g. "Review PR #8588").
 */
export async function resolveThreadTitleLinks(
  texts: readonly string[],
  options: {
    codeHost?: Pick<CodeHost, 'readLinkSubject'>
    cwd?: string
    signal?: AbortSignal
    timeoutMs?: number
  }
): Promise<LinkedTitleContext[]> {
  if (options.signal?.aborted) return []
  const links = extractGitHubTitleLinks(texts)
  if (!links.length) return []
  const reader = options.codeHost?.readLinkSubject?.bind(options.codeHost)
  if (!reader) return []
  const timeoutMs = options.timeoutMs ?? TITLE_LINK_TIMEOUT_MS
  const resolved = await Promise.all(
    links.map(async (link): Promise<LinkedTitleContext> => {
      const subject = await withTimeoutAndSignal(
        reader(
          { host: link.host, nameWithOwner: link.nameWithOwner, kind: link.kind, number: link.number },
          { ...(options.cwd ? { cwd: options.cwd } : {}), timeoutMs }
        ),
        timeoutMs,
        options.signal
      )
      if (!subject?.title?.trim()) return { label: link.label, unavailable: true }
      const title = subject.title.replace(/\s+/g, ' ').trim().slice(0, LINK_TITLE_MAX_CHARS)
      const excerpt = subject.body ? cleanTitleText(subject.body, LINK_BODY_MAX_CHARS).text : ''
      return {
        label: link.label,
        title,
        ...(excerpt ? { excerpt } : {})
      }
    })
  )
  return options.signal?.aborted ? [] : resolved
}
