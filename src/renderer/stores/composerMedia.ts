import { create, type StoreApi, type UseBoundStore } from 'zustand'
import type { AttachedFile, VoiceMessage } from '../components/ChatComposer'
import type { ComposerFailure } from '../components/ComputerNotice'

/** Files and voice notes attached in a composer. Blobs and object URLs cannot go in the persisted workspace store. */
export interface ComposerMedia {
  files: AttachedFile[]
  voice: VoiceMessage[]
}

export const EMPTY_COMPOSER_MEDIA: ComposerMedia = { files: [], voice: [] }

/** Attached media by thread (`'__blank__'` before a new chat has one), so no chat shows another's. */
export type ComposerMediaStore = UseBoundStore<StoreApi<Readonly<Record<string, ComposerMedia>>>>

export function createComposerMedia(): ComposerMediaStore {
  return create(() => ({}))
}

/** Sets what `key`'s composer holds; none: it holds nothing. */
export function setComposerMedia(store: ComposerMediaStore, key: string, media?: ComposerMedia): void {
  store.setState((state) => {
    const { [key]: _before, ...rest } = state
    return media && (media.files.length || media.voice.length) ? { ...rest, [key]: media } : rest
  }, true)
}

export function releaseComposerMediaUrls(media: ComposerMedia): void {
  media.files.forEach((file) => {
    if (file.previewUrl) URL.revokeObjectURL(file.previewUrl)
  })
  media.voice.forEach((voice) => URL.revokeObjectURL(voice.url))
}

/**
 * What the composers of threads shown in the side panel hold, by thread: another tab of the panel takes a pane away, and
 * it finds its files, and why its last message did not go, when it shows again.
 */
export const sidePaneMedia = createComposerMedia()
export const useSidePaneFailures = create<Readonly<Record<string, ComposerFailure | null>>>(() => ({}))
