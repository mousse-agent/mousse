import '../../styles/chats.css'

/** The class of a name's colour (`--chat-hue`), the same for that name everywhere. */
export const chatColour = (name: string) => `chat-color-${[...name].reduce((value, char) => value + char.charCodeAt(0), 0) % 5}`

/** A person's or a Group's circle: the first letter, in the colour of the name. */
export function ChatAvatar({ name }: { name: string }) {
  return <span className={`chat-avatar ${chatColour(name)}`} aria-hidden="true">{[...name][0]?.toUpperCase()}</span>
}
