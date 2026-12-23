import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, expect, it } from 'vitest'
import { productBuild } from '../../support/build'
import { runCli, startDaemon, type Daemon } from '../../support/daemon'
import { ownedTemp } from '../../support/tmp'

let entry: string
beforeAll(async () => {
  entry = (await productBuild()).entry
}, 120000)
it.skipIf(process.platform === 'win32')(
  'turns networking off and back on from the CLI, across a daemon restart',
  async () => {
    const temp = ownedTemp('net-rollback-daemon-'),
      root = temp.path,
      home = join(root, 'home'),
      daemons: Daemon[] = []
    const cli = async (
      args: string[],
      input?: string
    ): Promise<{ code: number | null; data: any }> => {
      const result = await runCli({
        entry,
        home,
        args: ['--json', ...args],
        input,
        env: { MOUSSE_REPO_ROOT: root },
        label: 'Owned rollback CLI'
      })
      try {
        return {
          code: result.code,
          data: JSON.parse(result.code === 0 ? result.stdout : result.stderr)
        }
      } catch {
        throw new Error('Rollback CLI did not return JSON: ' + result.stderr.slice(-1000))
      }
    }
    const ok = async (args: string[], input?: string) => {
      const result = await cli(args, input)
      expect(result.code).toBe(0)
      return result.data
    }
    const launch = async (): Promise<Daemon> => {
      const daemon = await startDaemon({
        entry,
        home,
        repoRoot: root,
        readiness: 'runtime',
        timeout: 20000,
        label: 'Owned rollback daemon'
      })
      daemons.push(daemon)
      return daemon
    }
    const profile = () =>
      join(
        home,
        'profiles',
        JSON.parse(readFileSync(join(home, 'installation.json'), 'utf8')).defaultProfileId
      )
    try {
      let daemon = await launch()
      expect(await ok(['net', 'status'])).toMatchObject({
        enabled: false
      })
      expect(existsSync(join(profile(), 'net'))).toBe(false)
      await ok(['net', 'init', '--listen', '--port', '0'])
      await ok(['net', 'protect'], 'owned-rollback-daemon-passphrase')
      expect(await ok(['net', 'disable'])).toMatchObject({
        enabled: false,
        restartRequired: true,
        routes: []
      })
      expect(await cli(['net', 'init'])).toMatchObject({ code: 1, data: { code: 'disabled' } })
      expect(await ok(['net', 'status'])).toMatchObject({ enabled: false, restartRequired: true })
      expect(await cli(['net', 'doctor'])).toMatchObject({ code: 1, data: { code: 'disabled' } })
      await daemon.stop()
      daemon = await launch()
      expect(await ok(['net', 'status'])).toMatchObject({
        enabled: false,
        routes: []
      })
      expect(await cli(['net', 'unlock'], 'owned-rollback-daemon-passphrase')).toMatchObject({
        code: 1,
        data: { code: 'disabled' }
      })
      expect(await ok(['net', 'status'])).toMatchObject({ enabled: false, routes: [] })
      await ok(['net', 'init', '--unlock'], 'owned-rollback-daemon-passphrase')
      expect(await ok(['net', 'status'])).toMatchObject({
        enabled: true
      })
    } finally {
      for (const daemon of daemons.reverse()) await daemon.stop()
      await temp.close()
    }
  },
  60000
)
