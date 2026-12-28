// Pairing the phone with the desktop app on this computer, through the desktop's own calls and the phone's Pair with IP:
// made-up profiles on loopback, no account, no relay and no Mousse Plus. The desktop app runs with the debug networking
// helper and Plus turned off (desktop.mjs, `net`). What the computer allows is read from its own record
// (`deviceAccess.list`), never from a screen.
//
// 1. `netEngine.enable`, then `netEngine.invite { kind: 'direct', way: 'lan' }`: the address and 12-character code a
//    person would read off the desktop's Pair with IP dialog.
// 2. The phone pairs with that code through the fault proxy (scripts/joint-check/fault-proxy.mjs in mousse-client), so
//    the steps can hold, drop or cut what passes between the two.
// 3. Once the desktop is asked, `netEngine.approve` with the access a person picks: Full, here.
// 4. `deviceAccess.set` takes Full away and gives it back, as Settings, Devices does.
import { Failed, until } from './lib.mjs'

/** `host:port` or `[v6]:port` as the desktop gives an address. */
export function addressOf(text) {
  const found = /^\[([0-9a-f:.]+)\]:(\d+)$/i.exec(text) ?? /^([^:\s]+):(\d+)$/.exec(text)
  const port = Number(found?.[2])
  if (!found || !(port > 0 && port < 65536)) throw new Failed(`the desktop gave no address to pair with: ${JSON.stringify(text)}`)
  return { host: found[1], port }
}

/** Networking on, as the person turns it on in Settings, Devices. */
export async function turnOnNetworking(desktop) {
  await desktop.request('netEngine.enable', {})
  await until('networking is on in the desktop app', 60_000, async () => (await desktop.request('netEngine.status', {})).on || undefined)
}

const devicesOf = async (desktop) => (await desktop.request('deviceAccess.list', {})).devices

/**
 * Pairs the phone with the desktop with `level` (Full unless said otherwise). `proxyFor(target)` starts the fault proxy
 * in front of the desktop's address and gives it. Gives the phone's row as the desktop records it, the invitation, and
 * the proxy.
 */
export async function pairPhone({ desktop, phone, proxyFor, level = 'full', ms = 120_000 }) {
  const before = new Set((await devicesOf(desktop)).map((row) => row.device))
  const invite = await desktop.request('netEngine.invite', { kind: 'direct', way: 'lan' })
  if (!invite?.invitation || !invite.code) throw new Failed('the desktop gave no Pair with IP invitation')
  const proxy = await proxyFor(addressOf(invite.address))
  const paired = phone.pairWithIp({ port: proxy.port, code: invite.code })
  // Whatever becomes of the phone's side, the wait here ends with it.
  paired.catch(() => {})
  const request = await until('the desktop is asked to let the phone in', ms, async () => {
    const status = await desktop.request('netEngine.status', {})
    const asked = (status.approvals ?? []).find((one) => one.kind !== 'account' && one.invitation === invite.invitation && one.decision !== 'allowed')
    return asked?.request
  })
  await desktop.request('netEngine.approve', { request, yes: true, access: { level } })
  await paired
  const row = await until('the desktop records the phone', 60_000, async () => (await devicesOf(desktop)).find((one) => !before.has(one.device) && one.kind === 'phone'))
  if (row.level !== level) throw new Failed(`the desktop records the phone as ${row.level}, not ${level}`)
  return { row, invitation: invite.invitation, proxy }
}

/** What the desktop allows the device, as its own record says, until it says `level`. */
export async function setPhoneAccess({ desktop, device, level, ms = 30_000 }) {
  await desktop.request('deviceAccess.set', { device, level, confirmed: true })
  return until(`the desktop records the phone as ${level}`, ms, async () => {
    const row = (await devicesOf(desktop)).find((one) => one.device === device)
    if (!row) throw new Failed('the desktop no longer lists the phone')
    return row.level === level ? row : undefined
  })
}
