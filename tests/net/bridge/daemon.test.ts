import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeAll, expect, it } from 'vitest'
import { connectDaemonClient } from '../../../src/cli/daemonClient'
import { newId } from '../../../src/shared/net'

import { productBuild } from '../../support/build'
import { runCli, startDaemon, until, type Daemon } from '../../support/daemon'
import { ownedTemp } from '../../support/tmp'

let entry: string

beforeAll(async () => {
  entry = (await productBuild()).entry
}, 120000)

it.skipIf(process.platform === 'win32')(
  'runs the actual Bridge CLI across two daemon processes with a target-local rename and durable result recovery after both restarts',
  async () => {
    const temp = ownedTemp('bridge-daemons-'),
      root = temp.path,
      homes = [join(root, 'a'), join(root, 'b')],
      daemons: Daemon[] = []
    const launch = async (home: string) => {
      const daemon = await startDaemon({
        entry,
        home,
        repoRoot: root,
        label: 'Bridge daemon'
      })
      daemons.push(daemon)
      return daemon
    }
    const cli = async (home: string, args: string[], input?: string): Promise<any> => {
      const result = await runCli({
        entry,
        home,
        args: ['--json', ...args],
        input,
        label: 'Actual Bridge CLI'
      })
      if (result.code !== 0) throw new Error('Bridge CLI failed: ' + result.stderr.slice(-4000))
      try {
        return args[0] === 'bridge' && args[1] === 'requests'
          ? result.stdout
              .trim()
              .split('\n')
              .filter(Boolean)
              .map((line) => JSON.parse(line))
          : JSON.parse(result.stdout)
      } catch {
        throw new Error(
          `Bridge CLI ${args.slice(0, 2).join(' ')} returned invalid JSON (${Buffer.byteLength(result.stdout)} output bytes)`
        )
      }
    }
    const mutations = () => {
      const id = JSON.parse(
        readFileSync(join(homes[0], 'installation.json'), 'utf8')
      ).defaultProfileId
      const db = new DatabaseSync(join(homes[0], 'profiles', id, 'net/net.db'), { readOnly: true })
      try {
        return db
          .prepare(
            "SELECT a.id,a.execution,e.state FROM net_rpc_aliases a JOIN net_executions e ON e.id=a.execution WHERE a.method='threads.create' ORDER BY a.id"
          )
          .all()
      } finally {
        db.close()
      }
    }
    try {
      let a = await launch(homes[0]),
        b = await launch(homes[1])
      const initialized = await cli(homes[0], ['net', 'init', '--listen'])
      await cli(homes[0], ['net', 'protect'], 'target-protection')
      const invite = await cli(homes[0], ['bridge', 'invite'])
      await cli(homes[1], ['bridge', 'join'], invite.invite + '\n')
      await cli(homes[1], ['net', 'protect'], 'caller-protection')
      const target = initialized.self.node
      await until(
        () => cli(homes[1], ['net', 'status']),
        (state) => state.peers.some((peer: any) => peer.node === target && peer.state === 'open')
      )
      // Nobody's until its owner says whose it is.
      const { unplaced } = await cli(homes[0], ['people', 'list'])
      await cli(homes[0], ['people', 'mine', unplaced[0].device])
      const id = newId('rpc'),
        created = await cli(homes[1], ['bridge', 'create', target, 'process thread', '--id', id])
      expect(created.id).toBe(id)
      const thread = created.result.thread.id
      expect(
        (await cli(homes[1], ['bridge', 'threads', target])).threads.some(
          (row: any) => row.id === thread
        )
      ).toBe(true)
      expect((await cli(homes[1], ['bridge', 'get', target, thread])).thread.name).toBe(
        'process thread'
      )
      const local = await connectDaemonClient({ homeDir: homes[0] })
      try {
        const status = await local.request<{ defaultProfileId: string }>('profiles.status')
        await local.request('profiles.bind', { profile: status.defaultProfileId })
        await local.request('threads.rename', { threadId: thread, name: 'target-local rename' })
      } finally {
        await local.close()
      }
      expect((await cli(homes[1], ['bridge', 'get', target, thread])).thread.name).toBe('target-local rename')
      // A thread is followed as a live view, which this older link does not carry: attach says so and ends.
      await expect(cli(homes[1], ['bridge', 'attach', target, thread])).rejects.toThrow('computer_outdated')
      const before = mutations()
      expect(before).toHaveLength(1)
      expect(before[0].state).toBe('completed')
      await a.kill()
      await b.kill()
      a = await launch(homes[0])
      b = await launch(homes[1])
      await cli(homes[0], ['net', 'unlock'], 'target-protection')
      await cli(homes[1], ['net', 'unlock'], 'caller-protection')
      await until(
        () => cli(homes[1], ['net', 'status']),
        (state) => state.peers.some((peer: any) => peer.node === target && peer.state === 'open')
      )
      expect(await cli(homes[1], ['bridge', 'result', id])).toEqual(created.result)
      expect(
        (await cli(homes[1], ['bridge', 'requests', target])).some(
          (row: any) => row.id === id && row.state === 'completed'
        )
      ).toBe(true)
      expect(mutations()).toEqual(before)
    } finally {
      await Promise.all(daemons.map((daemon) => daemon.kill()))
      await temp.close()
    }
  },
  120000
)
