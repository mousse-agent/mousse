import { speakOnRemoteComputer } from '../speech/remoteSpeechClient'
import type { ReadAloudRoute } from '../speech/speechRoute'
import { voiceAbility } from '../speechModels/voiceAbility'
import { speakWithLocalModel } from './localEngine'
import type { SpeakOptions } from './playback'
import { speakWithProvider } from './providerEngine'
import {
  hasSpeechAttachments,
  markdownToSpeechChunks,
  markdownToSpeechText,
  speechCapabilitiesFor,
  unmentionedAttachmentReferences,
  type SpeechAttachments,
  type SpeechSurface
} from './speechText'

export interface SpokenMessage {
  markdown: string
  surface?: SpeechSurface
  attachments?: SpeechAttachments
}

/** Another computer turns the markdown into speech itself, but cannot see what is attached here. */
function markdownForComputer({ markdown, surface, attachments }: SpokenMessage, route: ReadAloudRoute): string {
  if (surface === 'document') return markdownToSpeechText(markdown, { surface, attachments, capabilities: speechCapabilitiesFor(route) })
  const attached = hasSpeechAttachments(attachments) && unmentionedAttachmentReferences(markdown, attachments, 'chat')
  if (!attached) return markdown
  return markdown.trim() ? `${markdown}\n\n${attached}` : attached
}

/** Reads a whole message aloud with whichever model is chosen: callers never ask where it runs. */
export function speak(route: ReadAloudRoute, message: SpokenMessage, options: SpeakOptions): Promise<void> {
  const { markdown, surface, attachments } = message
  if (route.source === 'remote') return speakOnRemoteComputer(route.node, markdownForComputer(message, route), options, route.ownChoice ? { named: null } : {})
  if (route.source === 'local') return speakWithLocalModel(route.modelId, markdown, options, { surface, attachments })
  const chunks = markdownToSpeechChunks(markdown, {
    surface,
    attachments,
    capabilities: speechCapabilitiesFor(route),
    maxChars: voiceAbility(route).speak?.maxChars,
    fastStart: false,
    packAcrossBlocks: true
  })
  return speakWithProvider(route.providerId, route.modelId, chunks, options)
}
