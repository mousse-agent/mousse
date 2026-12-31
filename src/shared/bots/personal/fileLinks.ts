import { unqualifyId } from '../../threadRef'

/** The links in a bot's words that name a file, which hand it to the owner (`linkedFiles`, src/mms/bots/chat). */

const CODE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]*`/g
/** A Markdown link's words and target; bots write a name with spaces plainly, so the target may hold them. */
const LINK = /(?<!!)\[([^\]\n]+)\]\(\s*(?:<([^>\n]+)>|((?:[^()\n]|\([^()\n]*\))+?))\s*\)/g
const SCHEME = /^(?![a-z]:[\\/])[a-z][a-z0-9+.-]*:/i

/** `text` with each link to a path (no web address, nor one in code) as `link` writes it: its words and its target. */
export function withFileLinks(text: string, link: (whole: string, words: string, target: string) => string): string {
  if (!text.includes('](')) return text
  const linked = (part: string): string => part.replace(LINK, (whole: string, words: string, bracketed?: string, bare?: string) => {
    const target = (bracketed ?? bare ?? '').trim()
    return !target || target.startsWith('#') || (SCHEME.test(target) && !/^file:/i.test(target)) ? whole : link(whole, words, target)
  })
  let at = 0
  let out = ''
  for (const code of text.matchAll(CODE)) {
    out += linked(text.slice(at, code.index)) + code[0]
    at = code.index + code[0].length
  }
  return out + linked(text.slice(at))
}

/**
 * A reply of bot `botId` as it is written: a link to a file in its files folder is its words, as in the message it becomes,
 * which carries the file under them. Only the computer that posts it can look the path up, so one that ends in no file name
 * is taken for a folder, whose link stays.
 */
export function liveFileLinks(text: string, botId: string): string {
  const folder = `/bots/files/${unqualifyId(botId)}/`
  return withFileLinks(text, (whole, words, target) => {
    const full = /^(?:file:|[\\/~]|[a-z]:[\\/])/i.test(target)
    return (full ? target.replace(/\\/g, '/').includes(folder) : /^(?!\.\.[\\/]).*\.[^.\\/]+$/.test(target)) ? words : whole
  })
}
