// Throwaway Electron 44 check (never merged): writes or reads a browser profile's sign-in state (cookies, local
// storage, IndexedDB) in a persistent partition, as the in-app browser keeps it.
// Usage: electron profile-main.cjs <params.json> (mode write|read, userData dir, page url, out.json)
const { app, BrowserWindow, session } = require('electron')
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')

const { mode, userData, url, out } = JSON.parse(readFileSync(process.argv[process.argv.length - 1], 'utf8'))
console.log('profile-main started', process.versions.electron, mode)
mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)
app.disableHardwareAcceleration()
setTimeout(() => { writeFileSync(out, JSON.stringify({ error: 'timed out' })); app.exit(2) }, 60000).unref()
const delay = (ms) => new Promise((done) => setTimeout(done, ms))

async function main() {
  await app.whenReady()
  const partition = 'persist:browser-rollback'
  const ses = session.fromPartition(partition)
  const window = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true, contextIsolation: true } })
  await window.loadURL(url)
  const result = { mode, electron: process.versions.electron, chrome: process.versions.chrome }
  if (mode === 'write') {
    await ses.cookies.set({ url, name: 'session', value: 'signed-in', expirationDate: Math.floor(Date.now() / 1000) + 86400, httpOnly: true, sameSite: 'lax' })
    await app.whenReady()
    result.page = await window.webContents.executeJavaScript(`(async () => {
      document.cookie = 'page_cookie=kept; max-age=86400; path=/'
      localStorage.setItem('account', 'person@example.com')
      await new Promise((done, fail) => {
        const open = indexedDB.open('signin', 1)
        open.onupgradeneeded = () => open.result.createObjectStore('tokens')
        open.onerror = () => fail(open.error)
        open.onsuccess = () => {
          const tx = open.result.transaction('tokens', 'readwrite')
          tx.objectStore('tokens').put('refresh-token-1', 'refresh')
          tx.oncomplete = () => { open.result.close(); done() }
          tx.onerror = () => fail(tx.error)
        }
      })
      return 'written'
    })()`)
    await ses.cookies.flushStore()
    ses.flushStorageData()
    await delay(1500)
  } else {
    result.page = await window.webContents.executeJavaScript(`(async () => {
      const idb = await new Promise((done) => {
        const open = indexedDB.open('signin')
        open.onerror = () => done({ error: String(open.error) })
        open.onsuccess = () => {
          const db = open.result
          if (!db.objectStoreNames.contains('tokens')) { db.close(); return done(null) }
          const get = db.transaction('tokens').objectStore('tokens').get('refresh')
          get.onsuccess = () => { db.close(); done(get.result ?? null) }
          get.onerror = () => { db.close(); done({ error: String(get.error) }) }
        }
      })
      return { documentCookie: document.cookie, localStorage: localStorage.getItem('account'), indexedDB: idb }
    })()`)
    result.cookies = (await ses.cookies.get({ url })).map((cookie) => ({ name: cookie.name, value: cookie.value }))
  }
  window.destroy()
  writeFileSync(out, JSON.stringify(result, null, 2))
  app.exit(0)
}
main().catch((error) => { writeFileSync(out, JSON.stringify({ error: String(error && error.stack || error) })); app.exit(1) })
