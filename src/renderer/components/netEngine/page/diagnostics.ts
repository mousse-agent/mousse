import type { DeviceAccess } from '../../../../shared/netEngine/deviceAccess'
import type { RemoteLink } from '../../../../shared/bridge/remoteDevices'
import type { NetEngineDirectMiss, NetEngineStatus } from '../../../../shared/netEngine/local'
import { lastSeenLabel } from '../../../lib/netDevices'
import { levelName } from './accessWords'
import type { DeviceView } from './deviceView'
import { HERE, type Place } from './place'
import type { PairWay } from '../../../../shared/netEngine/pairWays'

type Miss = NonNullable<RemoteLink['directMisses']>[number]

/** Both ways of a device's access, each case as the page knows it (`deviceAccess`). */
function accessLines({ there, here }: DeviceAccess, place: Place): string[] {
  const said = (level: Parameters<typeof levelName>[0] | undefined) => (level ? levelName(level) : 'not known')
  return [
    ...(there
      ? [
          `${place.start} on it: ${there.kind === 'level' ? said(there.level) : there.kind === 'reading' || there.kind === 'offline' ? `${there.kind}, last ${said(there.last)}` : there.kind === 'off' ? 'no computer works there' : there.why}` +
            (there.ask.state === 'none' ? '' : `, asked for ${levelName(there.ask.level)}: ${there.ask.state}`)
        ]
      : []),
    `It on ${place.name}: ${said(here.level)}${here.kept ? ` (kept: ${said(here.kept)})` : ''}`
  ]
}

/** Something wrong with a link that can work all the same: a chip above the ways, and what it says when it opens. */
export interface Problem {
  /** What the chip itself says, in two or three words. */
  chip: string
  title: string
  text: string
  /** Try again helps: this computer goes on with what it stopped trying. */
  again?: true
}

/** A relayed link slower than this is worth a word; under it, going over the relay is nothing to act on. */
const SLOW_MS = 150

const CHIP: Partial<Record<NonNullable<DeviceView['state']>['kind'], string>> = {
  half: 'Works one way',
  clock: 'Clock is wrong',
  ssh: 'SSH needs you',
  pairing: 'Still pairing',
  no_way: 'No way to connect'
}

/** The relay both talk over now, when it carries everything itself over TCP. */
const relayed = (view: DeviceView): PairWay | undefined => view.ways.find((way) => way.way === 'relay' && way.state === 'live' && !way.straight)

/** Why this computer's last try to talk directly over QUIC didn't work, while the relay still carries everything. */
export const quicMiss = (view: DeviceView): Miss | undefined =>
  relayed(view) && view.engine?.directMisses?.find((miss) => miss.kind === 'quic' && miss.why !== 'busy' && miss.why !== 'no_candidates')

/** What a failed try over QUIC means to a person. */
export const quicWords = (miss: Miss): string => (miss.why === 'slower' ? 'QUIC was slower than the relay' : 'QUIC got no answer')

/** What is wrong with a device's link while it isn't simply away. A stop with one thing to do (`view.fix`) is no chip. */
export function problems(view: DeviceView): Problem[] {
  if (view.fix) return []
  const found: Problem[] = []
  const { line, state } = view
  if (line.tone === 'warn')
    found.push({
      chip: (state && CHIP[state.kind]) ?? line.text,
      title: line.text,
      text: line.detail ?? 'Turn one on and they connect again.',
      ...(line.again && view.engine ? { again: true as const } : {})
    })
  if (!view.online) return found
  // Only its owner can put an SSH sign-in right: every other way that fails is tried again by itself.
  for (const way of view.ways)
    if (way.state === 'failed')
      found.push({
        chip: `${way.name} not working`,
        title: `${way.name}: ${lower(way.why ?? 'Couldn’t connect')}`,
        text: 'It connects another way for now.',
        ...(way.way === 'ssh' ? { again: true as const } : {})
      })
  const miss = quicMiss(view)
  const relay = relayed(view)
  if (miss && relay && (relay.ms ?? 0) >= SLOW_MS)
    found.push({
      chip: 'Slow right now',
      title: quicWords(miss),
      text: `Everything goes through the relay over TCP, which is slower${relay.ownRelay ? '' : ' and uses relay data'}.`
    })
  return found
}

/** A link that needs its owner: something stopped, or its SSH sign-in did. What mends itself doesn't count. */
export const needsLook = (view: DeviceView): boolean => view.line.tone === 'warn' || problems(view).some((problem) => problem.again)

const lower = (text: string) => (/^[A-Z][A-Z]/.test(text) ? text : `${text.charAt(0).toLowerCase()}${text.slice(1)}`)

/** A way's state in a few words, under its name. */
export function wayWords(way: PairWay, online: boolean): string | undefined {
  const time = way.ms === undefined ? '' : ` · ${way.ms} ms`
  switch (way.state) {
    case 'live':
      return `In use${way.straight ? ', direct' : ''}${time}`
    case 'ready':
      return `Ready${time}`
    case 'checking':
      return 'Checking…'
    case 'failed':
      return way.why ?? 'Not working'
    default:
      return way.why ?? (online ? 'Standby' : undefined)
  }
}

/** What to make of the link, in a sentence. */
export function diagnosis(view: DeviceView): string {
  if (view.fix) return `${view.fix.title}. ${view.fix.text}`
  if (view.online) {
    const miss = quicMiss(view)
    const found = problems(view).filter((problem) => problem.chip !== 'Slow right now')
    const words = found.map((problem) => `${problem.title}. ${problem.text}`)
    if (miss && miss.why !== 'slower') words.push('QUIC got no answer over UDP, so one of the two networks probably blocks it. Try another Wi-Fi or mobile data.')
    return words.join(' ') || 'Nothing looks wrong.'
  }
  return view.line.detail ?? `${view.line.text}.`
}

/** The computer that reports: its name, what it runs, and its networking, where the addresses are known. */
interface Reporter {
  place: Place
  platform: string
  current?: string
  status?: NetEngineStatus
}

/**
 * Everything this computer knows about the link to one device, as text to hand to an agent. Addresses, and the helper's
 * own words, which can name one, are only in it with `addresses`.
 */
export function connectionReport(
  view: DeviceView,
  { place, platform, current, status }: Reporter,
  { addresses, now }: { addresses: boolean; now: number }
): string {
  const device = view.engine
  const known = status?.devices.find((item) => item.node === view.node)
  const at = (text: string | undefined) => (text ? `, address ${addresses ? text : '(hidden)'}` : '')
  const ago = (time: number) => `${Math.max(0, Math.round((now - time) / 1000))} s ago`
  const seen = lastSeenLabel(view.lastSeenAt, now)
  const lines = [
    `Mousse connection report, ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    `${place.start}: ${[platform, current && `Mousse ${current}`].filter(Boolean).join(', ') || 'unknown'}`,
    `Device: ${[view.name, view.platform, view.runs].filter(Boolean).join(', ')}`,
    `State: ${[view.online ? 'connected' : (view.state?.kind ?? 'offline').replace(/_/g, ' '), !view.online && seen].filter(Boolean).join(', ')}`
  ]
  if (view.online && device)
    lines.push(
      `Connection: ${[device.route, device.transport && `over ${device.transport}`, device.rttMs !== undefined && `${Math.round(device.rttMs)} ms`, device.dialledThere && 'opened by the other device'].filter(Boolean).join(', ') || 'unknown'}${at(known?.routeAddress)}`
    )
  if (view.line.tone === 'warn' || view.fix) lines.push(`Problem: ${view.line.text}`)
  for (const way of view.ways) {
    const quic = way.way === 'relay' && way.state === 'live' ? (way.straight ? ', QUIC' : ', TCP') : ''
    lines.push(`${way.name}: ${lower(wayWords(way, view.online) ?? 'not in use').replace(' · ', ', ')}${quic}${way.way === 'relay' ? '' : at(way.address)}`)
  }
  const misses: readonly NetEngineDirectMiss[] = known?.directMisses ?? device?.directMisses ?? []
  for (const miss of misses)
    lines.push(
      `${miss.kind === 'quic' ? 'QUIC' : 'Direct connection'}: failed (${miss.why}), ${ago(miss.at)}` +
        (miss.directMs !== undefined && miss.relayMs !== undefined ? `, direct ${Math.round(miss.directMs)} ms, relay ${Math.round(miss.relayMs)} ms` : '') +
        at(miss.routeAddress) +
        (addresses && miss.reason ? `: ${miss.reason}` : '')
    )
  if (view.engine) lines.push(...accessLines(view.engine.access, place))
  else lines.push(`It uses ${place.name}: ${view.inside}`)
  return lines.join('\n')
}

/**
 * The report for a bug report, which anyone can read: never an address, and never what the two are called, which is
 * often a person's name. The names go from the finished text, so no line can bring one back.
 */
export function publicReport(view: DeviceView, page: Reporter, now: number): string {
  const said = new Map<string, string>()
  const hide = (names: Array<string | undefined>, words: string) => {
    for (const name of names) if (name?.trim()) said.set(name.trim().toLowerCase(), words)
  }
  if (page.place.other) hide([page.place.name], HERE.name)
  hide([view.name, view.realName, view.row?.name, view.row?.realName], 'the other device')
  const report = connectionReport(view, page, { addresses: false, now })
  if (!said.size) return report
  const names = [...said.keys()].sort((a, b) => b.length - a.length).map((name) => name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))
  return report.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.join('|')})(?![\\p{L}\\p{N}])`, 'giu'), (name) => said.get(name.toLowerCase()) ?? 'the other device')
}
