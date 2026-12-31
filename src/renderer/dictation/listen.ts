import { warmRemoteDictation } from '../speech/remoteSpeechClient'
import type { DictationRoute } from '../speech/speechRoute'
import { listenThere } from './listenThere'
import { startLiveTranscription, type LiveTranscription } from './liveTranscription'
import type { LiveWords } from './liveWords'
import { warmLocalEngine } from './localEngine'

/** Sound in, words out, with whichever model is chosen: callers never ask where it runs. */

/** Gets the model ready while the person starts speaking, so the first words do not wait for it. */
export function prepareToListen(route: DictationRoute): void {
  if (route.source === 'local') warmLocalEngine(route.modelId)
  if (route.source === 'remote') warmRemoteDictation(route.node)
}

/** Listens while the person speaks, and gives `onWords` all the words so far as they come. */
export function listenLive(
  route: DictationRoute,
  stream: MediaStream,
  onWords: (words: LiveWords | null) => void
): Promise<LiveTranscription> {
  return route.source === 'remote' ? listenThere(route.node, stream, { onWords }) : startLiveTranscription(route, stream, { onWords })
}
