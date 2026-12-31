import { useEffect } from 'react'
import { useDictationStore } from '../dictation/dictationStore'
import { mountReadAloudHighlight } from '../readAloud/readAloudHighlight'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { useAppStore } from '../stores/appStore'
import { ModelWindow } from './ModelWindow'
import { SPEECH_KINDS } from './speechKinds'

/** Mounted once at the app root: the model window, wherever it is opened from, and the highlight of what is read. */
export function SpeechHost() {
  const profileId = useAppStore((state) => state.profileId)
  const listening = useDictationStore((state) => state.pickerOpen)
  const speaking = useReadAloudStore((state) => state.pickerOpen)

  useEffect(() => {
    useDictationStore.getState().syncProfile(profileId)
    useReadAloudStore.getState().syncProfile(profileId)
  }, [profileId])

  useEffect(() => mountReadAloudHighlight(), [])

  return (
    <>
      {listening && <ModelWindow kind="dictation" onClose={SPEECH_KINDS.dictation.closeWindow} />}
      {speaking && <ModelWindow kind="readAloud" onClose={SPEECH_KINDS.readAloud.closeWindow} />}
    </>
  )
}
