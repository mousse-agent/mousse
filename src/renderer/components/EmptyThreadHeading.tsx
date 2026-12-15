import { isThreadStarted } from '../../shared/threadTitle'
import { useAppStore } from '../stores/appStore'
import { privateThreadHeadline } from '../utils/emptyThreadHeadline'
import { AnimatedHeadline } from './AnimatedHeadline'
import { EmptyThreadLogo } from './EmptyThreadLogo'
import { IncognitoGlasses } from './IncognitoGlasses'
import { MousseLogoOutline } from './MousseLogoOutline'
import { composerKeyOf } from '../lib/composerKey'

/** The heading of an incognito chat (issue #3164): it says what the chat is, plainly. */
export const INCOGNITO_HEADLINE = 'Mousse, incognito'

type ChatPrivacy = 'incognito' | 'private' | undefined

const privacyOf = (entry: { localOnly?: boolean; incognito?: boolean } | undefined): ChatPrivacy =>
  entry?.incognito ? 'incognito' : entry?.localOnly ? 'private' : undefined

/** Whether the chat on screen is incognito or private: its thread's own setting once started, else the new chat's draft. */
function useActiveChatPrivacy(): ChatPrivacy {
  return useAppStore((state) => {
    const thread = state.activeThreadId ? state.threads.find((entry) => entry.id === state.activeThreadId) : undefined
    if (thread && isThreadStarted(thread)) return privacyOf(thread)
    return privacyOf(state.composerWorkspaceDrafts[composerKeyOf(state)] ?? thread)
  })
}

/**
 * The logo and headline above an empty chat's composer, anchored so the composer stays centred.
 * In an incognito chat the logo wears sunglasses and the headline is "Mousse, incognito". An older private thread (private
 * without incognito) wears them too, with an off-the-record headline and a tooltip saying it stays on this computer.
 */
export function EmptyThreadHeading({ headline, incognito, animate = true, continued = false }: {
  headline: string
  incognito?: boolean
  animate?: boolean
  /** It takes the place of the same heading already on screen (the warm start's): the logo does not draw itself in again. */
  continued?: boolean
}) {
  const activePrivacy = useActiveChatPrivacy()
  const privacy = incognito === undefined ? activePrivacy : incognito ? 'incognito' : undefined
  const on = privacy !== undefined
  const label = on ? 'Mousse, incognito' : 'Mousse'
  const title = privacy === 'private' ? 'Private: stays on this computer' : undefined
  const text = privacy === 'incognito' ? INCOGNITO_HEADLINE : privacy === 'private' ? privateThreadHeadline(headline) : headline
  if (!animate) {
    return (
      <>
        <MousseLogoOutline className="chat-empty-logo" label={label}>
          {on ? <IncognitoGlasses on /> : undefined}
        </MousseLogoOutline>
        <h1 className="chat-empty-title" title={title}>{text}</h1>
      </>
    )
  }
  return (
    <>
      <EmptyThreadLogo label={label} incognito={on} drawnAtStart={continued} />
      <AnimatedHeadline className="chat-empty-title" title={title} text={text} />
    </>
  )
}
