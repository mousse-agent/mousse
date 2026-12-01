/**
 * The helpers Mousse ships for bots' command sandbox on Linux and WSL 2 (`src/mms/bots/sandbox/linuxHelpers.ts`): where
 * they are looked for (a package's own resources, then a checkout's build, nothing else), which bubblewrap a sandbox
 * tries first and falls back to, and what Claude Code's PATH gets. Files and probes are injected; the real programs run
 * in mousseRunner.test.ts.
 *
 * The inputs (test-the-claim §4): a package, a checkout, both, neither, a copy planted elsewhere; the shipped bubblewrap,
 * the system's, both, neither; AppArmor's rule on and off; a probe that starts the first, only the second, none.
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bubblewrapCandidates, chosenBubblewrap, claudeHelperFolders, findLinuxSandboxHelpers, forgetChosenBubblewrap, linuxSandboxHelpers, probeBubblewrapCandidates, withFoldersOnPath } from '../../../src/mms/bots/sandbox/linuxHelpers'
import type { BotSandboxUnavailable } from '../../../src/shared/bots/personal/sandbox'

const posix = (path: string) => path.replace(/\\/g, '/')

describe('where the shipped helpers are looked for', () => {
  const checkoutModule = join(process.cwd(), 'src', 'mms', 'bots', 'sandbox')
  const resources = '/opt/Mousse/resources'
  const all = (root: string) => [`${root}/bwrap/bwrap`, `${root}/socat/socat`, `${root}/relay/mousse-sandbox-relay`]

  it.each([
    ['a package', all(`${resources}/sandbox-helpers`), `${resources}/sandbox-helpers`],
    ["a checkout's build", all(`${posix(process.cwd())}/native/sandbox-helpers/target/package`), `${posix(process.cwd())}/native/sandbox-helpers/target/package`],
    ['both: the package first', [...all(`${resources}/sandbox-helpers`), ...all(`${posix(process.cwd())}/native/sandbox-helpers/target/package`)], `${resources}/sandbox-helpers`]
  ])('%s', (_name, files, root) => {
    const found = findLinuxSandboxHelpers(checkoutModule, resources, (path) => files.includes(posix(path)))
    expect(Object.fromEntries(Object.entries(found).map(([name, path]) => [name, posix(path)]))).toEqual({ bwrap: `${root}/bwrap/bwrap`, socat: `${root}/socat/socat`, relay: `${root}/relay/mousse-sandbox-relay` })
  })

  it('a copy planted anywhere else is never found', () => {
    const planted = ['/tmp/sandbox-helpers/bwrap/bwrap', '/home/me/native/sandbox-helpers/target/package/bwrap/bwrap']
    expect(findLinuxSandboxHelpers('/home/me/not-mousse/out/main', resources, (path) => planted.includes(posix(path)))).toEqual({})
  })

  it('none off Linux, and none with MOUSSE_SANDBOX_HELPERS=system', () => {
    expect(linuxSandboxHelpers('darwin', {})).toEqual({})
    expect(linuxSandboxHelpers('linux', { MOUSSE_SANDBOX_HELPERS: ' System ' })).toEqual({})
  })
})

describe('which bubblewrap a sandbox tries, in order', () => {
  const shipped = { bwrap: '/opt/Mousse/resources/sandbox-helpers/bwrap/bwrap' }
  const system = (present: boolean) => (path: string) => present && posix(path) === '/usr/bin/bwrap'

  it.each([
    ['both, no AppArmor rule: the shipped one first', shipped, true, false, [shipped.bwrap, '/usr/bin/bwrap']],
    // Ubuntu's AppArmor profiles name /usr/bin/bwrap: a bubblewrap at another path starts no sandbox there.
    ["both, AppArmor's rule on: the system's first", shipped, true, true, ['/usr/bin/bwrap', shipped.bwrap]],
    ['the shipped one only', shipped, false, true, [shipped.bwrap]],
    ["the system's only", {}, true, false, ['/usr/bin/bwrap']],
    ['neither', {}, false, false, []]
  ])('%s', (_name, helpers, onPath, restricted, expected) => {
    expect(bubblewrapCandidates({ PATH: '/usr/bin' }, helpers, () => restricted, system(onPath)).map(posix)).toEqual(expected)
  })

  const refused: BotSandboxUnavailable = { reason: 'userns_blocked', provider: 'Mousse', repair: 'none' }
  const failed: BotSandboxUnavailable = { reason: 'start_failed', provider: 'Mousse', repair: 'none', detail: 'bwrap: no' }

  it.each([
    ['the first starts: only it is tried, and launches use it', { a: undefined, b: undefined }, ['a'], undefined, 'a'],
    ['only the second starts: launches use the second', { a: refused, b: undefined }, ['a', 'b'], undefined, 'b'],
    ['none starts: user namespaces refused is the reason given', { a: failed, b: refused }, ['a', 'b'], refused, 'a'],
    ['none starts otherwise: the first one\'s reason', { a: failed, b: { ...failed, detail: 'other' } }, ['a', 'b'], failed, 'a']
  ] as const)('%s', async (_name, outcomes, tried, reason, used) => {
    forgetChosenBubblewrap()
    const probed: string[] = []
    const paths: Record<string, string> = { a: '/opt/Mousse/resources/sandbox-helpers/bwrap/bwrap', b: '/usr/bin/bwrap' }
    const helpers = { bwrap: paths.a! }
    const candidates = bubblewrapCandidates({ PATH: '/usr/bin' }, helpers, () => false, (path) => posix(path) === '/usr/bin/bwrap')
    const found = await probeBubblewrapCandidates(candidates, 'blocked', async (program) => {
      const name = posix(program) === paths.a ? 'a' : 'b'
      probed.push(name)
      return outcomes[name]
    })
    expect(found).toEqual(reason)
    expect(probed).toEqual(tried)
    expect(posix(chosenBubblewrap({ PATH: '/usr/bin' }, 'blocked', helpers, () => false, (path) => posix(path) === '/usr/bin/bwrap') ?? '')).toBe(paths[used])
  })
})

describe("what Claude Code's PATH gets", () => {
  const helpers = { bwrap: '/m/bwrap/bwrap', socat: '/m/socat/socat' }

  it("the shipped bubblewrap's folder while it is the one used, and socat's whenever it is shipped", () => {
    forgetChosenBubblewrap()
    expect(claudeHelperFolders({ PATH: '/opt/none' }, helpers, () => false).map(posix)).toEqual(['/m/bwrap', '/m/socat'])
    // No shipped bubblewrap: Claude Code finds the system's on its own PATH, and only socat is added.
    expect(claudeHelperFolders({ PATH: '/opt/none' }, { socat: helpers.socat }, () => false).map(posix)).toEqual(['/m/socat'])
  })

  it('folders go first on the PATH, once each; no folders leave it as it is', () => {
    const sep = process.platform === 'win32' ? ';' : ':'
    expect(withFoldersOnPath({ PATH: ['/usr/bin', '/m/socat'].join(sep), HOME: '/h' }, ['/m/bwrap', '/m/socat'])).toEqual({ PATH: ['/m/bwrap', '/m/socat', '/usr/bin'].join(sep), HOME: '/h' })
    const env = { PATH: '/usr/bin' }
    expect(withFoldersOnPath(env, [])).toBe(env)
  })
})
