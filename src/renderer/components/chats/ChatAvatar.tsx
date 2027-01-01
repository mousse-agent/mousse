import { useState, type Ref } from 'react'
import '../../styles/chats.css'

/** The class of a name's colour (`--chat-hue`), the same for that name everywhere. */
export const chatColour = (name: string) => `chat-color-${[...name].reduce((value, char) => value + char.charCodeAt(0), 0) % 5}`

/** A person's or a Group's circle: their picture, or else the first letter in the colour of the name. */
export function ChatAvatar({ name, picture, ref }: { name: string; picture?: string; ref?: Ref<HTMLSpanElement> }) {
  const [since] = useState(() => performance.now())
  return (
    <span ref={ref} className={`chat-avatar ${chatColour(name)}`} aria-hidden="true">
      {[...name][0]?.toUpperCase()}
      {picture && <Picture url={picture} since={since} />}
    </span>
  )
}

/** So long a letter is there before anybody sees it. */
const UNSEEN_MS = 100
/** Drawn in the same frame when it is at hand. One that comes when the letter was seen already fades in over it. */
function Picture({ url, since }: { url: string; since: number }) {
  const [late] = useState(() => performance.now() - since > UNSEEN_MS)
  return <img className={late ? 'is-late' : undefined} src={url} alt="" decoding="sync" draggable={false} />
}
