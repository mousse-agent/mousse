import { useContext, type MouseEvent } from 'react'
import { TranscriptThread } from '../chat/components/agent-elements/thread-images'
import { useBotFiles } from '../components/bots/botFilesHost'
import { routeLink } from '../utils/chatLinks'

/** Follows a click on a link in a message (`routeLink`), from the thread or the bot's chat the message is in. */
export function useLinkClick(): (href: string, event: MouseEvent) => void {
  const threadId = useContext(TranscriptThread) ?? undefined
  // A thread shown beside a bot's chat is not that chat.
  const openBeside = useBotFiles()?.openLink
  return (href, event) => {
    event.preventDefault()
    routeLink(href, { click: event, ...(threadId ? { threadId } : { openBeside }) })
  }
}
