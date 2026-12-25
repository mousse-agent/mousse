import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow } from 'electron'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

runWithoutGpu({ app, BrowserWindow })
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

// The first pictures of a page are cancelled before it has drawn, as when a viewer leaves at once. The next still comes.
app.whenReady().then(async () => {
  const tabs = new NativeTabs()
  const id = tabs.open({ profileId: 'one', threadId: 'thread', session: { kind: 'thread' } })
  await tabs.contents(id).loadURL('data:text/html,<body style="background:red">')
  for (let i = 0; i < 6; i++) {
    const viewer = new AbortController()
    const picture = tabs.capture(id, viewer.signal).catch(() => undefined)
    await delay(2)
    viewer.abort()
    await picture
  }
  await tabs.capture(id)
  tabs.dispose()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
