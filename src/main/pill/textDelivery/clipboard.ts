import { clipboard, type Data } from 'electron'

const restorableFormats = new Set(['text/plain', 'text/html', 'text/rtf', 'image/png'])
const windowsPrivacyFormats = [
  'ExcludeClipboardContentFromMonitorProcessing',
  'CanIncludeInClipboardHistory',
  'CanUploadToCloudClipboard',
]

function hasPrivacyMarker(): boolean {
  // Electron's MIME list can omit the Win32 formats that control history and cloud sync.
  return process.platform === 'win32' && windowsPrivacyFormats.some((format) => clipboard.has(format))
}

export function readClipboard(): Data | undefined {
  if (hasPrivacyMarker()) return undefined
  const formats = clipboard.availableFormats()
  const bookmarkFormat = process.platform === 'darwin' ? 'public.url'
    : process.platform === 'win32' ? 'UniformResourceLocatorW' : undefined
  const hasBookmark = bookmarkFormat !== undefined && clipboard.has(bookmarkFormat)
  if (formats.some((format) => !restorableFormats.has(format) && !(hasBookmark && format === 'text/uri-list'))) {
    return undefined
  }

  const data: Data = {}
  if (formats.includes('text/plain')) data.text = clipboard.readText()
  if (hasBookmark) {
    const { title, url } = clipboard.readBookmark()
    if (!url || (data.text !== undefined && data.text !== url)) return undefined
    data.text = url
    data.bookmark = title
  }
  if (formats.includes('text/html')) data.html = clipboard.readHTML()
  if (formats.includes('text/rtf')) data.rtf = clipboard.readRTF()
  if (formats.includes('image/png')) {
    const image = clipboard.readImage()
    if (image.isEmpty()) return undefined
    data.image = image
  }
  return hasPrivacyMarker() ? undefined : data
}

export function clipboardHasPlainText(text: string): boolean {
  const formats = clipboard.availableFormats()
  if (formats.length !== 1 || formats[0] !== 'text/plain' || hasPrivacyMarker()) return false
  const actual = clipboard.readText()
  // Windows clipboard consumers can use CRLF in place of LF.
  return process.platform === 'win32'
    ? actual.replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n')
    : actual === text
}
