import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getCliBuildOptions } from '../../scripts/build-cli.mjs'

/**
 * A daemon killed (SIGKILL, in a child process: `tests/support/runKillChild.ts`) while a thread's turn is cut off at
 * one point, with a message queued behind it, then started again on the same home (SPEC §12.5, §12.9). A turn that
 * reached its provider ends `interrupted`, the transcript says so, and one continuation carries it on by itself, told
 * that Mousse restarted after a crash; a send that never reached its provider is started again instead; an `uncertain`
 * turn is never carried on. Nothing reaches the provider twice; the queued message runs once, after the carry-on; the
 * thread is left idle. An approval the cut-off turn asked outlives the restart, and the queued message never answers
 * it: the message waits until the person answers on the card, then runs after the continue turn that answer starts.
 */
describe('restart recovery of a turn cut off by a killed daemon', () => {
  let bundle: string
  let root: string
  const homes: string[] = []

  beforeAll(async () => {
    const repo = resolve(__dirname, '..', '..')
    // Beside the checkout, so the child resolves its packages from node_modules.
    root = join(repo, 'out', 'test-builds', `restart-recovery-${process.pid}`)
    mkdirSync(root, { recursive: true })
    bundle = join(root, 'child.mjs')
    const options = getCliBuildOptions(repo)
    await build({ ...options, entryPoints: [join(repo, 'tests', 'support', 'runKillChild.ts')], outfile: bundle, sourcemap: false, logLevel: 'silent', plugins: [] })
  }, 180_000)

  afterAll(() => {
    for (const dir of [root, ...homes]) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* the OS cleans up */ }
    }
  })

  const runChild = (args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_THREAD_DB_WORKER: 'inline' }
    for (const key of Object.keys(env)) if (key.startsWith('VITEST')) delete env[key]
    return spawnSync(process.execPath, [bundle, ...args], { cwd: root, env, encoding: 'utf-8', timeout: 60_000 })
  }

  interface Result {
    timedOut: boolean
    /** In `approval`, a moment after the restart, before the person answers the card. */
    held: { queue: number; sent: string[]; pending: number } | null
    noteSaved: Array<{ note: boolean; continuing: boolean }>
    transcript: string[]
    /** The model each saved `cut` message says it ran on, and the models the thread's "switched model" lines name. */
    cutRanOn: Array<string | null>
    modelChanges: Array<string | null>
    live: string[]
    runs: Array<{ clientRequestId: string | null; status: string; interruptedBy: string | null }>
    queue: number
    uncertain: string[]
    active: boolean
    nonTerminal: string[]
    restarted: string[]
    open: number
    note: Array<{ runIds: string[]; queuedRunIds?: string[] }>
  }

  const INTERRUPTED = 'system:Turn interrupted by a Mousse restart.'
  // `steer-held-stricter`: a steer with no queue item of its own (an agent's in a stricter mode) held for a running compaction; it
  // is saved as a `steering` row bound to the run, so the restart returns it once (docs/design/steer-and-interruptions.md §2.8).
  const SCENARIOS = ['starting', 'accepted', 'streaming', 'tool', 'uncertain', 'steer', 'steer-taken', 'steer-held', 'steer-held-stricter', 'approval', 'question'] as const
  /** What the provider was sent in the first process: `cut` reached it unless the turn died before its start. */
  const sentFirst = (scenario: string): string[] => (scenario === 'starting' || scenario === 'accepted' ? ['first:earlier'] : ['first:earlier', 'first:cut'])
  const CONTINUE = 'Continue where you left off.'
  const readPrompts = (home: string): string[] =>
    readFileSync(join(home, 'prompts.log'), 'utf-8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string)

  /** The turn never reached its provider: its send is started again (reconciler rule 5). */
  const rerun = (scenario: string): boolean => scenario === 'starting' || scenario === 'accepted'
  /** A continuation carries the cut-off turn on: not an uncertain one, nor one waiting for a person's approval. */
  const continued = (scenario: string): boolean => !rerun(scenario) && scenario !== 'uncertain' && scenario !== 'approval'
  const CONTINUATION = /^restart:The Mousse daemon restarted during the previous turn\. Interrupted: 1 run\(s\)\. It restarted after a crash\.[\s\S]*\n\nMousse restarted after a crash while you were working, and your last turn stopped before it finished\. Continue that work from where it stopped\.$/
  const NOTE_LINE = /^system:The Mousse daemon restarted/

  for (const scenario of SCENARIOS) {
    const taken = scenario === 'steer-taken'
    const outcome = rerun(scenario) ? 'is started again' : scenario === 'uncertain' ? 'ends uncertain and is not carried on' : continued(scenario) ? 'ends interrupted and is carried on once' : 'ends interrupted and waits for the answer'
    it(`killed while ${scenario}: the turn ${outcome}, and ${taken ? 'the steer the provider took does not run again' : 'the queued message runs once after it'}`, () => {
      // Outside any repository: the child's test project must never resolve to this checkout's git repository.
      const home = mkdtempSync(join(tmpdir(), `mousse-restart-${scenario}-`))
      homes.push(home)
      // A home inside a repository would put the child's branches in it: refuse to run there (set TMP elsewhere).
      expect(spawnSync('git', ['-C', home, 'rev-parse', '--git-dir'], { encoding: 'utf-8' }).status, `${home} is inside a git repository`).not.toBe(0)
      const killed = runChild(['first', home, scenario])
      expect(existsSync(join(home, 'error.txt')) ? readFileSync(join(home, 'error.txt'), 'utf-8') : '', killed.stderr).toBe('')
      expect(killed.status === 0).toBe(false)
      if (!['starting', 'accepted', 'steer-taken'].includes(scenario)) expect(existsSync(join(home, 'killed'))).toBe(true)

      const restarted = runChild(['restart', home, scenario])
      expect(existsSync(join(home, 'error.txt')) ? readFileSync(join(home, 'error.txt'), 'utf-8') : '', restarted.stderr).toBe('')
      expect(restarted.status).toBe(0)
      const result = JSON.parse(readFileSync(join(home, 'result.json'), 'utf-8')) as Result
      const prompts = readPrompts(home)
      expect(result.timedOut).toBe(false)

      // The saved approval outlives the restart and the queued message waits behind it, unsent; it never answers the card.
      const asking = scenario === 'approval'
      expect(result.held).toEqual(asking ? { queue: 1, sent: [], pending: 1 } : null)

      // Nothing reaches the provider twice: the cut-off turn is carried on once by its continuation (or, never having
      // reached the provider, started once), and the queued message runs once after it (a steer the provider took runs
      // no more). Once the person allows the request, its continue turn runs first carrying the approval decision ahead
      // of the continuation prompt. The first turn after the restart tells the agent what it cut off.
      expect(prompts).toEqual([
        ...sentFirst(scenario),
        ...(rerun(scenario) ? [expect.stringMatching(scenario === 'accepted' ? /^restart:\[Mousse\] Model change: you are now Other Model\.[\s\S]*The Mousse daemon restarted before this turn started\.[\s\S]*\n\ncut$/ : /^restart:The Mousse daemon restarted before this turn started\.[\s\S]*\n\ncut$/)] : []),
        ...(continued(scenario) ? [expect.stringMatching(CONTINUATION)] : []),
        ...(asking ? [expect.stringMatching(/^restart:The Mousse daemon restarted[\s\S]*The user approved[\s\S]*\n\nContinue where you left off\.$/)] : []),
        ...(taken ? [] : [scenario === 'uncertain' ? expect.stringMatching(/^restart:The Mousse daemon restarted[\s\S]*verify before repeating: bash\.[\s\S]*\n\nnext$/) : 'restart:next'])
      ])
      expect(result.restarted).toHaveLength(rerun(scenario) ? 1 : 0)
      // The cut-off run ends by the restart (or, started again, completes); its continuation completed; the queued
      // message's run completed. A steered message's own run ended when it joined the turn; back in the queue, it runs
      // as a new one.
      const cutOff = rerun(scenario) ? ['c-1', 'completed', null] : scenario === 'uncertain' ? ['c-1', 'uncertain', null] : ['c-1', 'interrupted', 'daemon_restart']
      const queuedRun = scenario === 'steer' || scenario === 'steer-held' ? [['c-2', 'cancelled', 'user'], ['queue', 'completed', null]]
        : scenario === 'steer-held-stricter' ? [['queue', 'completed', null]]
        : taken ? [['c-2', 'cancelled', 'user']] : [['c-2', 'completed', null]]
      // A steer held for a compaction was never offered before the kill (docs/design/steer-and-interruptions.md §2.8).
      if (scenario === 'steer-held' || scenario === 'steer-held-stricter') expect(existsSync(join(home, 'cuts.log'))).toBe(false)
      expect(result.uncertain).toEqual([])
      const label = (id: string | null) => (id?.startsWith('queue:') ? 'queue' : id?.startsWith('approval-run:') ? 'continue' : id?.startsWith('restart:') ? 'restart' : id)
      expect(result.runs.map(({ clientRequestId, status, interruptedBy }) => [label(clientRequestId), status, interruptedBy]).sort()).toEqual([
        ['c-0', 'completed', null],
        cutOff,
        ...queuedRun,
        ...(continued(scenario) ? [['restart', 'completed', null]] : []),
        ...(asking ? [['continue', 'completed', null]] : [])
      ].sort())
      expect(result.note).toEqual([expect.objectContaining({ runIds: rerun(scenario) ? [] : [expect.any(String)], cause: 'crash' })])
      // Told once, so its lines are saved before the agent is: a crash right after must not lose them.
      expect(result.noteSaved).toEqual([{ note: true, continuing: continued(scenario) || scenario === 'approval' }])
      expect(result.note[0].queuedRunIds ?? []).toHaveLength(rerun(scenario) ? 1 : 0)
      // The one save a turn makes before its message counts as accepted holds its model and the line that says it changed.
      expect(result.cutRanOn).toEqual([scenario === 'accepted' ? 'other-model' : 'vendor-model'])
      expect(result.modelChanges).toEqual(scenario === 'accepted' ? ['other-model'] : [])
      // The transcript shows the message, that its turn was cut off by the restart (and carried on), then the queued
      // message and its reply. A send started again has no cut to show.
      for (const transcript of [result.transcript, result.live]) {
        const at = transcript.indexOf('user:cut')
        expect(at).toBeGreaterThan(transcript.indexOf('assistant:reply to earlier'))
        expect(transcript.filter((row) => row === 'user:cut')).toHaveLength(1)
        expect(transcript.filter((row) => row === 'user:next')).toHaveLength(1)
        if (rerun(scenario)) {
          expect(transcript).not.toContain(INTERRUPTED)
          expect(transcript.indexOf('user:next')).toBeGreaterThan(transcript.findIndex((row) => row.startsWith('assistant:reply to ') && row.endsWith('cut')))
          expect(transcript.at(-1)).toBe('assistant:reply to next')
          continue
        }
        expect(transcript.indexOf(INTERRUPTED)).toBeGreaterThan(at)
        expect(transcript.filter((row) => row === INTERRUPTED)).toHaveLength(1)
        // The line a continuation opens with: a restart's, or the continue turn of an answered approval.
        const carriedOn = transcript.indexOf('system:Continuing run 2 after a crash.')
        if (continued(scenario)) {
          // The note and the continuation follow the cut, once each, and the continuation's reply follows them.
          expect(transcript.filter((row) => NOTE_LINE.test(row))).toHaveLength(1)
          expect(carriedOn).toBeGreaterThan(transcript.indexOf(INTERRUPTED))
          expect(transcript.filter((row) => row === 'system:Continuing run 2 after a crash.')).toHaveLength(1)
        } else if (!asking) expect(carriedOn).toBe(-1)
        if (taken) {
          // The steer the model took stays where it entered the turn; only the continuation runs after the cut.
          expect(transcript.indexOf('user:next')).toBeGreaterThan(at)
          expect(transcript.at(-1)).toMatch(/^assistant:reply to [\s\S]*Continue that work from where it stopped\.$/)
        } else {
          if (continued(scenario)) expect(transcript.indexOf('user:next')).toBeGreaterThan(carriedOn)
          expect(transcript.indexOf('user:next')).toBeGreaterThan(transcript.indexOf(INTERRUPTED))
          if (asking) {
            const replyIndex = transcript.findIndex((row) => row.startsWith('assistant:reply to ') && row.includes('The user approved') && row.endsWith(CONTINUE))
            expect(replyIndex).toBeGreaterThan(transcript.indexOf(INTERRUPTED))
            expect(transcript.indexOf('user:next')).toBeGreaterThan(replyIndex)
          }
          // The scripted model echoes its prompt: the message after an uncertain cut carries the restart note too.
          if (scenario === 'uncertain') expect(transcript.at(-1)).toMatch(/^assistant:reply to The Mousse daemon restarted[\s\S]*\n\nnext$/)
          else expect(transcript.at(-1)).toBe('assistant:reply to next')
        }
      }
      // No reply is left streaming and no tool row running.
      expect(result.open).toBe(0)
      // The thread is idle: nothing queued, active or left non-terminal.
      expect(result.queue).toBe(0)
      expect(result.active).toBe(false)
      expect(result.nonTerminal).toEqual([])
    }, 120_000)
  }

  it('killed after a message was saved with its model, and the thread switched to another before it recovers: the message runs on the model it was saved with, the next one on the new pick', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-restart-accepted-switched-'))
    homes.push(home)
    expect(spawnSync('git', ['-C', home, 'rev-parse', '--git-dir'], { encoding: 'utf-8' }).status, `${home} is inside a git repository`).not.toBe(0)
    const killed = runChild(['first', home, 'accepted-switched'])
    expect(existsSync(join(home, 'error.txt')) ? readFileSync(join(home, 'error.txt'), 'utf-8') : '', killed.stderr).toBe('')
    expect(killed.status === 0).toBe(false)

    const restarted = runChild(['restart', home, 'accepted-switched'])
    expect(existsSync(join(home, 'error.txt')) ? readFileSync(join(home, 'error.txt'), 'utf-8') : '', restarted.stderr).toBe('')
    expect(restarted.status).toBe(0)
    const result = JSON.parse(readFileSync(join(home, 'result.json'), 'utf-8')) as Result
    expect(result.timedOut).toBe(false)

    expect(readPrompts(home)).toEqual(['first:earlier', expect.stringMatching(/^restart:[\s\S]*\n\ncut$/), expect.stringMatching(/^restart:[\s\S]*next$/)])
    expect(readFileSync(join(home, 'models.log'), 'utf-8').trim().split('\n')).toEqual(['first:vendor-model', 'restart:other-model', 'restart:vendor-model'])
    // What the transcript says of each turn is what it ran on: one switch before `cut`, and one back before `next`.
    expect(result.cutRanOn).toEqual(['other-model'])
    expect(result.modelChanges).toEqual(['other-model', 'vendor-model'])
    expect(result.transcript.filter((row) => row === 'user:cut')).toHaveLength(1)
  }, 120_000)

  // Reads per token (docs/design/steer-and-interruptions.md §2.6): reading `next` must not read `later`, which was offered
  // separately and is owned by the provider, unread, when the daemon dies. Killed after the read, and inside it (its
  // row `consumed` with its transcript write, not yet dropped).
  for (const scenario of ['steer-two-drains', 'steer-two-drains-ack'] as const) {
    const insideAck = scenario === 'steer-two-drains-ack'
    it(`killed with two steers owned and only the first read${insideAck ? ', inside its read' : ''}: the first stays read, the second waits for the person as uncertain`, () => {
      const home = mkdtempSync(join(tmpdir(), `mousse-restart-${scenario}-`))
      homes.push(home)
      expect(spawnSync('git', ['-C', home, 'rev-parse', '--git-dir'], { encoding: 'utf-8' }).status, `${home} is inside a git repository`).not.toBe(0)
      const killed = runChild(['first', home, scenario])
      expect(existsSync(join(home, 'error.txt')) ? readFileSync(join(home, 'error.txt'), 'utf-8') : '', killed.stderr).toBe('')
      expect(killed.status === 0).toBe(false)
      if (insideAck) {
        // Only `next` was read and was being finished; `later` was still owned by the provider.
        const atKill = JSON.parse(readFileSync(join(home, 'at-kill.json'), 'utf-8')) as { next: string; later: string; finishing: string; states: { next: string; later: string } }
        expect(atKill.finishing).toBe(atKill.next)
        expect(atKill.states).toEqual({ next: 'consumed', later: 'provider_owned' })
      }

      const restarted = runChild(['restart', home])
      expect(existsSync(join(home, 'error.txt')) ? readFileSync(join(home, 'error.txt'), 'utf-8') : '', restarted.stderr).toBe('')
      expect(restarted.status).toBe(0)
      const result = JSON.parse(readFileSync(join(home, 'result.json'), 'utf-8')) as Result
      const prompts = readPrompts(home)
      expect(result.timedOut).toBe(false)

      // `next` was read and is not sent again; `later` may have reached the provider: it is never sent again by itself,
      // and waits for the person to resend or dismiss it. The cut-off turn is carried on once.
      expect(prompts).toEqual(['first:earlier', 'first:cut', expect.stringMatching(CONTINUATION)])
      expect(result.uncertain).toEqual(['later'])
      for (const transcript of [result.transcript, result.live]) {
        const at = transcript.indexOf('user:cut')
        expect(transcript.filter((row) => row === 'user:next')).toHaveLength(1)
        expect(transcript.indexOf('user:next')).toBeGreaterThan(at)
        expect(transcript.filter((row) => row === INTERRUPTED)).toHaveLength(1)
        expect(transcript).not.toContain('user:later')
        expect(transcript.indexOf('system:Continuing run 2 after a crash.')).toBeGreaterThan(transcript.indexOf(INTERRUPTED))
        expect(transcript.at(-1)).toMatch(/^assistant:reply to [\s\S]*Continue that work from where it stopped\.$/)
      }
      expect(result.open).toBe(0)
      expect(result.queue).toBe(0)
      expect(result.active).toBe(false)
      expect(result.nonTerminal).toEqual([])
    }, 120_000)
  }
})
