export function truncateFileName(name: string, max = 24): string {
  if (name.length <= max) return name
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : ''
  const base = name.slice(0, name.length - ext.length)
  const keep = max - ext.length - 1
  return `${base.slice(0, Math.max(keep, 8))}…${ext}`
}

/** Structured browser element extracted from a sent user message. */
export interface ParsedBrowserElement {
  url: string
  selector: string
  tagName: string
  role?: string
  ariaLabel?: string
  text?: string
  outerHTML?: string
}

import type { ChatReference } from '../../shared/chatReferences'
import { extractChatReferences } from '../../shared/chatReferences'
import { formatAttachedFilesMarker, replaceAttachedFilesMarkers, type AttachedFileEntry } from '../../shared/attachedFilesMarker'

export interface ParsedUserMessageContent {
  text: string
  /** The files of `[Attached files: …]`, with their paths when the message names them. */
  attachedFiles: AttachedFileEntry[]
  browserElements: ParsedBrowserElement[]
  references: ChatReference[]
}

/**
 * Image attachments are rendered from their structured payload so they can
 * show a preview. Older messages also contain the image name in the generic
 * attached-files marker, which would otherwise render a second pill.
 */
export function filterImageAttachmentNames<T extends string | { name: string }>(
  attachedFiles: T[],
  imageNames: string[]
): T[] {
  const imageNameCounts = new Map<string, number>()
  for (const name of imageNames) {
    imageNameCounts.set(name, (imageNameCounts.get(name) ?? 0) + 1)
  }

  return attachedFiles.filter((file) => {
    const name = typeof file === 'string' ? file : file.name
    const count = imageNameCounts.get(name) ?? 0
    if (count === 0) return true
    if (count === 1) imageNameCounts.delete(name)
    else imageNameCounts.set(name, count - 1)
    return false
  })
}

/** Best-effort mime type from a filename extension (image-aware). */
export function guessMimeTypeFromFilename(name: string): string | undefined {
  const ext = name.split('.').pop()?.toLowerCase()
  switch (ext) {
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'bmp':
      return 'image/bmp'
    case 'svg':
      return 'image/svg+xml'
    case 'pdf':
      return 'application/pdf'
    case 'mp3':
    case 'wav':
    case 'ogg':
    case 'm4a':
      return `audio/${ext}`
    default:
      return undefined
  }
}

/**
 * What the agent reads for images sent with no words of their own. The person typed nothing, so nothing shows it:
 * the images are the message.
 */
export const IMAGE_ONLY_TEXT = '[Image attachment]'

const BROWSER_ELEMENT_BLOCK_RE =
  /\[Selected browser element\]\n([\s\S]*?)\n\[\/Selected browser element\]/g

function parseBrowserElementBody(body: string): ParsedBrowserElement | null {
  const lines = body.split('\n')
  let url = ''
  let selector = ''
  let tagName = ''
  let role: string | undefined
  let ariaLabel: string | undefined
  let text: string | undefined
  let outerHTML: string | undefined

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith('URL: ')) {
      url = line.slice(5)
      i += 1
      continue
    }
    if (line.startsWith('Selector: ')) {
      selector = line.slice(10)
      i += 1
      continue
    }
    if (line.startsWith('Element: ')) {
      const rest = line.slice(9)
      const tagMatch = rest.match(/^<([^>\s]+)>/)
      if (tagMatch) tagName = tagMatch[1]
      const roleMatch = rest.match(/\brole="([^"]*)"/)
      if (roleMatch) role = roleMatch[1]
      i += 1
      continue
    }
    if (line.startsWith('Accessible label: ')) {
      ariaLabel = line.slice(18)
      i += 1
      continue
    }
    if (line.startsWith('Text: ')) {
      text = line.slice(6)
      i += 1
      continue
    }
    if (line.startsWith('HTML: ')) {
      // HTML may span remaining lines until the block ends.
      outerHTML = [line.slice(6), ...lines.slice(i + 1)].join('\n')
      break
    }
    i += 1
  }

  if (!tagName && !selector && !url) return null
  return {
    url,
    selector,
    tagName: tagName || 'element',
    role,
    ariaLabel,
    text,
    outerHTML
  }
}

export function formatBrowserElementBlock(element: {
  url: string
  selector: string
  tagName: string
  role?: string
  ariaLabel?: string
  text?: string
  outerHTML?: string
}): string {
  const lines = [
    '[Selected browser element]',
    `URL: ${element.url}`,
    `Selector: ${element.selector}`,
    `Element: <${element.tagName}>${element.role ? ` role="${element.role}"` : ''}`,
    element.ariaLabel ? `Accessible label: ${element.ariaLabel}` : '',
    element.text ? `Text: ${element.text}` : '',
    element.outerHTML ? `HTML: ${element.outerHTML}` : '',
    '[/Selected browser element]'
  ]
  return lines.filter(Boolean).join('\n')
}

/**
 * A message's composer markers as the composer holds them again: its browser elements, references and files with
 * paths as attachments, and the markers the composer cannot rebuild (file names without paths, voice messages) as
 * text.
 */
export function composerPartsFromMarkers(markers: string): { text: string; browserElements: ParsedBrowserElement[]; references: ChatReference[]; files: Array<Required<AttachedFileEntry>> } {
  const extracted = extractChatReferences(markers)
  const browserElements: ParsedBrowserElement[] = []
  const files: Array<Required<AttachedFileEntry>> = []
  const withoutFiles = replaceAttachedFilesMarkers(extracted.text, (entries) => {
    if (entries.some((entry) => !entry.path)) return formatAttachedFilesMarker(entries)
    files.push(...(entries as Array<Required<AttachedFileEntry>>))
    return ''
  })
  const text = withoutFiles.replace(BROWSER_ELEMENT_BLOCK_RE, (block, body: string) => {
    const parsed = parseBrowserElementBody(body)
    if (!parsed) return block
    browserElements.push(parsed)
    return ''
  }).replace(/\n{3,}/g, '\n\n').trim()
  return { text, browserElements, references: extracted.references, files }
}

/** @param hasImages The message has images, so the text that stands for them alone (`IMAGE_ONLY_TEXT`) is left out. */
export function parseUserMessageContent(content: string, hasImages = false): ParsedUserMessageContent {
  const attachedFiles: AttachedFileEntry[] = []
  const browserElements: ParsedBrowserElement[] = []
  const extracted = extractChatReferences(content)

  let text = replaceAttachedFilesMarkers(extracted.text, (entries) => {
    attachedFiles.push(...entries)
    return ''
  })

  text = text.replace(/\[(?:Voice message \([^)]+\)(?:, )?)+\]/g, '')

  text = text.replace(BROWSER_ELEMENT_BLOCK_RE, (block, body: string) => {
    const parsed = parseBrowserElementBody(body)
    if (!parsed) return block
    browserElements.push(parsed)
    return ''
  })

  text = text.replace(/\n{3,}/g, '\n\n').trim()
  if (hasImages && text === IMAGE_ONLY_TEXT) text = ''

  return { text, attachedFiles, browserElements, references: extracted.references }
}
