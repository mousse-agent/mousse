import { app, BrowserWindow, nativeImage } from 'electron'
import { isDeepStrictEqual } from 'node:util'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { systemClipboard } from '../../../src/main/clipboard/systemClipboard'
import { keepClipboard, readFormats, writeFormats, writeRaw } from '../clipboardSetup'

const directory = process.env.MOUSSE_CLIPBOARD_ROUNDTRIP_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 40000).unref()

async function main() {
  await app.whenReady()
  app.dock?.hide()
  // A 4 by 2 picture, blue and green halves (the bitmap is BGRA).
  const picture = nativeImage.createFromBitmap(Buffer.from(Array.from({ length: 8 }, (_, index) => index % 4 < 2 ? [255, 0, 0, 255] : [0, 255, 0, 255]).flat()), { width: 4, height: 2 })
  const cases: Record<string, Parameters<typeof writeFormats>[0]> = {
    text: { text: 'the person\'s own text\nline two' },
    html: { text: 'bold', html: '<b>bold</b>' },
    rtf: { text: 'rich', rtf: '{\\rtf1\\ansi rich}' },
    png: { image: picture },
  }
  if (process.platform !== 'linux') cases.bookmark = { text: 'https://example.com/page', bookmark: 'Example page' }

  const clipboard = systemClipboard()
  const evidence: Record<string, unknown> = {}
  const restore = keepClipboard()
  try {
    // The dictation sequence (src/main/pill/textDelivery/index.ts): keep, write ours, check it is ours, put back.
    for (const [name, data] of Object.entries(cases)) {
      writeFormats(data)
      const before = readFormats()
      const snapshot = await clipboard.snapshot()
      await clipboard.writeText('dictated text')
      const ours = await clipboard.stillOurText('dictated text')
      if (snapshot) await clipboard.restore(snapshot)
      const after = readFormats()
      evidence[name] = { snapshot: snapshot !== undefined, ours, same: isDeepStrictEqual(before, after), before, after }
    }
    if (process.platform === 'win32') {
      // A password manager's copy: Windows apps mark it so clipboard readers leave it alone.
      writeFormats({ text: 'a password' })
      writeRaw('ExcludeClipboardContentFromMonitorProcessing', Buffer.from([0, 0, 0, 0]))
      evidence.private = { snapshot: (await clipboard.snapshot()) !== undefined }
    }
  } finally {
    restore()
  }
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence))
}
main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1) })
