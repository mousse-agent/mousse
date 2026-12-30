import { createContext, useContext, useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from 'react'
import { useStore } from 'zustand'
import type { ExtensionSummary } from '../../../shared/extensions/types'
import { qualifyId } from '../../../shared/threadRef'
import { Laptop, Monitor, Plus, ChevronDown } from '../../lib/icons'
import { isKnownComputer } from '../../lib/computers'
import { levelThere } from '../../lib/levelThere'
import type { Device } from '../../lib/netDevices'
import { extensionsOf, type ExtensionsManagement } from '../../stores/extensionsStore'
import { MenuButton } from '../changes/MenuButton'

/** Why another computer's extensions can't be read now, as a chip and a menu say it. */
type Away = 'offline' | 'needs update' | 'no access' | 'not connected'

/** One computer the Extensions page can show: this one (no `node`), or another one that lets this one do everything. */
export interface ExtensionComputer {
  node?: string
  name: string
  away?: Away
  /** Why, in a sentence, for the page of that computer. */
  reason?: string
  /** `process.platform` there. */
  platform?: string
}

export const THIS_COMPUTER: ExtensionComputer = { name: 'This computer' }

function awayOf(device: Device): Pick<ExtensionComputer, 'away' | 'reason'> {
  const { name, computerStatus: status, there } = device
  const level = there && levelThere(there)
  if (status?.kind === 'denied' || status?.kind === 'not_used' || (level !== undefined && level !== 'full'))
    return { away: 'no access', reason: `${name} no longer lets this computer manage it. Allow it there in Settings, Devices.` }
  if (status?.kind === 'update')
    return { away: 'needs update', reason: status.side === 'here' ? `Update Mousse on this computer to manage the extensions of ${name}.` : `${name} needs an update before its extensions can be managed from here.` }
  if (status ? status.kind === 'online' : device.state === 'open') return {}
  return { away: 'offline', reason: `${name} is offline. Its extensions show here once it is connected.` }
}

/**
 * This computer first, then each other one it has Full control of. The one the page shows stays, with why, when that
 * ended or it is gone: the page never turns into another computer's by itself.
 */
export function extensionComputers(devices: readonly Device[], shown: Pick<ExtensionComputer, 'node' | 'name'> = THIS_COMPUTER): ExtensionComputer[] {
  const listed = devices.filter(isKnownComputer).map((device): ExtensionComputer => ({
    node: device.node, name: device.name, ...(device.platform ? { platform: device.platform } : {}), ...awayOf(device)
  }))
  const gone: ExtensionComputer[] = shown.node && !listed.some(({ node }) => node === shown.node)
    ? [{ ...shown, away: 'not connected', reason: `${shown.name} is no longer connected. Choose another computer.` }] : []
  return [THIS_COMPUTER, ...listed.filter(({ node, away }) => away !== 'no access' || node === shown.node), ...gone]
}

interface Shown {
  computer: ExtensionComputer
  /** Every computer the page can show; only this one when there is no other. */
  computers: readonly ExtensionComputer[]
}
const ShownComputer = createContext<Shown>({ computer: THIS_COMPUTER, computers: [THIS_COMPUTER] })
export const ShownComputerProvider = ShownComputer.Provider

export function useShownComputer() {
  const { computer, computers } = useContext(ShownComputer)
  const place = placeOf(computer)
  return {
    computer,
    computers,
    /** "this computer", or its name. */
    place,
    /** Whether a dialog has to say which computer it is about. */
    several: computers.length > 1
  }
}

export const placeOf = ({ node, name }: ExtensionComputer): string => (node ? name : 'this computer')

/** Reads the extensions of the computer the page shows. */
export const useComputerExtensions = <T,>(selector: (state: ExtensionsManagement) => T): T =>
  useStore(extensionsOf(useContext(ShownComputer).computer.node), selector)

/** How this window names a bot of the shown computer. */
export function useShownBotId(): (botId: string) => string {
  const { node } = useContext(ShownComputer).computer
  return (botId) => (node ? qualifyId(node, botId) : botId)
}

/** Reads what each other computer has as it comes within reach, and draws again when one of them changes. */
export function useEveryComputer(computers: readonly ExtensionComputer[]): void {
  const [, drawAgain] = useReducer((count: number) => count + 1, 0)
  const read = useRef(new Set<string>())
  const reachable = computers.flatMap(({ node, away }) => (node && !away ? [node] : []))
  const nodes = reachable.join(' ')
  useEffect(() => {
    const now = nodes ? nodes.split(' ') : []
    for (const node of now) if (!read.current.has(node)) void extensionsOf(node).getState().refresh()
    read.current = new Set(now)
    const ends = now.map((node) => extensionsOf(node).subscribe(drawAgain))
    return () => { for (const end of ends) end() }
  }, [nodes])
}

/** The extension as `computer` has it, as last read. */
export const installedOn = ({ node }: ExtensionComputer, extensionId: string): ExtensionSummary | undefined =>
  extensionsOf(node).getState().installed.find((summary) => summary.record.extensionId === extensionId)

/** Whether a computer is not known to have it. */
export const missingSomewhere = (computers: readonly ExtensionComputer[], extensionId: string): boolean => computers.some((each) => !installedOn(each, extensionId))

const ComputerIcon = ({ computer }: { computer: ExtensionComputer }) => (computer.node ? <Monitor size={14} aria-hidden="true" /> : <Laptop size={14} aria-hidden="true" />)

/** Whose extensions the page shows, over the lists: one row that scrolls sideways. `scroll` keeps its place between computers. */
export function ComputerChips({ onShow, scroll }: { onShow: (computer: ExtensionComputer) => void; scroll: RefObject<number> }) {
  const { computer, computers, several } = useShownComputer()
  const row = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (row.current) row.current.scrollLeft = scroll.current }, [scroll])
  if (!several) return null
  return <div ref={row} className="extension-computers" role="group" aria-label="Manage extensions on" onScroll={(event) => { scroll.current = event.currentTarget.scrollLeft }}>
    {computers.map((each) => <button key={each.node ?? ''} type="button" className={`extension-computer${each.node === computer.node ? ' on' : ''}`} data-computer={each.node ?? 'this'}
      aria-pressed={each.node === computer.node} disabled={each.away !== undefined && each.node !== computer.node} title={each.reason ?? each.name} onClick={() => onShow(each)}>
      <ComputerIcon computer={each} /><span>{each.away ? `${each.name} (${each.away})` : each.name}</span>
    </button>)}
  </div>
}

/** What the menu says of an extension on a computer, when there is something to say. */
function noteOf(computer: ExtensionComputer, summary: ExtensionSummary | undefined): string | undefined {
  if (computer.away) return computer.away
  if (!summary) return 'Not installed'
  if (summary.record.status === 'disabled') return 'Off'
  if (summary.missingSettings.length > 0) return 'Not set up'
  if (summary.record.status === 'failed' || summary.accounts.some((account) => account.status === 'needs_sign_in')) return 'Stopped working'
  return undefined
}

/** Which computer's copy an extension's page shows, beside its tabs: the computers that have it, then a way to add more. */
export function ComputerMenu({ extensionId, onShow, onInstallElsewhere }: {
  extensionId: string
  onShow: (computer: ExtensionComputer) => void
  /** Absent for one that came from a file. */
  onInstallElsewhere?: () => void
}) {
  const { computer, computers, several } = useShownComputer()
  if (!several) return null
  const having = computers.filter((each) => each.node === computer.node || installedOn(each, extensionId))
  const addTo = missingSomewhere(computers, extensionId) ? onInstallElsewhere : undefined
  return <div className="extension-on">
    <span>on</span>
    <MenuButton label={`Computer: ${computer.name}`} title={computer.name} className="ui-select extension-on-computer" compact single items={[
      ...having.map((each, index) => ({
        label: each.name, title: each.name, icon: each.node ? Monitor : Laptop, hint: noteOf(each, installedOn(each, extensionId)), checked: each.node === computer.node,
        disabled: each.away !== undefined && each.node !== computer.node, lineAfter: addTo !== undefined && index === having.length - 1, onSelect: () => onShow(each)
      })),
      ...(addTo ? [{ label: 'Install on other computers…', icon: Plus, onSelect: addTo }] : [])
    ]}>
      <ComputerIcon computer={computer} /><span className="ui-select-value">{computer.name}</span><ChevronDown size={14} className="ui-select-chevron" aria-hidden="true" />
    </MenuButton>
  </div>
}
