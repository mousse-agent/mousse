import { app, BrowserWindow } from 'electron'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

// The app's own exit: the one `runWithoutGpu` puts in its place refuses windows left open, which is what this is about.
const exit = app.exit.bind(app)
runWithoutGpu({ app, BrowserWindow })
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless')
app.setPath('userData', process.env.TEST_BROWSER_HOME!)
// Electron shows an error on the way out in a box that holds the exit until someone closes it. Here it fails the test.
process.on('uncaughtException', (error) => {
  console.error(error)
  process.kill(process.pid, 'SIGKILL')
})

app.whenReady().then(async () => {
  // The tabs' hidden window is made before the one that shows them, as when that one was closed and opened again.
  const tabs = new NativeTabs()
  const id = tabs.open({ profileId: 'one', threadId: 'thread', session: { kind: 'thread' } })
  await tabs.contents(id).loadURL('data:text/html,A page')
  const window = new BrowserWindow({ show: false, width: 700, height: 500 })
  tabs.mount(id, { kind: 'panel', window, bounds: { x: 0, y: 0, width: 400, height: 400 } })
  if (process.argv.at(-1) === 'quit') app.quit()
  else exit(0)
}).catch((error) => {
  console.error(error)
  exit(1)
})
