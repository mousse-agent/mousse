// Throwaway: what ends the app window after a bot was made. The app alone, no Group and no server.
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Desktop } from './desktop.mjs'
import { sleep } from './lib.mjs'
const id = () => randomBytes(16).toString('hex')
let ended = 0
for (const [name, look] of [['with glasses', { colour: 'teal', accessory: 'glasses' }], ['with a second look', { colour: 'teal', accessory: 'glasses' }]]) {
  const app = new Desktop({ home: mkdtempSync(join(tmpdir(), 'crash-')), log: (t) => process.stdout.write(String(t).split('\n').filter((l) => l && !/dbus|startup\]/.test(l)).map((l) => '   ' + l + '\n').join('')) })
  app.env.ELECTRON_ENABLE_STACK_DUMPING = '1'
  app.env.ELECTRON_ENABLE_LOGGING = '1'
  await app.makeProfile()
  await app.start(); await app.enter(); await sleep(3000)
  console.log('== ' + name + ': alive before', app.app.running())
  await app.request('bots.create', { look, name: 'Travel planner', description: 'Finds trips', clientRequestId: id() }).then(() => console.log('== made'), (e) => console.log('== not made: ' + e.message))
  for (let s = 0; s < 8 && app.app.running(); s++) await sleep(1000)
  const alive = app.app.running()
  if (!alive) ended++
  console.log('== ' + name + ': alive after', alive)
  await app.stop().catch((e) => console.log(e.message))
}
console.log(ended + ' ended'); process.exit(ended ? 1 : 0)
