// The system keyring of the desktop app in a run: the real KDE secret service with an empty wallet of its own, on a
// session bus of its own. The app finds this one alone, never the person's session or keyring.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Missing, own, plainEnv, run, until } from './lib.mjs'

const NEEDS = { '/usr/bin/dbus-daemon': 'D-Bus', '/usr/bin/dbus-send': 'D-Bus', '/usr/bin/python3': 'Python 3', '/usr/bin/ksecretd': 'the kwallet6 package' }
/** Before anything starts: a run without a keyring says nothing of what the app keeps on people's computers. */
export function needKeyring() {
  for (const [file, name] of Object.entries(NEEDS)) if (!existsSync(file)) throw new Missing(`${file} was not found: the desktop app needs a system keyring (${name})`)
}

/**
 * Starts the service as a login does (pam_kwallet), which opens the wallet without asking anybody: it hands over a key
 * made of the person's password, here 56 random bytes, through a pipe, and the environment through a socket.
 */
const LOGIN = `
import os, socket, sys
path = os.path.join(sys.argv[1], 'login')
door = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
door.bind(path)
door.listen(1)
read, write = os.pipe()
if os.fork() == 0:
    os.write(write, bytes.fromhex(sys.argv[2]))
    os.close(write)
    side = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    side.connect(path)
    side.sendall(''.join(f'{k}={v}\\n' for k, v in os.environ.items()).encode())
    os._exit(0)
os.close(write)
for fd in (read, door.fileno()):
    os.set_inheritable(fd, True)
os.environ['PAM_KWALLET5_LOGIN'] = path
os.execv('/usr/bin/ksecretd', ['ksecretd', '--pam-login', str(read), str(door.fileno())])
`

/** A socket's path as a D-Bus address says it. What is left of the path needs no escaping in XML either. */
export const busAddress = (path) =>
  `unix:path=${Buffer.from(path).toString('latin1').replace(/[^\w/.-]/g, (byte) => `%${byte.charCodeAt(0).toString(16).padStart(2, '0')}`)}`

export class Keyring {
  /** `home`: a private folder of the run, with a short path, as its sockets are in it. */
  constructor({ home, log }) {
    this.home = home
    this.log = log
    this.address = busAddress(join(home, 'bus'))
    this.key = randomBytes(56).toString('hex')
  }

  /** Again after `stop` it opens the same keyring, with what was kept in it. */
  async start() {
    const { home, address, log } = this
    mkdirSync(home, { recursive: true, mode: 0o700 })
    for (const socket of ['bus', 'login']) rmSync(join(home, socket), { force: true })
    // Nothing is started by name: what is not started here does not exist for the app.
    writeFileSync(join(home, 'bus.conf'), `<busconfig><type>session</type><listen>${address}</listen><auth>EXTERNAL</auth>
      <policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`)
    this.bus = own('/usr/bin/dbus-daemon', [`--config-file=${join(home, 'bus.conf')}`, '--nofork'], { env: plainEnv(), log })
    await until('the bus of the run starts', 10_000, () => existsSync(join(home, 'bus')) || undefined)
    const env = { ...plainEnv(), HOME: home, XDG_RUNTIME_DIR: home, DBUS_SESSION_BUS_ADDRESS: address, QT_QPA_PLATFORM: 'offscreen' }
    this.service = own('/usr/bin/python3', ['-I', '-c', LOGIN, home, this.key], { env, log })
    await until('the keyring of the run opens', 20_000, async () => {
      const said = await run('/usr/bin/dbus-send', ['--session', '--print-reply', '--dest=org.freedesktop.secrets', '/org/freedesktop/secrets', 'org.freedesktop.Secret.Service.ReadAlias', 'string:default'], { env, timeout: 5000 })
      return said.includes('/org/freedesktop/secrets/collection/') || undefined
    })
  }

  async stop() {
    await this.service?.stop(3000)
    await this.bus?.stop(3000)
  }
}

/** GNOME's keyring on the run's own bus: the KDE one above is not packaged for the hosted runner. */
export class GnomeKeyring extends Keyring {
  async start() {
    const { home, address, log } = this
    mkdirSync(home, { recursive: true, mode: 0o700 })
    rmSync(join(home, 'bus'), { force: true })
    writeFileSync(join(home, 'bus.conf'), `<busconfig><type>session</type><listen>${address}</listen><auth>EXTERNAL</auth>
      <policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`)
    this.bus = own('/usr/bin/dbus-daemon', [`--config-file=${join(home, 'bus.conf')}`, '--nofork'], { env: plainEnv(), log })
    const env = { ...plainEnv(), HOME: home, XDG_RUNTIME_DIR: home, DBUS_SESSION_BUS_ADDRESS: address }
    await until('the bus of the run starts', 10_000, () => existsSync(join(home, 'bus')) || undefined)
    this.service = own('/usr/bin/gnome-keyring-daemon', ['--foreground', '--unlock', '--components=secrets'], { env, log, stdio: ['pipe', 'pipe', 'pipe'] })
    this.service.child.stdin.end('made-up-password')
    await until('the keyring of the run opens', 20_000, async () => {
      const answer = await run('/usr/bin/dbus-send', ['--session', '--print-reply', '--dest=org.freedesktop.secrets', '/org/freedesktop/secrets', 'org.freedesktop.Secret.Service.ReadAlias', 'string:default'], { env, timeout: 5000 }).catch(() => '')
      return answer.includes('/org/freedesktop/secrets/collection/') || undefined
    })
  }
}

/** For a script that runs with either: the one this computer has. */
export const keyringHere = (options) => new (existsSync('/usr/bin/gnome-keyring-daemon') ? GnomeKeyring : Keyring)(options)
