// Whether this computer can give a run a keyring of its own (keyring.mjs), in a few seconds and before anything is built:
// it starts, keeps a secret, and still has it after it was stopped and started again. The secret is made up. Linux only.
//
//   node scripts/groups-bench/keyring-check.mjs
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GnomeKeyring } from './keyring.mjs'
import { Failed, plainEnv, run } from './lib.mjs'

const folder = mkdtempSync(join(tmpdir(), 'keyring-'))
const SECRET = 'made-up-secret-of-the-check'
let said = ''
const keyring = new GnomeKeyring({ home: join(folder, 'k'), log: (text) => (said += text) })
/** The desktop's own library for it (libsecret), from its command line. */
const secret = (action, ...more) => run('/usr/bin/secret-tool', [action, ...more, 'app', 'check'], {
  env: { ...plainEnv(), HOME: join(folder, 'k'), XDG_RUNTIME_DIR: join(folder, 'k'), DBUS_SESSION_BUS_ADDRESS: keyring.address }, timeout: 15_000, ...(action === 'store' ? { input: SECRET } : {})
})

try {
  await keyring.start()
  await secret('store', '--label=check')
  await keyring.stop()
  await keyring.start()
  const read = (await secret('lookup')).trim()
  if (read !== SECRET) throw new Failed('after a restart the keyring has another secret')
  const files = join(folder, 'k', '.local', 'share', 'keyrings')
  const plain = existsSync(files) && readdirSync(files).some((name) => readFileSync(join(files, name)).includes(SECRET))
  if (plain) throw new Failed('the keyring keeps secrets in plain text')
  console.log('the keyring of the run works: it keeps a secret, encrypted, and has it again after a restart')
} catch (error) {
  console.log(`the keyring of the run does not work: ${error.message}\n${said}`)
  process.exitCode = 1
} finally {
  await keyring.stop().catch(() => undefined)
  rmSync(folder, { recursive: true, force: true })
}
