import { ChevronDown, Copy, Reply, Stop, VolumeHigh } from '../../lib/icons'
import { ReadAloudButton, useIsReadingAloud } from '../../readAloud/ReadAloudButton'
import { useReadAloudStore } from '../../readAloud/readAloudStore'
import type { SpeechAttachments } from '../../readAloud/speechText'
import { RowMenu } from '../integrations/RowMenu'
import { showToast } from '../ui/Toast'
import { MenuReactions, toggled } from './BotReactions'

const copyMessage = (text: string) => void navigator.clipboard.writeText(text).then(
  () => showToast({ key: 'message-copied', message: 'Message copied' }),
  () => showToast({ key: 'message-copied', tone: 'error', message: 'Couldn’t copy the message' })
)

/**
 * The arrow in a bot's bubble, in its top right corner (bots.css), and the menu it opens: the quick reactions, Reply,
 * Copy and Read aloud. `onReact` and `onReply` are left out where they can't be done. While the message is read aloud,
 * its Stop stands beside the arrow.
 */
export function BotMessageMenu({ speechKey, botId, words, attachments, copied, reaction, onReact, onReply }: {
  speechKey: string
  botId: string
  words: string
  attachments?: SpeechAttachments
  copied: string
  reaction?: string
  onReact?(emoji: string | null): void
  onReply?(): void
}) {
  const reading = useIsReadingAloud(speechKey)
  const failed = useReadAloudStore((state) => state.error?.key === speechKey)
  const toggle = useReadAloudStore((state) => state.toggle)
  const items = [
    ...(onReply ? [{ label: 'Reply', icon: Reply, onSelect: onReply }] : []),
    ...(copied ? [{ label: 'Copy', icon: Copy, onSelect: () => copyMessage(copied) }] : []),
    ...(words || attachments ? [{ label: reading ? 'Stop reading' : 'Read aloud', icon: reading ? Stop : VolumeHigh, onSelect: () => toggle(speechKey, words, { botId, ...(attachments ? { attachments } : {}) }) }] : [])
  ]
  if (!items.length) return null
  return <div className="bot-message-corner"><span className="bot-message-corner-tools">
    {(reading || failed) && <ReadAloudButton speechKey={speechKey} markdown={words} botId={botId} attachments={attachments} />}
    <RowMenu label="Message actions" icon={ChevronDown} iconSize={16} buttonClassName="bot-message-arrow" menuClassName="bot-message-menu" placement="beside" within=".chat-transcript" items={items}
      {...(onReact ? { head: (close) => <MenuReactions current={reaction ? [reaction] : []} onPick={(emoji) => { close(); onReact(toggled(reaction, emoji)) }} /> } : {})} />
  </span></div>
}
