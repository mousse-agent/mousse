import type { ComponentProps, ReactNode } from 'react'
import type { PeopleView, PersonDevice } from '../../../../shared/people'
import { deviceOf, personOf, WAITS } from '../../../lib/people'
import { useAppStore } from '../../../stores/appStore'
import { runFix } from './Between'
import { viewTone, type DeviceView } from './deviceView'
import { issueItems } from './issueItems'
import { IssueList } from './IssueList'
import { usePage } from './pageApi'
import { PairView } from './PairView'
import { LostDevices, PeopleList, WhoseAreThese, type Opened, type PillState } from './People'
import { seenId, useKeptDevices } from './seenDevices'

/** With fewer devices than this the first one is open: there is room for it, and nothing to look for. */
const FEW = 5

const ids = (view: DeviceView) => [view.node, ...view.others]

/** Every device of a page. `lost`: the ones its people don't have, which show all the same. */
export function pageDevices(people: PeopleView | undefined, views: readonly DeviceView[]): { all: PersonDevice[]; lost: PersonDevice[] } {
  const lost = views
    .filter((view) => !deviceOf(people, ids(view)))
    .map(({ node, name, phone, online }): PersonDevice => ({ device: node, name, kind: phone ? 'phone' : 'computer', direction: 'both', online }))
  return { all: [...(people ? [...people.people.flatMap((person) => person.devices), ...people.unplaced] : []), ...lost], lost }
}

/**
 * The devices of one computer: what needs its owner, then its people with their devices, and what is open under its row:
 * a person with what they may do there, or a device face to face with that computer. This computer's own page and another
 * computer's are both drawn by this; what can be done there is the page's (`PageApi`).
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
  /** What was opened, or closed again (null); undefined until something was. */
  chosen: Opened | null | undefined
  onChoose: (chosen: Opened | null) => void
  /** The device whose Remove is open. */
  removing?: string
  onRemoving: (node: string | undefined) => void
  /** Only the people and devices with this in their name. */
  find: string
  /** What the cards of a device show besides. */
  extra?: (view: DeviceView) => Pick<ComponentProps<typeof PairView>, 'update' | 'record' | 'onRename' | 'onUndoSetup'>
  /** The last answer of a computer that can't be reached now. */
  stale?: boolean
  /** Takes the place of the people and devices: Add a device. */
  instead?: ReactNode
  /** Between what needs this person and the devices. */
  children?: ReactNode
}) {
  const page = usePage()
  const { people } = page
  const seen = useKeptDevices(useAppStore((state) => state.profileId))
  const { all, lost } = pageDevices(people, views)
  const viewOf = (id: string) => views.find((view) => ids(view).includes(id))
  const open = (next: Opened | null) => {
    onRemoving(undefined)
    onChoose(next)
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
        open: (device) => open({ device }),
        fix: (view) => runFix(page, view)
      })
    : []

  const pill = ({ device, online, removing: leaving, waits }: PersonDevice): PillState => {
    if (waits) return { tone: 'warn', status: WAITS }
    const view = viewOf(device)
    if (view) return { tone: viewTone(view, !!asking?.has(view.node)), status: view.line.text }
    return leaving ? { tone: 'warn', status: 'Not removed yet' } : { tone: online ? 'ok' : 'off', status: online ? 'Connected' : 'Offline' }
  }
  const wanted = find.trim().toLowerCase()
  const has = (name: string) => name.toLowerCase().includes(wanted)
  const rows = (people?.people ?? [])
    .map((person) => (!wanted || has(person.name) ? person : { ...person, devices: person.devices.filter(({ name }) => has(name)) }))
    .filter((person) => person.devices.length > 0)
  // The pairing a device was opened by may since be kept under another one of the same device.
  const same = chosen && 'device' in chosen ? [chosen.device, ...views.filter((view) => ids(view).includes(chosen.device)).flatMap(ids)] : []
  const device = chosen === null ? undefined : (all.find((item) => same.includes(item.device)) ?? (all.length < FEW ? all[0] : undefined))
  const opened: Opened | undefined = chosen && 'person' in chosen ? chosen : device && { device: device.device }
  const view = opened && 'device' in opened ? viewOf(opened.device) : undefined
  const duo = view && (
    <PairView
      key="duo"
      view={view}
      person={personOf(people, ids(view))}
      removing={removing === view.node}
      onRemoving={(next) => onRemoving(next ? view.node : undefined)}
      stale={stale}
      {...extra?.(view)}
    />
  )
  const list = { opened, onOpen: (next: Opened | undefined) => open(next ?? null), pill }
  const among = (devices: readonly PersonDevice[] | undefined) => !!opened && 'device' in opened && !!devices?.some((item) => item.device === opened.device)
  const unplaced = among(people?.unplaced)
  return (
    <>
      <IssueList items={items} busy={page.busy} onOpen={(node) => open({ device: node })} />
      {children}
      {instead ?? (
        <>
          <WhoseAreThese {...list} duo={unplaced && duo} />
          {rows.length > 0 && <PeopleList people={rows} {...list} duo={!unplaced && duo} />}
          {lost.length > 0 && <LostDevices devices={lost} {...list} />}
          {among(lost) && duo}
        </>
      )}
    </>
  )
}
