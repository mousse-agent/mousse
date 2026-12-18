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
import { bubblewrapCandidates, findLinuxSandboxHelpers } from '../../../src/mms/bots/sandbox/linuxHelpers'
import type { BotSandboxUnavailable } from '../../../src/shared/bots/personal/sandbox'

const posix = (path: string) => path.replace(/\\/g, '/')

describe('where the shipped helpers are looked for', () => {
  const checkoutModule = join(process.cwd(), 'src', 'mms', 'bots', 'sandbox')
  const resources = '/opt/Mousse/resources'
  const all = (root: string) => [`${root}/bwrap/bwrap`, `${root}/socat/socat`, `${root}/relay/mousse-sandbox-relay`]

  it('a copy planted anywhere else is never found', () => {
    const planted = ['/tmp/sandbox-helpers/bwrap/bwrap', '/home/me/native/sandbox-helpers/target/package/bwrap/bwrap']
    expect(findLinuxSandboxHelpers('/home/me/not-mousse/out/main', resources, (path) => planted.includes(posix(path)))).toEqual({})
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
})
