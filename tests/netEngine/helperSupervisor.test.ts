/**
 * The helper's life (design §1): started, said hello to, started again after it exits (0.5 s doubling, from the
 * first again after a minute up, "keeps stopping" after three quick exits), waited for while another helper still
 * holds the endpoint, shut down with a kill after the grace, and turned off when it speaks another major version.
 * The launches are fake; `helperProcess.test.ts` runs the real one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppChannel } from '../../src/mms/netEngine/helper/appChannel'
import { EngineHelper } from '../../src/mms/netEngine/helper/connections'
import { glibcNeeded, HELPER_EXIT, HelperExited, HelperNeedsGlibc, type LaunchedHelper } from '../../src/mms/netEngine/helper/process'
import { HELPER_TEXT, HelperNotInBuild, HelperSupervisor } from '../../src/mms/netEngine/helper/supervisor'
import { FakeNetwork, type FakeHelper } from './fakeHelper'

interface Run {
  fake: FakeHelper
  launched: LaunchedHelper
  /** The exit it reports (status 1 unless given); a kill ends it too. */
  exit(stderr?: string, code?: number): void
}

function harness(
  options: {
    proto?: number
    /** The build the helper says it is in hello, and the one the app was packaged with. */
    build?: string
    expectedBuild?: string
    ignoreShutdown?: boolean
    failLaunch?: () => Error | undefined
    /** What a helper says on its way out as soon as it starts, before any hello, and its exit status. */
    exitAtStart?: () => string | undefined
    exitCodeAtStart?: () => number | undefined
    /** What the app does about a lost key (`identity_lost`); `null`: the app cannot replace one. */
    identityLost?: (() => 'again' | 'backoff' | 'stop') | null
    /** The profile the helper's endpoint belongs to (the app says `mine`). */
    endpointProfile?: () => string
  } = {}
) {
  const network = new FakeNetwork()
  const runs: Run[] = []
  /** Every launch, a failed one too. */
  const launches = { count: 0 }
  const mismatch = vi.fn()
  const wrongProfile = vi.fn()
  const stopped = vi.fn()
  const identityLost = vi.fn(options.identityLost ?? (() => 'backoff' as const))
  const replaces = options.identityLost !== null
  const supervisor = new HelperSupervisor({
    launch: async () => {
      launches.count += 1
      const failure = options.failLaunch?.()
      if (failure) throw failure
      const fake = network.helper('endpoint-a', options.endpointProfile?.())
      let exit!: (value: { code: number; signal: null; stderr: string }) => void
      const exited = new Promise<{ code: number; signal: null; stderr: string }>((resolve) => (exit = resolve))
      let said = ''
      let status = 1
      fake.pipe.onClose(() => exit({ code: status, signal: null, stderr: said }))
      if (options.ignoreShutdown) fake.ignoreShutdown = true
      const launched: LaunchedHelper = {
        pipe: options.ignoreShutdown ? { ...fake.pipe, close: () => undefined } : fake.pipe,
        exited,
        kill: () => fake.kill()
      }
      const run: Run = {
        fake,
        launched,
        exit: (stderr = '', code = 1) => {
          said = stderr
          status = code
          fake.kill()
        }
      }
      runs.push(run)
      const last = options.exitAtStart?.()
      if (last) run.exit(last, options.exitCodeAtStart?.())
      return launched
    },
    use: async (pipe) => {
      const helper = new EngineHelper(new AppChannel(pipe), {
        peers: { byIdentity: () => undefined },
        attach: async () => undefined,
        name: () => 'Desk',
        profile: () => 'mine'
      })
      await helper.hello()
      if (options.proto !== undefined) helper.info.proto = [options.proto, 0]
      if (options.build !== undefined) helper.info.build = options.build
      return helper
    },
    expectedBuild: () => options.expectedBuild,
    mismatch,
    wrongProfile,
    ...(replaces ? { identityLost } : {}),
    stopped
  })
  return { supervisor, runs, launches, mismatch, wrongProfile, identityLost, stopped }
}

/** Lets the in-memory pipes and promises settle without moving the clock. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0)
}

describe('the helper supervisor', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }))
  afterEach(() => vi.useRealTimers())

  it('starts the helper again after it exits, waiting 0.5 s and then twice as long each time', async () => {
    const { supervisor, runs } = harness()
    supervisor.start()
    await settle()
    expect(supervisor.status()).toMatchObject({ state: 'running', generation: 1 })
    const waits: number[] = []
    for (let i = 0; i < 4; i++) {
      runs.at(-1)!.exit()
      await settle()
      const status = supervisor.status()
      expect(status.state).toBe('restarting')
      waits.push((status as { inMs: number }).inMs)
      await vi.advanceTimersByTimeAsync((status as { inMs: number }).inMs)
      await settle()
      expect(supervisor.status().state).toBe('running')
    }
    expect(waits).toEqual([500, 1000, 2000, 4000])
    expect(runs).toHaveLength(5)
    // The fourth exit in a row, each quick, says the helper keeps stopping (three is the limit).
    runs.at(-1)!.exit()
    await settle()
    expect(supervisor.status()).toMatchObject({ state: 'restarting', text: HELPER_TEXT.keepsStopping })
    await supervisor.stop()
  })

  it('starts the waits from the first again after a minute up', async () => {
    const { supervisor, runs } = harness()
    supervisor.start()
    await settle()
    runs.at(-1)!.exit()
    await settle()
    await vi.advanceTimersByTimeAsync(500)
    await settle()
    await vi.advanceTimersByTimeAsync(60_000)
    runs.at(-1)!.exit()
    await settle()
    expect(supervisor.status()).toMatchObject({ state: 'restarting', inMs: 500 })
    expect(supervisor.status()).not.toHaveProperty('text')
    await supervisor.stop()
  })

  it('caps the wait at 5 minutes and keeps trying every 5 minutes', async () => {
    let failing = true
    const { supervisor } = harness({ failLaunch: () => (failing ? new Error('keystore locked') : undefined) })
    supervisor.start()
    const waits: number[] = []
    for (let i = 0; i < 13; i++) {
      await settle()
      const status = supervisor.status() as { inMs: number }
      waits.push(status.inMs)
      await vi.advanceTimersByTimeAsync(status.inMs)
    }
    expect(waits).toEqual([...Array.from({ length: 10 }, (_, i) => 500 * 2 ** i), 300_000, 300_000, 300_000])
    failing = false
    await vi.advanceTimersByTimeAsync(300_000)
    await settle()
    expect(supervisor.status().state).toBe('running')
    await supervisor.stop()
  })

  it('waits for another helper to let go of the endpoint, then says one is still running', async () => {
    const held = 'error: local state: another process is already running this endpoint'
    let holding = true
    const { supervisor } = harness({ exitAtStart: () => (holding ? held : undefined) })
    supervisor.start()
    const waits: string[] = []
    for (let i = 0; i < 12; i++) {
      await settle()
      const status = supervisor.status() as { inMs: number; text?: string }
      waits.push(status.text ?? `${status.inMs}`)
      await vi.advanceTimersByTimeAsync(status.inMs)
      await settle()
    }
    // Every half second for 5 s, then the status says so and the waits grow as after any exit.
    expect(waits.slice(0, 10)).toEqual(Array(10).fill('500'))
    expect(waits[10]).toBe(HELPER_TEXT.anotherRunning)
    holding = false
    await vi.advanceTimersByTimeAsync(300_000)
    await settle()
    expect(supervisor.status().state).toBe('running')
    await supervisor.stop()
  })

  it('shuts the helper down, and kills it when it does not exit within the grace', async () => {
    const { supervisor, runs } = harness({ ignoreShutdown: true })
    supervisor.start()
    await settle()
    const stopped = supervisor.stop()
    await vi.advanceTimersByTimeAsync(2_900)
    expect(runs[0]!.fake.alive).toBe(true)
    await vi.advanceTimersByTimeAsync(200)
    await stopped
    expect(runs[0]!.fake.alive).toBe(false)
    expect(supervisor.status()).toEqual({ state: 'off' })
    // Nothing starts it again.
    await vi.advanceTimersByTimeAsync(600_000)
    expect(runs).toHaveLength(1)
  })

  it('turns networking off when the helper speaks another major version', async () => {
    const { supervisor, mismatch, runs } = harness({ proto: 2 })
    supervisor.start()
    await settle()
    expect(supervisor.status()).toEqual({ state: 'mismatch', text: HELPER_TEXT.mismatch })
    expect(mismatch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(runs).toHaveLength(1)
  })

  // The packaged helper against the engine commit the app was packaged with (`stale-helper` in phase1b.desktop-builds).
  it.each([
    ['the pinned commit', '8ceac9c57b6b0c9c8df03d756332b064088f12a0+release', 'running'],
    ['the pinned commit, abbreviated', '8ceac9c+release', 'running'],
    ['another commit', '0000000+release', 'mismatch'],
    ['the pinned commit with changes', '8ceac9c57b6b0c9c8df03d756332b064088f12a0-dirty+release', 'mismatch'],
    ['a debug build', '8ceac9c57b6b0c9c8df03d756332b064088f12a0+debug', 'mismatch'],
    ['no build', undefined, 'mismatch']
  ])('an installed app runs its helper only when it is %s', async (_name, build, state) => {
    const { supervisor, mismatch } = harness({
      build: build ?? '',
      expectedBuild: '8ceac9c57b6b0c9c8df03d756332b064088f12a0'
    })
    supervisor.start()
    await settle()
    expect(supervisor.status().state).toBe(state)
    expect(mismatch).toHaveBeenCalledTimes(state === 'mismatch' ? 1 : 0)
    await supervisor.stop()
  })

  it('sets an endpoint of another profile aside once its helper exits, and starts again', async () => {
    let profile = 'theirs'
    const { supervisor, wrongProfile, runs } = harness({ endpointProfile: () => profile })
    wrongProfile.mockImplementation(() => {
      expect(runs[0]!.fake.alive).toBe(false)
      profile = 'mine'
    })
    supervisor.start()
    await settle()
    expect(wrongProfile).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(500)
    await settle()
    expect(supervisor.status().state).toBe('running')
    expect(runs).toHaveLength(2)
    await supervisor.stop()
  })

  // The keystore exit statuses (`HELPER_EXIT`), from `serve` (an exit at start) and from `init` (a failed launch).
  describe.each([
    ['serve', 'exit'],
    ['init', 'launch']
  ] as const)('a keystore failure %s reports', (_command, how) => {
    const failing = (code: () => number | undefined) =>
      how === 'exit'
        ? { exitAtStart: () => (code() === undefined ? undefined : 'error: keystore'), exitCodeAtStart: code }
        : {
            failLaunch: () => {
              const status = code()
              return status === undefined ? undefined : new HelperExited('keystore', status)
            }
          }

    it.each([
      [HELPER_EXIT.keystoreOtherBuild, HELPER_TEXT.otherBuild],
      [HELPER_EXIT.keystoreStoreFailed, HELPER_TEXT.storeFailed]
    ])('stops the restarts on status %i and says why', async (code, text) => {
      const { supervisor, launches, stopped } = harness(failing(() => code))
      supervisor.start()
      await settle()
      expect(supervisor.status()).toEqual({ state: 'off' })
      expect(stopped).toHaveBeenCalledWith(text)
      await vi.advanceTimersByTimeAsync(600_000)
      expect(launches.count).toBe(1)
      // The switch starts it again.
      supervisor.start()
      await settle()
      expect(launches.count).toBe(2)
      await supervisor.stop()
    })

    it('waits for a locked keystore with the usual waits, never saying it keeps stopping', async () => {
      let locked = true
      const { supervisor, stopped } = harness(failing(() => (locked ? HELPER_EXIT.keystoreLocked : undefined)))
      supervisor.start()
      const waits: number[] = []
      for (let i = 0; i < 6; i++) {
        await settle()
        const status = supervisor.status() as { state: string; inMs: number; text?: string }
        expect(status).toMatchObject({ state: 'restarting', text: HELPER_TEXT.keystoreLocked })
        waits.push(status.inMs)
        await vi.advanceTimersByTimeAsync(status.inMs)
      }
      expect(waits).toEqual([500, 1000, 2000, 4000, 8000, 16000])
      expect(stopped).not.toHaveBeenCalled()
      locked = false
      await vi.advanceTimersByTimeAsync(32_000)
      await settle()
      expect(supervisor.status().state).toBe('running')
      await supervisor.stop()
    })

    it.each([
      ['again', 'starts at once', 0],
      ['backoff', 'waits as after any exit', 500]
    ] as const)('asks the app about a lost key once its helper is gone: %s %s', async (answer, _what, wait) => {
      let lost = true
      const { supervisor, runs, identityLost } = harness({
        ...failing(() => (lost ? HELPER_EXIT.identityLost : undefined)),
        identityLost: () => {
          if (how === 'exit') expect(runs.at(-1)!.fake.alive).toBe(false)
          lost = false
          return answer
        }
      })
      const waits: number[] = []
      supervisor.onStatus((status) => {
        if (status.state === 'restarting') waits.push(status.inMs)
      })
      supervisor.start()
      await settle()
      await vi.advanceTimersByTimeAsync(wait)
      await settle()
      expect(identityLost).toHaveBeenCalledTimes(1)
      expect(waits).toEqual([wait])
      expect(supervisor.status().state).toBe('running')
      await supervisor.stop()
    })

    it('stops the restarts on a lost key when the app cannot replace one', async () => {
      const { supervisor, launches, stopped } = harness({
        ...failing(() => HELPER_EXIT.identityLost),
        identityLost: null
      })
      supervisor.start()
      await settle()
      expect(supervisor.status()).toEqual({ state: 'off' })
      expect(stopped).toHaveBeenCalledWith(HELPER_TEXT.keyLost)
      await vi.advanceTimersByTimeAsync(600_000)
      expect(launches.count).toBe(1)
    })

    it('stops the restarts when the app may not replace a lost key again', async () => {
      const { supervisor, launches, stopped } = harness({
        ...failing(() => HELPER_EXIT.identityLost),
        identityLost: () => 'stop'
      })
      supervisor.start()
      await settle()
      expect(supervisor.status()).toEqual({ state: 'off' })
      expect(stopped).toHaveBeenCalledWith(HELPER_TEXT.newKeyLost)
      await vi.advanceTimersByTimeAsync(600_000)
      expect(launches.count).toBe(1)
    })
  })

  it('says "Not in this build" when there is no helper', async () => {
    const { supervisor } = harness({ failLaunch: () => new HelperNotInBuild() })
    supervisor.start()
    await settle()
    expect(supervisor.status()).toEqual({ state: 'not_in_build', text: 'Not in this build' })
  })

  // What the loader says on Ubuntu 22.04 (glibc 2.35) for a helper built on Ubuntu 24.04 (issue #2450).
  const LOADER = [
    "mousse-helper: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found (required by resources/net-helper/mousse-helper)",
    "mousse-helper: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.39' not found (required by resources/net-helper/mousse-helper)"
  ]

  it.each([
    ['serve exits at load', { exitAtStart: () => LOADER.join('\n') }],
    ['init exits at load', { failLaunch: () => new HelperNeedsGlibc('2.39') }]
  ] as const)('says networking needs glibc 2.39 or newer, and does not restart, when %s', async (_name, options) => {
    const { supervisor, runs } = harness(options)
    supervisor.start()
    await settle()
    expect(supervisor.status()).toEqual({
      state: 'needs_glibc',
      glibc: '2.39',
      text: 'Networking needs glibc 2.39 or newer'
    })
    const started = runs.length
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await settle()
    expect(runs).toHaveLength(started)
    expect(supervisor.status().state).toBe('needs_glibc')
  })

  it.each([
    ['both lines', LOADER.join('\n'), '2.39'],
    ['the newer one first', [...LOADER].reverse().join('\n'), '2.39'],
    ['2.4 is older than 2.38', "version `GLIBC_2.4' not found\nversion `GLIBC_2.38' not found", '2.38'],
    ['another failure', 'error: keystore locked', undefined],
    ['a missing library, not a version', 'error while loading shared libraries: libdbus-1.so.3: cannot open shared object file', undefined]
  ])('reads the glibc the loader asked for from %s', (_name, stderr, version) => {
    expect(glibcNeeded(stderr)).toBe(version)
  })
})
