import { app, BrowserWindow, nativeImage } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { systemClipboard } from '../../../src/main/clipboard/systemClipboard'
import { keepClipboard, listedTypes, readFormats, writeFormats } from '../clipboardSetup'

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
  const restore = await keepClipboard()
  try {
    // The dictation sequence (src/main/pill/textDelivery/index.ts): keep, write ours, check it is ours, put back.
    for (const [name, data] of Object.entries(cases)) {
      await writeFormats(data)
      const before = await readFormats()
      const snapshot = await clipboard.snapshot()
      await clipboard.writeText('dictated text')
      const ours = await clipboard.stillOurText('dictated text')
      if (snapshot) await clipboard.restore(snapshot)
      const after = await readFormats()
      evidence[name] = { snapshot: snapshot !== undefined, ours, before, after }
    }
    if (process.platform === 'win32') {
      // A password manager's copy: the text and its marker in one write, so clipboard readers leave it alone.
      const marker = 'ExcludeClipboardContentFromMonitorProcessing'
      await writeFormats({ text: 'a password', raw: { [marker]: Buffer.from([0, 0, 0, 0]) } })
      const marked = (await listedTypes()).some((type) => type.includes(marker))
      evidence.private = { marked, snapshot: (await clipboard.snapshot()) !== undefined }
    }
  } finally {
    await restore()
  }
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence))
}
main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1) })
