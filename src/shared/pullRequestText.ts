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
