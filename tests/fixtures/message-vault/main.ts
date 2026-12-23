import { app, BrowserWindow } from 'electron'
import { writeFileSync } from 'node:fs'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { fileBridgeStore } from '../../../src/mms/groups/bots/GroupBotBridge'
import { MessageVault } from '../../../src/mms/groups/messageVault'
import { createSecretCodec } from '../../../src/mms/providers/secretCodec'

// One run of Mousse's service: the real OS vault of this computer, and nothing else of Mousse.
const [userData, folder, answer, action] = process.argv.slice(-4)
app.setPath('userData', userData)
runWithoutGpu({ app, BrowserWindow })
app.dock?.hide()
setTimeout(() => app.exit(1), 30_000).unref()
void app.whenReady().then(() => {
  if (action.startsWith('reply')) {
    const store = fileBridgeStore(folder)
    const binding = { groupId: 'a'.repeat(32), botId: 'b'.repeat(32), mousseBotId: 'bot', allowed: [] }
    if (action === 'reply-convert') store.convert()
    const { pending } = store.load(binding)
    writeFileSync(answer, JSON.stringify({ protected: createSecretCodec().osProtected?.() === true, kept: pending }))
    return app.quit()
  }
  const vault = new MessageVault(folder)
  const kept = vault.readAll()
  const wrote = action === 'write' && vault.write('account', 'group.channel', 'Lunch at the harbour')
  const largest = 'x'.repeat(256 * 1024)
  let slowest = 0
  if (action === 'time')
    for (let i = 0; i < 40; i++) {
      const start = performance.now()
      vault.write('account', `group.${i}`, largest)
      slowest = Math.max(slowest, performance.now() - start)
    }
  const start = performance.now()
  const files = action === 'time' ? new MessageVault(folder).readAll().length : 0
  const readMs = performance.now() - start
  writeFileSync(answer, JSON.stringify({ protected: createSecretCodec().osProtected?.() === true, kept, wrote, slowest, files, readMs }))
  // A normal quit: Chromium saves its own key then, or ten seconds after it made one.
  app.quit()
})
