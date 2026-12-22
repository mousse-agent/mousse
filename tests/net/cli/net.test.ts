import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { executeNetCommand, netCliFailure, prepareNetCommand, publicNetOutput, readInviteSecret, readPassphraseSecret, type InviteInput } from '../../../src/cli/commands/net'
import type { ParsedArgs } from '../../../src/cli/parseArgs'
import { NET_ERRORS } from '../../../src/shared/net/errors'

function args(
  command: 'net' | 'bridge',
  subcommand: string,
  positional: string[] = [],
  flags: [string, string | boolean][] = []
): ParsedArgs {
  return {
    command,
    subcommand,
    positional,
    flags: new Map(flags),
    raw: [],
    globals: {
      homeDir: '',
      mode: 'json',
      print: false,
      continueSession: false,
      version: false,
      help: false
    }
  }
}
const bearer = 'mj1_c2VjcmV0'
const nodeId = 'nod_00000000000000000000000000'
describe('network CLI validation', () => {
  it('maps block, unblock, limits, caps and kind to the daemon methods and refuses bad input', () => {
    expect(prepareNetCommand(args('bridge', 'block', [nodeId]))).toEqual({
      method: 'bridge.policy',
      params: { node: nodeId, blocked: true }
    })
    expect(prepareNetCommand(args('bridge', 'unblock', [nodeId]))).toEqual({
      method: 'bridge.policy',
      params: { node: nodeId, blocked: false }
    })
    expect(
      prepareNetCommand(
        args(
          'bridge',
          'limits',
          [nodeId],
          [
            ['max-mode', 'full'],
            ['terminal', 'on']
          ]
        )
      )
    ).toEqual({
      method: 'bridge.policy',
      params: { node: nodeId, maxPermissionMode: 'full', terminal: true }
    })
    // The editor switch is its own: on, off, and together with the others.
    expect(prepareNetCommand(args('bridge', 'limits', [nodeId], [['editor', 'on']]))).toEqual({
      method: 'bridge.policy',
      params: { node: nodeId, editor: true }
    })
    expect(prepareNetCommand(args('bridge', 'limits', [nodeId], [['editor', 'off']]))).toEqual({
      method: 'bridge.policy',
      params: { node: nodeId, editor: false }
    })
    expect(
      prepareNetCommand(
        args(
          'bridge',
          'limits',
          [nodeId],
          [
            ['terminal', 'on'],
            ['editor', 'on']
          ]
        )
      )
    ).toEqual({ method: 'bridge.policy', params: { node: nodeId, terminal: true, editor: true } })
    // What the device's agents may change here.
    for (const reach of ['none', 'launched', 'all'])
      expect(prepareNetCommand(args('bridge', 'limits', [nodeId], [['agent-reach', reach]]))).toEqual({
        method: 'bridge.policy',
        params: { node: nodeId, agentReach: reach }
      })
    // The device's bot level here.
    for (const bots of ['off', 'use', 'full'])
      expect(prepareNetCommand(args('bridge', 'limits', [nodeId], [['bots', bots]]))).toEqual({
        method: 'bridge.policy',
        params: { node: nodeId, bots }
      })
    // Work on threads from this device: off leaves it to view threads.
    for (const [flag, work] of [['off', false], ['on', true]] as const)
      expect(prepareNetCommand(args('bridge', 'limits', [nodeId], [['work', flag]]))).toEqual({
        method: 'bridge.policy',
        params: { node: nodeId, work }
      })
    expect(
      prepareNetCommand(args('bridge', 'caps', [nodeId], [['caps', 'read,chat,write,settings']]))
    ).toEqual({
      method: 'bridge.setCaps',
      params: { node: nodeId, caps: ['read', 'chat', 'write', 'settings'] }
    })
    expect(prepareNetCommand(args('bridge', 'kind', [nodeId, 'phone']))).toEqual({
      method: 'bridge.setKind',
      params: { node: nodeId, kind: 'phone' }
    })
    for (const bad of [
      args('bridge', 'block', []),
      args('bridge', 'block', ['not-a-node']),
      args('bridge', 'limits', [nodeId]),
      args('bridge', 'limits', [nodeId], [['max-mode', 'root']]),
      args('bridge', 'limits', [nodeId], [['terminal', 'maybe']]),
      args('bridge', 'limits', [nodeId], [['editor', 'maybe']]),
      args('bridge', 'limits', [nodeId], [['agent-reach', 'everything']]),
      args('bridge', 'limits', [nodeId], [['work', 'maybe']]),
      args('bridge', 'limits', [nodeId], [['bots', 'on']]),
      args('bridge', 'block', [nodeId], [['work', 'off']]),
      args('bridge', 'block', [nodeId], [['agent-reach', 'all']]),
      args('bridge', 'block', [nodeId], [['editor', 'on']]),
      args('bridge', 'caps', [nodeId]),
      args('bridge', 'caps', [nodeId], [['caps', 'read,read']]),
      args('bridge', 'caps', [nodeId], [['caps', 'read,root']]),
      args('bridge', 'kind', [nodeId, 'tablet']),
      args('bridge', 'block', [nodeId], [['max-mode', 'full']])
    ])
      expect(() => prepareNetCommand(bad)).toThrow()
  })
  it('rejects malformed, unexpected or privilege-confusing arguments without exposing them', () => {
    const cases = [
      args('net', 'init', ['extra']),
      args('net', 'status', [], [['token', bearer]]),
      args('bridge', 'join', ['not-an-invite']),
      args('bridge', 'join', [bearer, bearer]),
      args('bridge', 'join', [bearer], [['via', 'ws://10.0.0.1:41000/mousse-net']]),
      args('bridge', 'join', [bearer], [['via', 'ws://127.0.0.1:41000/mousse-net?x=1']]),
      args('bridge', 'join', [bearer], [['via', 'ws://[::1]:41000/mousse-net']]),
      args('net', 'routes', ['extra']),
      args('bridge', 'rename', ['node']),
      args('bridge', 'invite', [], [['caps', 'read,read']]),
      args('bridge', 'invite', [], [['caps', 'admin']]),
      args('bridge', 'invite', [], [['name', true]]),
      args('net', 'init', [], [['name', 'line\nbreak']])
    ]
    for (const value of cases) {
      expect(() => prepareNetCommand(value)).toThrow()
      try {
        prepareNetCommand(value)
      } catch (error) {
        expect(netCliFailure(error)).toMatchObject({ code: 'bad_request', exitCode: 2 })
        expect(netCliFailure(error).error).not.toContain(bearer)
      }
    }
    const overridden = args('net', 'init')
    overridden.globals.apiKey = bearer
    expect(() => prepareNetCommand(overridden)).toThrow(/overrides/)
  })
  it('requires explicit listener opt-in and validates concrete bind address and port', () => {
    expect(
      prepareNetCommand(
        args(
          'net',
          'init',
          [],
          [
            ['listen', true],
            ['host', '::1'],
            ['port', '0']
          ]
        )
      )
    ).toEqual({ method: 'net.init', params: { listen: true, host: '::1', port: 0 } })
    expect(prepareNetCommand(args('net', 'init'))).toEqual({ method: 'net.init', params: {} })
    for (const flags of [
      [['port', '1234']],
      [['host', '127.0.0.1']],
      [['listen', 'true']],
      [
        ['listen', true],
        ['host', 'example.com']
      ],
      [
        ['listen', true],
        ['port', '65536']
      ],
      [
        ['listen', true],
        ['port', '1.5']
      ]
    ] as [string, string | boolean][][])
      expect(() => prepareNetCommand(args('net', 'init', [], flags))).toThrow()
  })
})

describe('network CLI command transport and presentation', () => {
  it('sends secret invite to only the join method, and prints only public result', async () => {
    const emitted: unknown[] = []
    const request = vi.fn(async (method: string, params?: unknown) => {
      expect(method).toBe('bridge.join')
      expect(params).toEqual({ invite: bearer, name: 'VPS' })
      return {
        user: 'usr_public',
        node: 'nod_public',
        authority: 'nod_authority',
        token: bearer,
        diagnostic: bearer
      }
    })
    expect(
      await executeNetCommand(
        { method: 'bridge.join', params: { name: 'VPS' }, promptInvite: true },
        { request },
        { readInvite: async () => ` ${bearer}\n`, emit: (value) => emitted.push(value) }
      )
    ).toBe(0)
    expect(request).toHaveBeenCalledTimes(1)
    expect(emitted).toEqual([
      {
        user: 'usr_public',
        node: 'nod_public',
        authority: 'nod_authority',
        diagnostic: '[redacted]'
      }
    ])
  })
  it('outputs the explicit invite once and suppresses unexpected returned credentials', async () => {
    const emit = vi.fn()
    await executeNetCommand(
      { method: 'bridge.invite', params: { ttlMs: 600_000 } },
      {
        request: vi.fn(async () => ({
          invite: bearer,
          inviteId: 'inv_public',
          expiresAt: 1000,
          proofKey: 'private'
        }))
      },
      { emit }
    )
    expect(emit).toHaveBeenCalledWith(
      { invite: bearer, inviteId: 'inv_public', expiresAt: 1000 },
      `mousse-cli bridge join ${bearer}\nExpires: 1970-01-01T00:00:01.000Z`
    )
  })
  it('redacts nested diagnostics and URL credentials', () => {
    expect(
      publicNetOutput({
        sessions: [
          {
            proofKey: 'hidden',
            lastError: `failed ${bearer}`,
            route: 'https://user:password@host/path'
          }
        ],
        privateKey: 'hidden',
        password: 'hidden'
      })
    ).toEqual({
      sessions: [{ lastError: 'failed [redacted]', route: 'https://[redacted]@host/path' }]
    })
  })
  it('preserves stable error codes, using catalog messages rather than remote secret details', () => {
    expect(netCliFailure({ code: 'invite_invalid', message: bearer, details: { bearer } })).toEqual(
      {
        code: 'invite_invalid',
        error: NET_ERRORS.invite_invalid.message,
        exitCode: 1
      }
    )
    expect(netCliFailure(new Error(bearer))).toEqual({
      code: 'internal',
      error: NET_ERRORS.internal.message,
      exitCode: 1
    })
    expect(netCliFailure({ code: 'cancelled' })).toMatchObject({ exitCode: 130 })
    expect(netCliFailure({ code: 'unknown', message: bearer })).toMatchObject({ code: 'internal' })
    for (const code of [
      'invalid_params',
      'unknown_field',
      'profile_mismatch',
      'invalid_profile_binding',
      'profile_binding_required'
    ])
      expect(netCliFailure({ code, message: bearer })).toEqual({
        code: 'bad_request',
        error: NET_ERRORS.bad_request.message,
        exitCode: 2
      })
    expect(netCliFailure({ code: 'params_too_large', message: bearer })).toMatchObject({
      code: 'too_large'
    })
    expect(netCliFailure({ code: 'profile_not_found', message: bearer })).toEqual({
      code: 'bad_request',
      error: 'The selected profile does not exist. Choose an existing profile with --profile.',
      exitCode: 2
    })
    expect(netCliFailure({ code: 'profile_archived', message: bearer })).toEqual({
      code: 'bad_request',
      error:
        'The selected profile is archived. Restore it or choose an active profile with --profile.',
      exitCode: 2
    })
  })
})

describe('connect link commands', () => {
  const link = 'ml1_eyJ2IjoxfQ'
  it('makes, pastes and allows with exact parameters, reading a link that is not an argument at a hidden prompt', () => {
    expect(prepareNetCommand(args('bridge', 'link'))).toEqual({ method: 'net.link.make', params: {} })
    expect(prepareNetCommand(args('bridge', 'link', [], [['name', 'Studio Mac'], ['protect', true]]))).toEqual({
      method: 'net.link.make',
      params: { name: 'Studio Mac' },
      promptPassphrase: true
    })
    expect(prepareNetCommand(args('bridge', 'paste', [link], [['start-over', true]]))).toEqual({
      method: 'net.link.paste',
      params: { link, startOver: true }
    })
    expect(prepareNetCommand(args('bridge', 'paste', [], [['name', 'Laptop']]))).toEqual({
      method: 'net.link.paste',
      params: { name: 'Laptop' },
      promptLink: true
    })
    expect(prepareNetCommand(args('bridge', 'allow', [nodeId]))).toEqual({ method: 'bridge.allow', params: { node: nodeId } })
    for (const bad of [
      args('bridge', 'paste', [bearer]),
      args('bridge', 'paste', [link, link]),
      args('bridge', 'paste', [link], [['start-over', 'yes']]),
      args('bridge', 'link', [link]),
      args('bridge', 'link', [], [['passphrase', 'visible password']]),
      args('bridge', 'allow', []),
      args('bridge', 'allow', ['not-a-node'])
    ])
      expect(() => prepareNetCommand(bad)).toThrow()
  })
  it('prints the link once with what pasting it does, and keeps it out of every other output', async () => {
    const emit = vi.fn()
    await executeNetCommand(
      { method: 'net.link.make', params: {} },
      { request: vi.fn(async () => ({ link, add: true, created: true, expiresAt: 1000, reachable: true, proofKey: 'private' })) },
      { emit }
    )
    expect(emit).toHaveBeenCalledWith(
      { link, add: true, created: true, expiresAt: 1000, reachable: true },
      'This computer will keep the others connected. Pick the one that is usually on.\nPaste on the computer to add:\n' +
        `mousse-cli bridge paste ${link}\nExpires: 1970-01-01T00:00:01.000Z`
    )
    emit.mockClear()
    await executeNetCommand(
      { method: 'net.link.make', params: {} },
      { request: vi.fn(async () => ({ link, add: false, created: false, expiresAt: 1000, reachable: false, keeper: 'Studio Mac' })) },
      { emit }
    )
    expect(emit.mock.calls[0][1]).toContain('make the link on Studio Mac')
    // No route: the side that made the link says so too.
    expect(emit.mock.calls[0][1]).toContain('Only this computer can reach this link.')
    const request = vi.fn(async () => ({ row: 'join', node: nodeId, connection: 'held', echo: link }))
    const emitted: unknown[] = []
    await executeNetCommand(
      { method: 'net.link.paste', params: {}, promptLink: true },
      { request },
      { readLink: async () => ` ${link}\n`, emit: (value) => emitted.push(value) }
    )
    expect(request).toHaveBeenCalledWith('net.link.paste', { link })
    expect(emitted).toEqual([{ row: 'join', node: nodeId, connection: 'held', echo: '[redacted]' }])
  })
})

describe('no-echo invite input', () => {
  it('hides typed input, handles backspace and restores terminal state', async () => {
    const input = new PassThrough() as PassThrough & InviteInput
    input.isTTY = true
    input.isRaw = false
    input.setRawMode = vi.fn()
    const output = { write: vi.fn(() => true) }
    const pending = readInviteSecret(input, output)
    input.write(`${bearer}x\x7f\r`)
    expect(await pending).toBe(bearer)
    expect(input.setRawMode).toHaveBeenNthCalledWith(1, true)
    expect(input.setRawMode).toHaveBeenNthCalledWith(2, false)
    expect(output.write.mock.calls.flat().join('')).toBe('Invite (input hidden): \n')
    expect(input.listenerCount('data')).toBe(0)
  })
  it('refuses a terminal where echo cannot be disabled', async () => {
    const input = new PassThrough() as PassThrough & InviteInput
    input.isTTY = true
    await expect(readInviteSecret(input)).rejects.toThrow(/cannot disable echo/)
  })
})

describe('headless keystore protect and unlock', () => {
  it('accepts only hidden or piped passphrases, rejecting secret arguments and flags', () => {
    for (const command of ['protect', 'unlock']) {
      expect(prepareNetCommand(args('net', command))).toEqual({
        method: `net.${command}`,
        params: {},
        promptPassphrase: true
      })
      expect(() => prepareNetCommand(args('net', command, ['secret']))).toThrow(/0 positional/)
      expect(() => prepareNetCommand(args('net', command, [], [['passphrase', 'secret']]))).toThrow(
        /Unsupported flag/
      )
      expect(() => prepareNetCommand(args('net', command, [], [['password', 'secret']]))).toThrow(
        /Unsupported flag/
      )
    }
  })
  it('sends the exact passphrase to only its protection method and suppresses returned secrets', async () => {
    for (const method of ['net.protect', 'net.unlock'] as const) {
      const secret = '  å secret \t\n'
      const request = vi.fn(async (actual: string, params?: unknown) => {
        expect(actual).toBe(method)
        expect(params).toEqual({ passphrase: secret })
        return { protected: true, passphrase: secret }
      })
      const emit = vi.fn()
      await executeNetCommand(
        { method, params: {}, promptPassphrase: true },
        { request },
        { readPassphrase: async () => secret, emit }
      )
      expect(emit).toHaveBeenCalledWith(
        { protected: true },
        JSON.stringify({ protected: true }, null, 2)
      )
    }
  })
  it('preserves every byte of a valid UTF-8 piped passphrase including BOM and whitespace', async () => {
    const input = new PassThrough()
    const output = { write: vi.fn(() => true) }
    const pending = readPassphraseSecret(input, output)
    input.end('\ufeff  å\t\n')
    expect(await pending).toBe('\ufeff  å\t\n')
    expect(output.write).not.toHaveBeenCalled()
  })
  it('enforces the passphrase bound in UTF-8 bytes and rejects malformed encoding', async () => {
    const maximum = new PassThrough()
    const accepted = readPassphraseSecret(maximum, { write: () => true })
    maximum.end('å'.repeat(2048))
    expect(await accepted).toBe('å'.repeat(2048))
    const large = new PassThrough()
    const rejected = readPassphraseSecret(large, { write: () => true })
    large.end('å'.repeat(2049))
    await expect(rejected).rejects.toThrow(/size limit/)
    const malformed = new PassThrough()
    const invalid = readPassphraseSecret(malformed, { write: () => true })
    malformed.end(Buffer.from([0xc3, 0x28]))
    await expect(invalid).rejects.toThrow(/valid UTF-8/)
  })
})

describe('transport and protected-join CLI controls', () => {
  it('prepares public transport discovery and keeps protected-join passphrase out of argv', () => {
    expect(prepareNetCommand(args('net', 'transports'))).toEqual({
      method: 'net.transport.list',
      params: {}
    })
    expect(prepareNetCommand(args('bridge', 'join', [bearer], [['protect', true]]))).toEqual({
      method: 'bridge.join',
      params: { invite: bearer },
      promptPassphrase: true
    })
    expect(() =>
      prepareNetCommand(args('bridge', 'join', [bearer], [['protect', 'visible password']]))
    ).toThrow(/switch/)
    expect(() =>
      prepareNetCommand(args('bridge', 'join', [bearer], [['passphrase', 'visible password']]))
    ).toThrow(/Unsupported flag/)
  })
  it('sends exact protected-join input only to the local daemon and suppresses returned transport admission credentials', async () => {
    const request = vi.fn(async () => ({
        node: nodeId,
        ticket: 'transport bearer',
        authorization: { ticket: 'nested bearer' }
      })),
      emit = vi.fn()
    await executeNetCommand(
      prepareNetCommand(args('bridge', 'join', [bearer], [['protect', true]])),
      { request },
      { emit, readPassphrase: async () => '  exact passphrase\n' }
    )
    expect(request).toHaveBeenCalledWith('bridge.join', {
      invite: bearer,
      passphrase: '  exact passphrase\n'
    })
    expect(emit).toHaveBeenCalledWith({ node: nodeId }, JSON.stringify({ node: nodeId }, null, 2))
  })
})

it('validates authority selectors and recovery command arity without accepting credentials in argv', () => {
  expect(prepareNetCommand(args('net', 'authority', ['status']))).toEqual({
    method: 'net.authority.status',
    params: {}
  })
  expect(prepareNetCommand(args('net', 'authority', ['transfer', nodeId]))).toEqual({
    method: 'net.authority.transfer',
    params: { node: nodeId }
  })
  for (const value of [
    args('net', 'authority', ['transfer', 'Laptop']),
    args('net', 'authority', ['status', 'extra']),
    args('net', 'recovery', ['export', 'visible password']),
    args('net', 'authority', ['unknown'])
  ])
    expect(() => prepareNetCommand(value)).toThrow()
})

it('admits explicit rollback and hidden passphrase re-enrollment without secret argv', () => {
  expect(prepareNetCommand(args('net', 'disable'))).toEqual({ method: 'net.disable', params: {} })
  expect(prepareNetCommand(args('net', 'init', [], [['unlock', true]]))).toEqual({
    method: 'net.init',
    params: {},
    promptPassphrase: true
  })
  expect(() => prepareNetCommand(args('net', 'init', [], [['unlock', 'secret']]))).toThrow(/switch/)
  expect(() => prepareNetCommand(args('net', 'init', [], [['passphrase', 'secret']]))).toThrow(
    /Unsupported flag/
  )
  expect(netCliFailure({ code: 'disabled', message: bearer })).toEqual({
    code: 'disabled',
    exitCode: 1,
    error: NET_ERRORS.disabled.message
  })
})
