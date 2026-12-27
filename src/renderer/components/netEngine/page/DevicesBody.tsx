import type { ComponentProps, ReactNode } from 'react'
import type { PeopleView, PersonDevice } from '../../../../shared/people'
import { deviceOf, personOf } from '../../../lib/people'
import { useAppStore } from '../../../stores/appStore'
import { runFix } from './Between'
import { viewTone, type DeviceView } from './deviceView'
import { issueItems } from './issueItems'
import { IssueList } from './IssueList'
import { usePage } from './pageApi'
import { PairView } from './PairView'
import { LostDevices, PeopleList, WhoseAreThese, type Opened, type PillState } from './People'
import { seenId, useKeptDevices } from './seenDevices'

const ids = (view: DeviceView) => [view.node, ...view.others]

/** Every device of a page, each person's in the order of `views`. `lost`: the ones its people don't have, which show all the same. */
export function pageDevices(people: PeopleView | undefined, views: readonly DeviceView[]) {
  const place = ({ device }: PersonDevice) => (views.findIndex((view) => ids(view).includes(device)) + 1 || views.length + 1)
  const persons = (people?.people ?? []).map((person) => ({ ...person, devices: [...person.devices].sort((a, b) => place(a) - place(b)) }))
  const lost = views
    .filter((view) => !deviceOf(people, ids(view)))
    .map(({ node, name, phone, online }): PersonDevice => ({ device: node, name, kind: phone ? 'phone' : 'computer', direction: 'both', online }))
  return { persons, all: [...persons.flatMap((person) => person.devices), ...(people?.unplaced ?? []), ...lost], lost }
}

/**
 * The devices of one computer: what needs its owner, its people with their devices, and the device that is open face to
 * face with that computer. It stands under the whole list, so going from one device to another moves nothing above it. This
 * computer's own page and another computer's are both drawn by this; what can be done there is the page's (`PageApi`).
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
  chosen: Opened
  onChoose: (chosen: Opened) => void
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
  const { persons, all, lost } = pageDevices(people, views)
  const viewOf = (id: string) => views.find((view) => ids(view).includes(id))
  const open = (next: Opened) => {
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

  const pill = ({ device, online, removing: leaving }: PersonDevice): PillState => {
    const view = viewOf(device)
    if (view) return { tone: viewTone(view, !!asking?.has(view.node)), status: view.line.text }
    return leaving ? { tone: 'warn', status: 'Not removed yet' } : { tone: online ? 'ok' : 'off', status: online ? 'Connected' : 'Offline' }
  }
  const wanted = find.trim().toLowerCase()
  const has = (name: string) => name.toLowerCase().includes(wanted)
  const rows = persons
    .map((person) => (!wanted || has(person.name) ? person : { ...person, devices: person.devices.filter(({ name }) => has(name)) }))
    .filter((person) => person.devices.length > 0)
  // The pairing a device was opened by may since be kept under another one of the same device.
  const same = chosen.device === undefined ? [] : [chosen.device, ...views.filter((view) => ids(view).includes(chosen.device!)).flatMap(ids)]
  const device = (all.find((item) => same.includes(item.device)) ?? all[0])?.device
  const view = device === undefined ? undefined : viewOf(device)
  const list = { opened: { ...chosen, device }, onOpen: open, pill, onAccount: ({ device }: PersonDevice) => !!viewOf(device)?.onAccount }
  return (
    <>
      <IssueList items={items} busy={page.busy} onOpen={(node) => open({ device: node })} />
      {children}
      {instead ?? (
        <>
          <WhoseAreThese {...list} />
          {rows.length > 0 && <PeopleList people={rows} {...list} />}
          {lost.length > 0 && <LostDevices devices={lost} {...list} />}
          {view && (
            <PairView
              view={view}
              person={personOf(people, ids(view))}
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
