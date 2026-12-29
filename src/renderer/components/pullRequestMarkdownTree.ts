import type { Element, ElementContent, Properties, Root, RootContent, Text } from 'hast'
import type { Parent as MarkdownParent, RootContent as MarkdownContent } from 'mdast'
import type { Options as SanitizeOptions } from 'rehype-sanitize'
import { attachmentAddress } from '../../shared/pullRequestText'
import { MATH_CLASS, delimiterClass } from '../markdown/math/math-markup'
import { safeWebUrl, type RemarkPage } from './pullRequestPanelLogic'

/** What a remark's text becomes before it is drawn: the HTML it may use, and what the host adds to it. No React or store imports. */

const ALIGNED = ['align', 'left', 'center', 'right'] as [string, ...string[]]

/**
 * The HTML a remark may use. The text is anyone's, so this names what stays: every other element is dropped and leaves its
 * words, those in `strip` go with theirs, and of the attributes nothing that styles, runs, submits or names a part of the page.
 */
export const REMARK_HTML: SanitizeOptions = {
  tagNames: [
    'a', 'b', 'blockquote', 'br', 'code', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
    'i', 'img', 'input', 'ins', 'kbd', 'li', 'ol', 'p', 'picture', 'pre', 's', 'samp', 'section', 'source', 'strike', 'strong',
    'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'ul', 'var', 'video'
  ],
  strip: ['script', 'style', 'iframe', 'noscript', 'noembed', 'noframes', 'object', 'select', 'svg', 'math', 'template', 'textarea', 'title', 'xmp'],
  ancestors: Object.fromEntries(['tbody', 'td', 'th', 'thead', 'tfoot', 'tr'].map((name) => [name, ['table']])),
  attributes: {
    a: ['href', 'title'],
    // `metastring` is the delimiter math was written with (`remarkMousseMath`).
    code: [['className', /^language-./], 'metastring'],
    details: ['open'],
    ...Object.fromEntries(['div', 'p', 'h1', 'h3', 'h4', 'h5', 'h6'].map((name) => [name, [ALIGNED]])),
    h2: [ALIGNED, ['className', 'sr-only']],
    img: ['src', 'alt', 'width', 'height'],
    input: [['type', 'checkbox'], ['disabled', true], 'checked'],
    li: [['className', 'task-list-item']],
    ol: ['start', ['className', 'contains-task-list']],
    section: [['className', 'footnotes']],
    source: ['src', 'srcSet', 'media'],
    td: [ALIGNED, 'colSpan', 'rowSpan'],
    th: [ALIGNED, 'colSpan', 'rowSpan'],
    ul: [['className', 'contains-task-list']],
    video: ['src', 'width', 'height']
  },
  protocols: { href: ['http', 'https'], src: ['http', 'https'] },
  required: { input: { type: 'checkbox', disabled: true } }
}

/** A line break in the source is one on the page, as the host shows comments (Markdown itself would join the lines). */
export function breakLines(parent: MarkdownParent): void {
  parent.children = parent.children.flatMap((child): MarkdownContent[] => {
    if (child.type === 'text' && child.value.includes('\n')) {
      return child.value.split('\n').flatMap((line, index): MarkdownContent[] => {
        const text: MarkdownContent[] = line ? [{ type: 'text', value: line }] : []
        return index > 0 ? [{ type: 'break' }, ...text] : text
      })
    }
    if ('children' in child) breakLines(child)
    return [child]
  })
}

const FORMATTING_TAG = /<(b|big|code|em|font|i|nobr|s|small|strike|strong|tt|u)\b[^>]*>/gi

/**
 * Drops the attributes of bold, italic and the like before the HTML is read (none is kept anyway). The reader opens every
 * such tag left open again in each block that follows, but only three that are the same: 1,500 of them that differ, before
 * 1,500 paragraphs, would make two million elements of an 18 KB comment.
 */
export const rehypePlainFormatting = () => (tree: Root): void => {
  const visit = (parent: Root | Element): void => {
    for (const child of parent.children) {
      if (child.type === 'raw') child.value = child.value.replace(FORMATTING_TAG, '<$1>')
      else if (child.type === 'element') visit(child)
    }
  }
  visit(tree)
}

/** How deep a remark's parts may stand in each other; deeper ones are only their words, as a browser can't lay out thousands. */
const MAX_DEPTH = 100

export interface RemarkTreeOptions {
  /** The page the remark is on: `#12` means that number of its repository. Without it, references stay text. */
  page: RemarkPage | null
  /** Emoji by name, for `:rocket:`; null while none are needed. */
  emoji: ReadonlyMap<string, string> | null
  /** Whether formulas are drawn. */
  math: boolean
}

/** Marks and rewrites a remark's tree after the sanitizing, so what it adds here is never the author's own. */
export function rehypeRemark({ page, emoji, math }: RemarkTreeOptions): (tree: Root) => void {
  const host = page ? new URL(page.url) : null
  let details = 0

  const partsOf = (words: Text, linked: boolean): ElementContent[] => {
    const formulas = math ? words.value.split(HTML_FORMULA) : []
    if (formulas.length > 1) return formulas.flatMap((part, index) => index % 2 ? [formula(part)] : part ? partsOf(text(part), linked) : [])
    const value = emoji ? words.value.replace(EMOJI_CODE, (code, name: string) => emoji.get(name.replace(/-/g, '_')) ?? code) : words.value
    return page && host && !linked ? linkReferences(value, page, host.origin) : [text(value)]
  }

  const visit = (parent: Root | Element, linked: boolean, depth: number): void => {
    parent.children = (parent.children as ElementContent[]).flatMap((child): ElementContent[] => {
      if (child.type === 'text') return partsOf(child, linked)
      if (child.type !== 'element') return [child]
      if (depth > MAX_DEPTH) return partsOf(text(textOf(child)), linked)
      switch (child.tagName) {
        // A fence is drawn from its own text.
        case 'pre': return [child]
        case 'code':
          if (!isMath(child)) child.children = wordsOf(child)
          return [child]
        case 'picture': return themedImage(child)
        case 'details':
          child.properties.dataPlace = details++
          break
        case 'blockquote': markNote(child); break
        case 'li': markTask(child); break
        case 'a':
          nameAddress(child, page, host)
          visit(child, true, depth + 1)
          return [child]
      }
      visit(child, linked, depth + 1)
      return [child]
    }) as RootContent[]
  }
  return (tree) => {
    details = 0
    visit(tree, false, 0)
  }
}

const element = (tagName: string, properties: Properties, children: ElementContent[]): Element => ({ type: 'element', tagName, properties, children })
const text = (value: string): Text => ({ type: 'text', value })
export const textOf = (node: ElementContent): string => (node.type === 'text' ? node.value : node.type === 'element' ? node.children.map(textOf).join('') : '')

/** A formula in HTML (`<summary>$\color{green}{+1}$</summary>`), where the Markdown reader sees none: only one that starts with a command. */
const HTML_FORMULA = /\$(\\[a-z]+[^$\n]*)\$/i
const formula = (tex: string): Element => element('code', { className: [MATH_CLASS, delimiterClass('dollar')] }, [text(tex)])

function isMath(code: Element): boolean {
  const names = code.properties.className
  return Array.isArray(names) && names.includes(MATH_CLASS)
}

/** Longest word of inline code that moves to the next line as one; a longer one (a path, a hash) may be cut to fit. */
const WHOLE_WORD_CHARS = 32

/** Inline code wraps between its words only: a browser would also cut `--ozone-platform` at its hyphens. */
function wordsOf(code: Element): ElementContent[] {
  return code.children.flatMap((child): ElementContent[] => child.type !== 'text' ? [child] : child.value.split(/(\s+)/).filter(Boolean).map((word) => (
    /\s/.test(word) || word.length > WHOLE_WORD_CHARS ? text(word) : element('span', { className: ['pr-panel-word'] }, [text(word)])
  )))
}

const EMOJI_CODE = /:([a-z0-9+_-]{1,60}):/g

/** Whether a text may hold emoji written as `:rocket:`, so their names are only read when one does. */
export function mayHoldEmojiCodes(value: string): boolean {
  return value.search(EMOJI_CODE) >= 0
}

/**
 * What the host links in plain words: `#12` and `owner/repo#12`, a commit id (also `owner/repo@id`) and `@name`. Never in the
 * middle of a word, a path or an address.
 */
const REFERENCE = new RegExp(
  '(?<![\\w/&@.#=-])(?:'
  + '(?<numbered>[\\w-][\\w.-]*/[\\w.-]+)?#(?<number>[1-9]\\d{0,8})(?![\\w])'
  + '|(?:(?<committed>[\\w-][\\w.-]*/[\\w.-]+)@)?(?<commit>[0-9a-f]{7,40})(?![\\w-]|\\.\\w)'
  + '|@(?<person>[A-Za-z\\d](?:-?[A-Za-z\\d]){0,38})(?![\\w@/-]|\\.\\w)'
  + ')', 'g'
)

function linkReferences(value: string, page: RemarkPage, origin: string): ElementContent[] {
  const parts: ElementContent[] = []
  let end = 0
  for (const match of value.matchAll(REFERENCE)) {
    const { numbered, number, committed, commit, person } = match.groups!
    // A word of the letters a to f, or a number, is no commit id.
    if (commit && !(/\d/.test(commit) && /[a-f]/.test(commit))) continue
    const href = number
      ? `${origin}/${numbered ?? page.repository}/issues/${number}`
      : commit ? `${origin}/${committed ?? page.repository}/commit/${commit}` : `${origin}/${person}`
    if (match.index > end) parts.push(text(value.slice(end, match.index)))
    const label = commit ? `${committed ? `${committed}@` : ''}${shortCommit(commit)}` : match[0]
    parts.push(element('a', { href }, [text(label)]))
    end = match.index + match[0].length
  }
  if (end < value.length || parts.length === 0) parts.push(text(value.slice(end)))
  return parts
}

/** A whole commit id is cut as the host cuts it; one written short stays as it is. */
const shortCommit = (commit: string) => (commit.length === 40 ? commit.slice(0, 7) : commit)

const COMMENT_ANCHOR = /^#(?:issuecomment-|discussion_r|r)\d+$/
const REVIEW_ANCHOR = /^#pullrequestreview-\d+$/

/** An address written out is shown by its short name when it is one of the host's pages, and marked when it is an attached file. */
function nameAddress(link: Element, page: RemarkPage | null, host: URL | null): void {
  const only = link.children.length === 1 ? link.children[0] : null
  const href = safeWebUrl(typeof link.properties.href === 'string' ? link.properties.href : null)
  if (only?.type !== 'text' || !href || safeWebUrl(only.value) !== href) return
  if (attachmentAddress(href)) {
    link.properties.dataAttached = true
    return
  }
  const url = new URL(href)
  if (!page || url.origin !== host?.origin) return
  const [owner, repository, kind, name, ...rest] = url.pathname.slice(1).split('/')
  if (rest.length > 0 || !name) return
  const elsewhere = `${owner}/${repository}`.toLowerCase() === page.repository.toLowerCase() ? '' : `${owner}/${repository}`
  if ((kind === 'issues' || kind === 'pull' || kind === 'discussions') && /^[1-9]\d*$/.test(name) && !url.search) {
    const place = !url.hash ? '' : COMMENT_ANCHOR.test(url.hash) ? ' (comment)' : REVIEW_ANCHOR.test(url.hash) ? ' (review)' : null
    if (place !== null) link.children = [text(`${elsewhere}#${name}${place}`)]
  } else if (kind === 'commit' && /^[0-9a-f]{7,40}$/i.test(name) && !url.search && !url.hash) {
    link.children = [text(`${elsewhere ? `${elsewhere}@` : ''}${shortCommit(name)}`)]
  }
}

/** A task's box knows where its item starts in the text, so ticking it can find it there. */
function markTask(item: Element): void {
  const start = item.position?.start.offset
  if (start === undefined || !(item.properties.className as string[] | undefined)?.includes('task-list-item')) return
  const isElement = (child: ElementContent): child is Element => child.type === 'element'
  const first = item.children.find(isElement)
  const box = first?.tagName === 'p' ? first.children.find(isElement) : first
  if (box?.tagName === 'input') box.properties.dataTask = start
}

const NOTE = /^\s*\[!(note|tip|important|warning|caution)\]\s*$/i

/** `> [!NOTE]` on a quote's first line makes it a note; the line itself goes. */
function markNote(quote: Element): void {
  const first = quote.children.find((child): child is Element => child.type === 'element')
  const marker = first?.tagName === 'p' && first.children[0]?.type === 'text' ? NOTE.exec(first.children[0].value) : null
  if (!marker || !first) return
  const next = first.children[1]
  if (next && !(next.type === 'element' && next.tagName === 'br')) return
  quote.properties.dataNote = marker[1].toLowerCase()
  first.children = first.children.slice(2)
  if (first.children.length === 0) quote.children = quote.children.filter((child) => child !== first)
}

/** The first address of a `srcset`. */
const firstSource = (value: unknown): string | undefined => (typeof value === 'string' ? value.trim().split(/[\s,]/)[0] || undefined : undefined)

/** A `<picture>` is its image, which knows the address it has in each of the app's looks. */
function themedImage(picture: Element): ElementContent[] {
  const parts = picture.children.filter((child): child is Element => child.type === 'element')
  const image = parts.find((child) => child.tagName === 'img')
  if (!image) return []
  for (const source of parts) {
    const look = source.tagName === 'source' ? /prefers-color-scheme:\s*(dark|light)/i.exec(String(source.properties.media ?? ''))?.[1].toLowerCase() : null
    const address = firstSource(source.properties.srcSet) ?? firstSource(source.properties.src)
    if (look && address) image.properties[look === 'dark' ? 'dataDark' : 'dataLight'] ??= address
  }
  return [image]
}
