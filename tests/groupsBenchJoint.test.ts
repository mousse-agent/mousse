// The joint bench (docs/groups-bench.md, "The joint check"): the desktop half of the phone + computer checks. These run
// against made-up parts only: the stand-in for the system confirmation, pairing through a made-up window, the world the
// phone's steps use, and how a run counts what it did. The apps, the server and the phone are the bench's own job.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { consentStandIn, GROUP_CONFIRMATION, SIMULATED } from '../scripts/groups-bench/consent.mjs'
import { Desktop } from '../scripts/groups-bench/desktop.mjs'
import { addressOf, pairPhone, setPhoneAccess, turnOnNetworking } from '../scripts/groups-bench/pairing.mjs'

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

/**
 * A made-up desktop that answers the calls pairing makes, as the app would: the invitation, the request of the phone once
 * it has paired, and its own record of what each device may do.
 */
function madeUpDesktop({ askedFor = 'inv-1', recorded = 'full' }: { askedFor?: string; recorded?: string } = {}) {
  const calls: [string, any][] = []
  const state = { on: false, asked: false, devices: [{ device: 'laptop', kind: 'computer', level: 'full' }] as any[] }
  return {
    calls, state,
    async request(method: string, params: any) {
      calls.push([method, params])
      if (method === 'netEngine.enable') state.on = true
      if (method === 'netEngine.status') return { on: state.on, approvals: state.asked ? [{ request: 'req-1', invitation: askedFor, name: 'Pixel', device: 'ab12', kind: 'direct', decision: 'pending' }] : [] }
      if (method === 'netEngine.invite') return { invitation: 'inv-1', way: 'lan', address: '192.168.5.20:47210', addresses: [], code: 'ABCD-EFGH-JKLM' }
      if (method === 'netEngine.approve') state.devices.push({ device: 'phone-1', kind: 'phone', level: recorded })
      if (method === 'deviceAccess.list') return { devices: state.devices, tickable: [] }
      if (method === 'deviceAccess.set') Object.assign(state.devices.find((one) => one.device === params.device), { level: params.level })
      return {}
    },
  }
}

describe('pairing the phone with the desktop', () => {
  it('reads the address the desktop gives', () => {
    expect(addressOf('192.168.5.20:47210')).toEqual({ host: '192.168.5.20', port: 47210 })
    expect(addressOf('[fe80::1]:47210')).toEqual({ host: 'fe80::1', port: 47210 })
    expect(() => addressOf('')).toThrow(/no address to pair with/)
    expect(() => addressOf('host:0')).toThrow(/no address/)
  })

  it('turns networking on and waits until the desktop says so', async () => {
    const desktop = madeUpDesktop()
    await turnOnNetworking(desktop)
    expect(desktop.calls.map(([method]) => method)).toEqual(['netEngine.enable', 'netEngine.status'])
  })

  it('pairs through the proxy with the invitation code, and lets the phone in with Full once it asks', async () => {
    const desktop = madeUpDesktop()
    const targets: unknown[] = []
    const phone = { async pairWithIp({ port, code }: { port: number; code: string }) { expect([port, code]).toEqual([5555, 'ABCD-EFGH-JKLM']); desktop.state.asked = true } }
    const { row, invitation, proxy } = await pairPhone({ desktop, phone, proxyFor: async (target: unknown) => (targets.push(target), { port: 5555 }), ms: 2000 })
    expect(targets).toEqual([{ host: '192.168.5.20', port: 47210 }])
    expect([row.device, row.level, invitation, proxy.port]).toEqual(['phone-1', 'full', 'inv-1', 5555])
    expect(desktop.calls.find(([method]) => method === 'netEngine.approve')![1]).toEqual({ request: 'req-1', yes: true, access: { level: 'full' } })
  })

  it('lets nothing in that asked on another invitation', async () => {
    const desktop = madeUpDesktop({ askedFor: 'someone-else' })
    const phone = { async pairWithIp() { desktop.state.asked = true } }
    await expect(pairPhone({ desktop, phone, proxyFor: async () => ({ port: 1 }), ms: 600 })).rejects.toThrow(/asked to let the phone in: not within/)
    expect(desktop.calls.some(([method]) => method === 'netEngine.approve')).toBe(false)
  })

  it('fails when the desktop records less than Full', async () => {
    const desktop = madeUpDesktop({ recorded: 'read' })
    const phone = { async pairWithIp() { desktop.state.asked = true } }
    await expect(pairPhone({ desktop, phone, proxyFor: async () => ({ port: 1 }), ms: 2000 })).rejects.toThrow(/records the phone as read, not full/)
  })

  it('fails when the phone could not pair, after letting it in', async () => {
    const desktop = madeUpDesktop()
    const phone = { async pairWithIp() { desktop.state.asked = true; await new Promise((done) => setTimeout(done, 300)); throw new Error('pairing failed on the phone') } }
    await expect(pairPhone({ desktop, phone, proxyFor: async () => ({ port: 1 }), ms: 2000 })).rejects.toThrow(/pairing failed on the phone/)
  })

  it("takes Full away and gives it back, as the desktop's own record says", async () => {
    const desktop = madeUpDesktop()
    desktop.state.devices.push({ device: 'phone-1', kind: 'phone', level: 'full' })
    expect((await setPhoneAccess({ desktop, device: 'phone-1', level: 'read' })).level).toBe('read')
    expect((await setPhoneAccess({ desktop, device: 'phone-1', level: 'full' })).level).toBe('full')
    expect(desktop.calls.filter(([method]) => method === 'deviceAccess.set').map(([, params]) => params)).toEqual([
      { device: 'phone-1', level: 'read', confirmed: true }, { device: 'phone-1', level: 'full', confirmed: true },
    ])
  })

  it('fails when the desktop does not take the change', async () => {
    const desktop = madeUpDesktop()
    desktop.state.devices.push({ device: 'phone-1', kind: 'phone', level: 'full' })
    const stubborn = { ...desktop, request: async (method: string, params: any) => (method === 'deviceAccess.set' ? {} : desktop.request(method, params)) }
    await expect(setPhoneAccess({ desktop: stubborn, device: 'phone-1', level: 'read', ms: 500 })).rejects.toThrow(/as read: not within/)
  })

  it('runs the desktop with the networking helper and with Plus turned off', () => {
    const desktop = new Desktop({ home: folder(), log: () => {}, net: { helper: '/builds/mousse-helper' } }) as any
    expect(desktop.env).toMatchObject({ MOUSSE_NET_HELPER: '/builds/mousse-helper', MOUSSE_NET_PLUS_URL: 'off', MOUSSE_NET_QUIC: '0', MOUSSE_NET_ENGINE_INSECURE_FILE_KEY: '1' })
    const plain = new Desktop({ home: folder(), log: () => {} }) as any
    expect(plain.env.MOUSSE_NET_HELPER).toBeUndefined()
  })
})
