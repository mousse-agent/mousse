import type { DictationVocabularyTerm } from '../../shared/dictationVocabulary'
import type { VoiceLearningTerms } from '../../shared/voiceLearning'
import { useAppStore } from '../stores/appStore'

let names: readonly DictationVocabularyTerm[] = []
let following = false
/** The newest read: an answer of an older one, or of the profile this window left, is not taken. */
let reading = 0

/** Never throws: without its answer voice chat only writes fewer names. */
async function read(): Promise<void> {
  const mine = ++reading
  try {
    const { active } = await window.mousse.platformRequest.request<VoiceLearningTerms>('voiceLearning.terms', {})
    if (mine === reading) names = active
  } catch {
    // Asked again at the next voice turn; until then what was known stays.
    if (mine === reading) following = false
  }
}

/**
 * The names Voice Learning found in this profile's voice chats: none while it is off. The first call starts following
 * them, so whatever hosts voice chat calls it before anybody speaks.
 */
export function learnedNames(): readonly DictationVocabularyTerm[] {
  if (!following) {
    following = true
    follow()
    void read()
  }
  return names
}

let subscribed = false
function follow(): void {
  if (subscribed) return
  subscribed = true
  window.mousse.speech?.onLearningChanged?.(() => void read())
  useAppStore.subscribe((state, before) => {
    if (state.profileId === before.profileId) return
    names = []
    void read()
  })
}
