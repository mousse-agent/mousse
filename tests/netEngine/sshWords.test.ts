/**
 * What a person reads when adding a computer over SSH fails: at the edge of the service, as a window gets it, each
 * step's failure is a sentence that says what stands in the way, never a code or "Something went wrong".
 */
import { afterAll, describe, expect, it } from 'vitest'
import { normalizeAppError } from '../../src/shared/errors'
import type { NetEngineLocalMethod } from '../../src/shared/netEngine/local'
import { computer, fabricOf } from './linkStateKit'

const HOST = 'words-b.test'

describe('adding over SSH says why it failed', () => {
  const fabric = fabricOf()
  afterAll(() => fabric.close(), 60_000)

  it('at every step, in words', async () => {
    const b = await computer(fabric, 'words-b'),
      a = await computer(fabric, 'words-a')
    await fabric.sshServer(HOST, b)
    /** What the window that asked is told. */
    const told = (method: NetEngineLocalMethod, params: Record<string, unknown>) =>
      a.dispatch(method, params, true).then(
        () => 'nothing',
        (error: unknown) => normalizeAppError(error, 'handler_error').message
      )
    const resolve = () => told('netEngine.ssh.resolve', { target: HOST })

    a.fake!.refuse('ssh.resolve', 'bad_target', 'Bad owner or permissions on /etc/ssh/ssh_config')
    expect(await resolve()).toBe(
      `SSH on this computer can't use ${HOST}. Check the name and your SSH settings (Bad owner or permissions on /etc/ssh/ssh_config).`
    )
    a.fake!.refuse('ssh.resolve', 'ssh_proxy_unsupported')
    expect(await resolve()).toBe("Jump hosts aren't supported yet.")
    a.fake!.refuse('ssh.resolve', 'some_new_code')
    expect(await resolve()).toBe(`Mousse on ${HOST} didn't answer as expected (refused by the test).`)

    const { routeId } = await a.dispatch('netEngine.ssh.resolve', { target: HOST }, true)
    a.fake!.refuse('ssh.probe', 'unreachable')
    expect(await told('netEngine.ssh.probe', { routeId, host: HOST })).toBe(`Couldn't reach ${HOST} over SSH.`)
    const { sha256 } = await a.dispatch('netEngine.ssh.probe', { routeId, host: HOST }, true)
    await a.dispatch('netEngine.ssh.trust', { routeId, sha256, host: HOST }, true)
    a.fake!.refuse('ssh.run', 'auth_denied')
    expect(await told('netEngine.ssh.profiles', { routeId, host: HOST, user: 'me' })).toBe(
      'SSH sign-in was refused. Mousse uses your SSH keys or agent, never a password.'
    )
  }, 60_000)
})
