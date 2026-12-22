import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron'
import { isWebUrl, type NativeBrowserHistoryAction, type NativeBrowserTab } from '../../shared/nativeBrowser'

export type PageEditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'pasteAndMatchStyle' | 'selectAll'

type Click = () => void

/** What the rows of a page's menu do; each answers the click of one row. */
export interface PageMenuActions {
  openTab(url: string, background: boolean): Click
  openExternal(url: string): Click
  copyText(text: string): Click
  copyImage: Click
  saveImage(url: string): Click
  edit(command: PageEditCommand): Click
  replaceWord(word: string): Click
  history(action: NativeBrowserHistoryAction): Click
  addText(text: string): Click
  addElement: Click
  pickElement: Click
  addPage: Click
  copyPage: Click
  inspect: Click
}

/** How much selected text a row's label shows, and how much goes to the chat or a search. */
const LABEL_CHARS = 24
const CHAT_CHARS = 8000
const SEARCH_CHARS = 1000
const MAX_SUGGESTIONS = 4

/**
 * The right-click menu of a page: what the person clicked first (a link, a picture, selected or typed text), else the
 * page itself, then what the chat can take from it.
 */
export function pageMenuTemplate(
  params: Pick<ContextMenuParams, 'linkURL' | 'mediaType' | 'hasImageContents' | 'srcURL' | 'selectionText' | 'isEditable' | 'editFlags' | 'misspelledWord' | 'dictionarySuggestions'>,
  tab: Pick<NativeBrowserTab, 'url' | 'canGoBack' | 'canGoForward'>,
  act: PageMenuActions
): MenuItemConstructorOptions[] {
  const groups: MenuItemConstructorOptions[][] = []
  const selection = params.selectionText.trim()
  const flags = params.editFlags

  if (params.isEditable && params.misspelledWord && params.dictionarySuggestions.length) {
    groups.push(params.dictionarySuggestions.slice(0, MAX_SUGGESTIONS).map((word) => ({ label: word, click: act.replaceWord(word) })))
  }

  const link = params.linkURL
  if (link) {
    groups.push([
      ...(isWebUrl(link) ? [
        { label: 'Open link in new tab', click: act.openTab(link, true) },
        { label: 'Open link in default browser', click: act.openExternal(link) }
      ] : []),
      { label: 'Copy link address', click: act.copyText(link) }
    ])
  }

  const image = params.mediaType === 'image' && params.hasImageContents
  if (image) {
    const source = params.srcURL
    groups.push([
      ...(isWebUrl(source) ? [{ label: 'Open image in new tab', click: act.openTab(source, true) }] : []),
      { label: 'Copy image', click: act.copyImage },
      ...(isWebUrl(source) ? [{ label: 'Copy image address', click: act.copyText(source) }] : []),
      ...(source ? [{ label: 'Save image', click: act.saveImage(source) }] : [])
    ])
  }

  if (params.isEditable) {
    groups.push([
      { label: 'Undo', enabled: flags.canUndo, click: act.edit('undo') },
      { label: 'Redo', enabled: flags.canRedo, click: act.edit('redo') }
    ], [
      { label: 'Cut', enabled: flags.canCut, click: act.edit('cut') },
      { label: 'Copy', enabled: flags.canCopy, click: act.edit('copy') },
      { label: 'Paste', enabled: flags.canPaste, click: act.edit('paste') },
      { label: 'Paste as plain text', enabled: flags.canPaste, click: act.edit('pasteAndMatchStyle') },
      { label: 'Select all', enabled: flags.canSelectAll, click: act.edit('selectAll') }
    ])
  } else if (selection) {
    const shown = selection.replace(/\s+/g, ' ')
    const query = new URLSearchParams({ q: shown.slice(0, SEARCH_CHARS) })
    groups.push([
      { label: 'Copy', click: act.edit('copy') },
      // An ampersand in a menu label marks its shortcut letter.
      { label: `Search Google for “${(shown.length > LABEL_CHARS ? `${shown.slice(0, LABEL_CHARS)}…` : shown).replaceAll('&', '&&')}”`, click: act.openTab(`https://www.google.com/search?${query}`, false) }
    ])
  }

  if (!link && !image && !params.isEditable && !selection) {
    groups.push([
      { label: 'Back', enabled: tab.canGoBack, click: act.history('back') },
      { label: 'Forward', enabled: tab.canGoForward, click: act.history('forward') },
      { label: 'Reload', enabled: Boolean(tab.url), click: act.history('reload') }
    ])
    if (isWebUrl(tab.url)) groups.push([
      { label: 'Copy page address', click: act.copyText(tab.url) },
      { label: 'Open page in default browser', click: act.openExternal(tab.url) }
    ])
  }

  if (tab.url) {
    groups.push([
      ...(selection && !params.isEditable ? [{ label: 'Add selection to chat', click: act.addText(`From ${tab.url}:\n${selection.slice(0, CHAT_CHARS).split('\n').map((line) => `> ${line}`).join('\n')}`) }] : []),
      { label: 'Add this element to chat', click: act.addElement },
      { label: 'Pick an element for chat…', click: act.pickElement },
      { label: 'Add page screenshot to chat', click: act.addPage },
      { label: 'Copy page screenshot', click: act.copyPage }
    ])
    groups.push([{ label: 'Inspect', click: act.inspect }])
  }

  return groups.flatMap((group, index) => (index ? [{ type: 'separator' as const }, ...group] : group))
}
