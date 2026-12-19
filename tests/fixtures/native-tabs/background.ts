import { app, BrowserWindow } from 'electron'
import { once } from 'node:events'
import { NativeBrowserHost } from '../../../src/main/browser/NativeBrowserHost'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { BrowserHostClient } from '../../../src/main/browser/BrowserHostClient'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

runWithoutGpu({ app, BrowserWindow })
if (process.platform === 'linux' && process.env.DISPLAY) app.commandLine.appendSwitch('ozone-platform', 'x11')
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

app.whenReady().then(async () => {
  const host = new NativeBrowserHost({
    window: () => null,
    profileOf: () => null,
    thread: async () => { throw new Error('No renderer connection exists') },
    createTabs: events => new NativeTabs(events)
  })
  const client = new BrowserHostClient({
    homeDir: process.env.TEST_BROWSER_HOME!,
    profileId: process.env.TEST_PROFILE!,
    endpoint: process.env.TEST_ENDPOINT!,
    ownerToken: process.env.TEST_OWNER!,
    handler: host.background
  })
  const done = once(process.stdin, 'data')
  await client.connect()
  await done
  if (BrowserWindow.getAllWindows().length) throw new Error('A desktop window was created')
  await client.disconnect()
  host.dispose()
  app.exit(0)
}).catch(error => {
  console.error(error)
  app.exit(1)
})
