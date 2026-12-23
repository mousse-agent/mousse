/**
 * Live check of a person's steer on the real `agy`, sent while the model has not started a command yet. agy reads a
 * prompt sent during a running one only once every command of the message it is writing has run (seen on 1.6.1: a steer
 * 5 s before the first command was read after all three), so Mousse cancels the prompt and sends the steer as the next:
 * no command runs, and the model answers the steer. Reuses this computer's `agy` sign-in and never signs in or out. Only
 * with MOUSSE_LIVE_AGY=1; MOUSSE_LIVE_AGY_MODEL picks the model.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { AntigravityProviderService } from '../../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { agyStandalonePaths, cliNames, findOnPath } from '../../src/mms/harness/env'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { fakeDelivery } from '../support/deliveryControl'

const live = process.env.MOUSSE_LIVE_AGY === '1'
const binary = process.env.MOUSSE_AGY_BINARY || findOnPath(cliNames('agy'), { env: process.env, searchPath: agyStandalonePaths() })
const model = process.env.MOUSSE_LIVE_AGY_MODEL || 'gemini-4-hydrogen'
const dirs: string[] = []
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }) })
const scratchDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `mousse-live-agy-steer-${name}-`))
  dirs.push(dir)
  return dir
}

describe.runIf(live && binary)("a person's steer on the real agy", () => {
  it('goes in before the commands the model was about to run', async () => {
    const home = scratchDir('home')
    const cwd = scratchDir('work')
    const service = new AntigravityProviderService(home, home, new UserQuestionService(), undefined, { findUserAgy: () => binary })
    const delivery = fakeDelivery()
    const tools: string[] = []
    try {
      expect(await service.checkSignedIn(home)).toBe(true)
      let prompted = false
      const turn = service.chat({
        threadId: 'live-steer-thread',
        cwd,
        model,
        permissionMode: 'full',
        prompt: `I am testing how commands are timed in this empty folder. Use your run_command tool three times, as three separate parallel calls in one response, and wait for them:\n${[1, 2, 3].map((n) => `${n}) sleep 3 && echo done > ran-${n}.txt`).join('\n')}`,
        onText: () => {},
        onTool: (event) => void tools.push(`${event.phase}:${event.title}`),
        onProviderTurn: () => { prompted = true },
        delivery: delivery.port,
        signal: AbortSignal.timeout(90_000)
      })
      turn.catch(() => undefined)
      await vi.waitFor(() => expect(prompted).toBe(true), { timeout: 30_000 })
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(tools).toEqual([])
      const steeredAt = Date.now()
      const token = delivery.offer('Change of plan: run no commands at all. Just reply DONE.', 'mid_turn')
      const text = await turn
      console.info(`agy ${model}: answered ${Date.now() - steeredAt} ms after the steer: ${text.slice(0, 200)}`)
      expect(text).toContain('DONE')
      expect(readdirSync(cwd)).toEqual([])
      expect(delivery.reports).toEqual([['providerOwned', token], ['consumed', token]])
    } finally { service.stop() }
  }, 120_000)
})
