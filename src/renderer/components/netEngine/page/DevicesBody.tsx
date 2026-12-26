import type { ComponentProps, ReactNode } from 'react'
import type { AccessView } from '../../../../shared/access'
import { levelWords, rowOf } from '../../../lib/access'
import { useAppStore } from '../../../stores/appStore'
import { runFix } from './Between'
import { DeviceRows, type ListedDevice, type PillState } from './DeviceRows'
import { viewTone, type DeviceView } from './deviceView'
import { issueItems } from './issueItems'
import { IssueList } from './IssueList'
import { usePage } from './pageApi'
import { PairView } from './PairView'
import { seenId, useKeptDevices } from './seenDevices'

const ids = (view: DeviceView) => [view.node, ...view.others]
type Listed = { item: ListedDevice; view?: DeviceView }
/** With networking off nothing is known of its connection, and the list of modes says it. */
const onAccount = ({ item, view }: Listed): boolean => !!item.onAccount || !!view?.onAccount

/** Every device of a page, in the order of `views`, the ones on the Mousse ID first. One the list of modes doesn't have shows all the same. */
export function pageDevices(access: AccessView | undefined, views: readonly DeviceView[]): Listed[] {
  const viewed = views.map((view) => ({
    item: rowOf(access, ids(view)) ?? { device: view.node, name: view.name, kind: view.phone ? ('phone' as const) : ('computer' as const), online: view.online },
    view
  }))
  const rest = (access?.devices ?? []).filter((row) => !viewed.some(({ item }) => item === row)).map((item) => ({ item, view: undefined }))
  return [...viewed, ...rest].sort((a, b) => Number(onAccount(b)) - Number(onAccount(a)))
}

/**
 * The devices of one computer: what needs somebody there, its devices, and the one that is open face to face with that
 * computer. It stands under the whole list, so going from one device to another moves nothing above it. This computer's
 * own page and another computer's are both drawn by this; what can be done there is the page's (`PageApi`).
 */
export function DevicesBody({
  views,
  asking,
  notices,
  chosen,
  onChoose,
  removing,
  onRemoving,
  find,
  extra,
  stale,
  instead,
  children
}: {
  views: readonly DeviceView[]
  /** The devices that wait for this person's yes. */
  asking?: ReadonlySet<string>
  /** What needs this person is listed. */
  notices: boolean
  /** What was opened. Some device always is: the first, until another was picked. */
  chosen?: string
  onChoose: (device: string) => void
  /** The device whose Remove is open. */
  removing?: string
  onRemoving: (node: string | undefined) => void
  /** Only the devices with this in their name. */
  find: string
  /** What the cards of a device show besides. */
  extra?: (view: DeviceView) => Pick<ComponentProps<typeof PairView>, 'update' | 'record' | 'onRename' | 'onUndoSetup'>
  /** The last answer of a computer that can't be reached now. */
  stale?: boolean
  /** Takes the place of the devices: Add a device. */
  instead?: ReactNode
  /** Between what needs this person and the devices. */
  children?: ReactNode
}) {
  const page = usePage()
  const { access } = page
  const seen = useKeptDevices(useAppStore((state) => state.profileId))
  const all = pageDevices(access, views)
  const open = (device: string) => {
    onRemoving(undefined)
    onChoose(device)
  }
  const items = notices
    ? issueItems({
        page,
        views,
        now: Date.now(),
        seen: {
          isKept: (view) => seen.isKept(seenId(view), view.lastSeenAt),
          keep: (view) => seen.keep(seenId(view))
        },
        open,
        fix: (view) => runFix(page, view)
      })
    : []

  const pill = (item: ListedDevice): PillState => {
    const { device, online, level, projects = null, direction, fresh } = item
    const view = all.find((one) => one.item === item)?.view
    // One that only is used from here has nothing to be asked about.
    const asks = (!!fresh && direction !== 'out') || !!asking?.has(view?.node ?? device)
    const state: PillState = view
      ? { tone: viewTone(view, asks), status: view.line.text }
      : item.removing
        ? { tone: 'warn', status: 'Not removed yet' }
        : { tone: asks ? 'ask' : online ? 'ok' : 'off', status: online ? 'Connected' : 'Offline' }
    const mode = fresh ? 'Off until you pick what it may do' : level && levelWords({ level, projects }, access?.tickable ?? [])
    return { ...state, status: [state.status, mode].filter(Boolean).join('. ') }
  }
  const wanted = find.trim().toLowerCase()
  const shown = all.filter(({ item }) => item.name.toLowerCase().includes(wanted))
  // The pairing a device was opened by may since be kept under another one of the same device.
  const opened = all.find(({ item, view }) => chosen !== undefined && (item.device === chosen || (view && ids(view).includes(chosen)))) ?? all[0]
  const view = opened?.view
  return (
    <>
      <IssueList items={items} busy={page.busy} onOpen={open} />
      {children}
      {instead ?? (
        <>
          <DeviceRows
            account={shown.filter(onAccount).map(({ item }) => item)}
            others={shown.filter((one) => !onAccount(one)).map(({ item }) => item)}
            opened={opened?.item.device}
            onOpen={open}
            pill={pill}
          />
          {view && (
            <PairView
              view={view}
              row={rowOf(access, ids(view))}
              removing={removing === view.node}
              onRemoving={(next) => onRemoving(next ? view.node : undefined)}
              stale={stale}
              {...extra?.(view)}
            />
          )}
        </>
      )}
    </>
  )
}
