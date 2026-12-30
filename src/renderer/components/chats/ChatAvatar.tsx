import '../../styles/chats.css'

/** A person's or a Group's circle: the first letter, in a colour that is the same for that name everywhere. */
export function ChatAvatar({ name }: { name: string }) {
  const color = [...name].reduce((value, char) => value + char.charCodeAt(0), 0) % 5
  return <span className={`chat-avatar chat-color-${color}`} aria-hidden="true">{[...name][0]?.toUpperCase()}</span>
}
