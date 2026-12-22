import type { NativeBrowserEvent } from '../../shared/nativeBrowser'
import type { AttachedFile } from '../components/ChatComposer'
import { invokeCommand, isCommandRegistered } from '../commands/commandRegistry'

/** What the person picked on a page, as a composer takes it: words, and a picture as an attached file. */
export interface BrowserChatItem {
  text: string
  file?: AttachedFile
}

/** The composers on screen, by the thread whose browser they belong to. */
const composers = new Map<string, (item: BrowserChatItem) => void>()

/** The composer on screen for `threadId`'s browser; the last one registered takes what is picked. */
export function registerBrowserChat(threadId: string, add: (item: BrowserChatItem) => void): () => void {
  composers.set(threadId, add)
  return () => {
    if (composers.get(threadId) === add) composers.delete(threadId)
  }
}

/** Adds what the person picked on a page to its chat's composer, unsent. False when that chat is not on screen. */
export function addToBrowserChat(event: Extract<NativeBrowserEvent, { kind: 'chat' }>): boolean {
  const add = composers.get(event.threadId)
  if (!add) return false
  const picture = event.picture && new File([new Uint8Array(event.picture.data)], event.picture.name, { type: 'image/png' })
  add({
    text: event.text,
    ...(picture ? { file: { id: crypto.randomUUID(), file: picture, previewUrl: URL.createObjectURL(picture) } } : {})
  })
  if (isCommandRegistered('composer.focus')) invokeCommand('composer.focus')
  return true
}
