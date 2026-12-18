/**
 * The owner checks' SSH test server in a real-helper run (`Fabric.sshHost`): over SSH the remote's `/bin/sh` runs
 * `<HOME>/.mousse/bin/mousse-cli`, a launcher the app writes in its Mousse home, so the server's session HOME must
 * hold that Mousse home as its `.mousse`. The kit's `startSshRoute` is replaced by a module that keeps what it was
 * given. The probe's pipe cases get a state folder whose control socket path fits a Unix socket address.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Fabric } from './checks/harness'

describe('the checks’ SSH test server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'engine-ssh-routes-'))
  const saved = { ...process.env }
  const fabric = new Fabric()
  afterAll(async () => {
    await fabric.close()
    process.env = saved
    rmSync(dir, { recursive: true, force: true })
  }, 60_000)

  // macOS refuses a socket path over 104 bytes, and the probe opens <pipe state>/control.sock by its full path.
  it.skipIf(process.platform === 'win32')(
    'hands the probe a pipe state folder short enough for its control socket',
    () => {
      const state = join(dir, 'x'.repeat(60), 'profiles', 'p'.repeat(36), 'net-engine', 'endpoint')
      mkdirSync(state, { recursive: true })
      const short = (fabric as unknown as { shortPath(folder: string): string }).shortPath(state)
      expect(Buffer.byteLength(join(short, 'control.sock'))).toBeLessThan(104)
      expect(realpathSync(short)).toBe(realpathSync(state))
    }
  )
})
