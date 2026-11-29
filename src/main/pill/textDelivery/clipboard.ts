import { clipboard, type Data } from 'electron'

const restorableFormats = new Set(['text/plain', 'text/html', 'text/rtf', 'image/png'])

export function readClipboard() {
  const formats = clipboard.availableFormats()
  const data: Data = {}
  if (formats.includes('text/plain')) data.text = clipboard.readText()
  if (formats.includes('text/html')) data.html = clipboard.readHTML()
  if (formats.includes('text/rtf')) data.rtf = clipboard.readRTF()
  let partial = formats.some((format) => !restorableFormats.has(format))
  const bookmarkFormat = process.platform === 'darwin' ? 'public.url'
    : process.platform === 'win32' ? 'UniformResourceLocatorW' : undefined
  if (bookmarkFormat && clipboard.has(bookmarkFormat)) {
    const { title, url } = clipboard.readBookmark()
    if (url && (!data.text || data.text === url)) {
      data.text = url
      data.bookmark = title
      partial = formats.some((format) => format !== 'text/uri-list' && !restorableFormats.has(format))
    } else if (url) {
      partial = true
    }
  }
  if (formats.includes('image/png')) {
    const image = clipboard.readImage()
    if (image.isEmpty()) partial = true
    else data.image = image
  }
  return { data, partial }
}

export function clipboardHasPlainText(text: string): boolean {
  const formats = clipboard.availableFormats()
  if (formats.length !== 1 || formats[0] !== 'text/plain') return false
  const actual = clipboard.readText()
  // Windows clipboard consumers can use CRLF in place of LF.
  return process.platform === 'win32'
    ? actual.replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n')
    : actual === text
}
