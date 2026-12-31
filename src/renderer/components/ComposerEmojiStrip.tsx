import { useLayoutEffect, useRef } from 'react'
import type { EmojiMatch } from '../lib/emojiSearch'
import { ComposerSuggestionList } from './ComposerSuggestionList'

/** Between the strip and the line being typed. */
const GAP = 6

/** The emoji a `:name` matches, in one row just above the `:` (`anchor`, where it is drawn now). */
export function ComposerEmojiStrip({ emoji, selected, anchor, onHover, onPick }: {
  emoji: EmojiMatch[]
  selected: number
  anchor(): DOMRect | null
  onHover(index: number): void
  onPick(index: number): void
}) {
  const root = useRef<HTMLDivElement>(null)
  // The composer's text can move under the strip with every key, so it is placed after every render.
  useLayoutEffect(() => {
    const strip = root.current
    const composer = strip?.offsetParent
    const at = anchor()
    if (!strip || !composer || !at) return
    const frame = composer.getBoundingClientRect()
    const furthest = composer.clientWidth - strip.offsetWidth
    strip.style.left = `${Math.max(0, Math.min(at.left - frame.left - composer.clientLeft, furthest))}px`
    strip.style.bottom = `${frame.top + composer.clientTop + composer.clientHeight - at.top + GAP}px`
  })
  return (
    <div ref={root} className="composer-emoji-strip">
      <ComposerSuggestionList
        ariaLabel="Emoji"
        rows={emoji.map((match) => ({ key: match.emoji, content: match.emoji, label: `:${match.name}:` }))}
        selected={selected}
        onHover={onHover}
        onPick={onPick}
      />
    </div>
  )
}
