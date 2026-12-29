/** Text rules shared by the pull request panel and the message a thread starts from. */

const FENCE_OR_COMMENT = /(`{3,}[\s\S]*?(?:`{3,}|$))|(`[^`\n]*`)|(<!--[\s\S]*?(?:-->|$))/g

/**
 * Removes HTML comments (`<!-- ... -->`), which the host hides too. Code spans and fenced code keep
 * theirs; an unclosed comment runs to the end, as it does on the host.
 */
export function stripHtmlComments(text: string): string {
  if (!text.includes('<!--')) return text
  return text.replace(FENCE_OR_COMMENT, (match, fence: string | undefined, span: string | undefined) => {
    const isCode = fence !== undefined || span !== undefined
    return isCode ? match : ''
  })
}

export const GITHUB_CAMO_ORIGIN = 'https://camo.githubusercontent.com'
/** Where the host serves a file attached to a remark, for a few minutes, to anyone who holds the signed address. */
export const GITHUB_SIGNED_ORIGIN = 'https://private-user-images.githubusercontent.com'

/** Where the host serves people's photos, to anyone. */
export const GITHUB_AVATAR_ORIGIN = 'https://avatars.githubusercontent.com'
/** Twice the largest a photo is drawn at, for sharp screens. */
const AVATAR_PIXELS = '48'

/** The small copy of a person's photo, from the address the host gave for it; null for an address anywhere else. */
export function avatarAddress(value: string | null | undefined): string | null {
  const safe = safeWebUrl(value)
  const url = safe ? new URL(safe) : null
  if (url?.origin !== GITHUB_AVATAR_ORIGIN) return null
  url.searchParams.set('s', AVATAR_PIXELS)
  return url.href
}

const ATTACHMENT_ID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'
const ATTACHMENT_PATH = new RegExp(`^/(?:user-attachments/assets|[^/]+/[^/]+/assets/\\d+)/${ATTACHMENT_ID}$`)
const SIGNED_PATH = new RegExp(`-${ATTACHMENT_ID}\\.\\w+$`)

/**
 * The lasting address of a file attached to a remark, from any address the host writes for it (the signed one too);
 * null for any other address. It is how a signed copy is found for what a remark's text names.
 */
export function attachmentAddress(value: string | null | undefined): string | null {
  const safe = safeWebUrl(value)
  if (!safe) return null
  const { origin, pathname } = new URL(safe)
  const id = origin === GITHUB_SIGNED_ORIGIN ? SIGNED_PATH.exec(pathname) : origin === 'https://github.com' ? ATTACHMENT_PATH.exec(pathname) : null
  return id ? `https://github.com/user-attachments/assets/${id[1]}` : null
}

export function htmlImageAttribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag)
  return match ? (match[1] ?? match[2] ?? '') : null
}

/** A web URL that can also go inside a Markdown link. */
export function safeWebUrl(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return url.href.replace(/\(/g, '%28').replace(/\)/g, '%29')
  } catch {
    return null
  }
}
