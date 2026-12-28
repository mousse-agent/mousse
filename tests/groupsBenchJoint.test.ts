// The joint bench (docs/groups-bench.md, "The joint check"): the desktop half of the phone + computer checks. These run
// against made-up parts only: the stand-in for the system confirmation, pairing through a made-up window, the world the
// phone's steps use, and how a run counts what it did. The apps, the server and the phone are the bench's own job.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { consentStandIn, GROUP_CONFIRMATION, SIMULATED } from '../scripts/groups-bench/consent.mjs'
import { Desktop } from '../scripts/groups-bench/desktop.mjs'

const groupDialog = { type: 'question', message: GROUP_CONFIRMATION, buttons: ['Cancel', 'Confirm'], cancelId: 0, defaultId: 0, noLink: true }
const folder = () => {
  const made = mkdtempSync(join(process.env.GROUPS_BENCH_TEST_TMP ?? tmpdir(), 'joint-'))
  onTestFinished(() => rmSync(made, { recursive: true, force: true }))
  return made
}

describe('the stand-in for the system confirmation', () => {
  it('cancels the Group confirmation unless a step armed it, and says it is simulated', () => {
    const lines: string[] = []
    const standIn = consentStandIn((line: string) => lines.push(line))
    expect(standIn.answer('showMessageBox', [{}, groupDialog]).response).toBe(0)
    expect(lines).toEqual([`${SIMULATED}: Cancel`])
    expect(standIn.answers).toEqual({ confirmed: 0, cancelled: 1, others: 0 })
  })

  it('confirms once for each arming, and cancels the next', () => {
    const lines: string[] = []
    const standIn = consentStandIn((line: string) => lines.push(line))
    standIn.arm()
    standIn.arm()
    expect(standIn.answer('showMessageBox', [{}, groupDialog])).toEqual({ response: 1, confirm: true })
    expect(standIn.answer('showMessageBox', [groupDialog]).response).toBe(0)
    expect(lines).toEqual([`${SIMULATED}: Confirm`, `${SIMULATED}: Cancel`])
    expect(standIn.armed).toBe(false)
  })

  it('never gives a Confirm to another dialog, and keeps it armed for the Group confirmation', () => {
    const lines: string[] = []
    const standIn = consentStandIn((line: string) => lines.push(line))
    standIn.arm()
    expect(standIn.answer('showMessageBox', [{ message: 'Quit Mousse?', buttons: ['Cancel', 'Quit'] }]).response).toBe(0)
    expect(standIn.answer('showMessageBox', [{ message: GROUP_CONFIRMATION, buttons: ['Cancel', 'Delete'] }]).response).toBe(0)
    expect(standIn.answer('showMessageBoxSync', [groupDialog]).response).toBe(0)
    expect(standIn.answer('showErrorBox', ['Oops', 'detail']).response).toBe(0)
    expect(standIn.armed).toBe(true)
    expect(standIn.answers).toEqual({ confirmed: 0, cancelled: 0, others: 4 })
    expect(lines.every((line) => line.startsWith('native dialog: '))).toBe(true)
  })

  it('can be disarmed before it is used', () => {
    const standIn = consentStandIn(() => {})
    standIn.arm()
    standIn.disarm()
    expect(standIn.answer('showMessageBox', [groupDialog]).response).toBe(0)
  })

  it('answers every dialog of the app in the bench entry, and nothing in the app is changed', () => {
    const entry = readFileSync(join(import.meta.dirname, '../scripts/groups-bench/desktop-main.mjs'), 'utf8')
    expect(entry).toMatch(/for \(const name of \['showErrorBox', 'showMessageBox', 'showMessageBoxSync'\]\)\s*\n\s*dialog\[name\] = \(\.\.\.args\) => \{\s*\n\s*const \{ response \} = standIn\.answer\(name, args\)/)
    const app = readFileSync(join(import.meta.dirname, '../src/main/ipc/groupConsent.ts'), 'utf8')
    expect(app).toContain(`message: '${GROUP_CONFIRMATION}'`)
    expect(app).toContain("buttons: ['Cancel', 'Confirm'], cancelId: 0")
  })

  it('is armed and read over the pipe to the window', async () => {
    const desktop = new Desktop({ home: folder(), log: () => {} })
    const sent: unknown[] = []
    const listeners: ((reply: unknown) => void)[] = []
    Object.assign(desktop, {
      next: 0,
      waiting: new Map(),
      app: {
        child: {
          connected: true,
          send(body: { id: number; bench?: string }) {
            sent.push(body)
            setTimeout(() => (desktop as any).waiting.get(body.id)?.({ id: body.id, result: body.bench === 'consent.answers' ? { confirmed: 1, cancelled: 2, others: 0, armed: false } : { armed: true } }))
          },
          on: (_: string, listener: (reply: unknown) => void) => listeners.push(listener),
        },
      },
    })
    await desktop.armConsent()
    expect(await desktop.consentAnswers()).toEqual({ confirmed: 1, cancelled: 2, others: 0, armed: false })
    expect(sent).toEqual([{ id: 1, bench: 'consent.arm' }, { id: 2, bench: 'consent.answers' }])
  })
})
