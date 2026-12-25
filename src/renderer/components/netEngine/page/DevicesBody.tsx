import type { ComponentProps, ReactNode } from 'react'
import type { EditorAskView } from '../../../../shared/bridge/editorAsk'
import { useAppStore } from '../../../stores/appStore'
import type { DeviceAsk } from './asks'
import { runFix } from './Between'
import { DevicePills, type Pill } from './DevicePills'
import { viewTone, type DeviceView } from './deviceView'
import { issueItems } from './issueItems'
import { IssueList } from './IssueList'
import { usePage } from './pageApi'
import { AskView, PairView } from './PairView'
import { seenId, useKeptDevices } from './seenDevices'

/** The devices a page lists: the ones it has, and before them the ones that wait to be let in. */
export function devicePills(views: readonly DeviceView[], asks: readonly DeviceAsk[] = []): Pill[] {
  const asking = new Set(asks.map((ask) => ask.node))
  return [
    ...asks
      .filter((ask) => ask.kind !== 'access')
      .map((ask): Pill => ({
        node: ask.node,
        name: ask.name,
        phone: ask.phone,
        tone: ask.letting ? 'off' : 'ask',
        status: ask.letting ? 'being let in' : 'wants to use this computer',
        fromAccount: ask.kind === 'account'
      })),
    ...views.map((view): Pill => ({
      node: view.node,
      name: view.name,
      phone: view.phone,
      tone: viewTone(view, asking.has(view.node)),
      status: view.line.text,
      fromAccount: view.fromAccount
    }))
  ]
}

/** What is open on the page, and moving around it. */
interface Moving {
  selected?: string
  onShow: (node: string) => void
  /** The device whose Remove is open. */
  removing?: string
  onRemoving: (node: string | undefined) => void
  /** Only the devices with this in their name. */
  find?: string
}

/** What waits for this person's yes. */
interface Asking {
  asks: readonly DeviceAsk[]
  editorAsks: readonly EditorAskView[]
  answer: (ask: DeviceAsk, yes: boolean) => void
  answerEditor: (ask: EditorAskView, yes: boolean) => void
}

/**
 * The devices of one computer: what needs its owner, the devices by name, and the open one beside that computer. This
 * computer's own page and another computer's are both drawn by this, each from its `DeviceView`s; what can be done
 * there is the page's (`PageApi.can`).
 */
export function DevicesBody({
  views,
  asking,
  notices = true,
  selected,
  onShow,
  removing,
  onRemoving,
  find,
  extra,
  instead,
  card,
  children
}: Moving & {
  views: readonly DeviceView[]
  asking?: Asking
  /** What needs this person is listed: not where they can only look. */
  notices?: boolean
  /** What the cards of a device show besides. */
  extra?: (view: DeviceView) => Pick<ComponentProps<typeof PairView>, 'update' | 'record' | 'onRename' | 'onUndoSetup' | 'onWorksOnThreads' | 'note' | 'stale'>
  /** Takes the place of the devices: Add a device. */
  instead?: ReactNode
  /** Takes the place of the open device. */
  card?: ReactNode
  /** Between what needs this person and the devices. */
  children?: ReactNode
}) {
  const page = usePage()
  const seen = useKeptDevices(useAppStore((state) => state.profileId))
  const asks = asking?.asks ?? []
  // The pairing a device was opened by may since be kept under another one of the same device.
  const chosen = views.find((item) => item.node === selected || (selected && item.others.includes(selected)))
  const asked = asks.find((ask) => ask.node === selected)
  const node = chosen?.node ?? asked?.node ?? views[0]?.node ?? asks[0]?.node
  const now = Date.now()
  const items = notices
    ? issueItems({
        page,
        views,
        // The one that is open asks right there.
        asks: asks.filter((ask) => !!instead || ask.node !== node),
        editorAsks: (asking?.editorAsks ?? []).filter((ask) => ask.expiresAt > now),
        now,
        seen: {
          isKept: (item) => seen.isKept(seenId(item), item.lastSeenAt),
          keep: (item) => seen.keep(seenId(item))
        },
        open: onShow,
        answer: (ask, yes) => asking?.answer(ask, yes),
        answerEditor: (ask, yes) => asking?.answerEditor(ask, yes),
        fix: (item) => runFix(page, item)
      })
    : []
  const pills = devicePills(views, asks)
  const wanted = find?.trim().toLowerCase()
  const shown = wanted ? pills.filter((pill) => pill.name.toLowerCase().includes(wanted)) : pills
  const view = views.find((item) => item.node === node)
  const ask = asks.find((item) => item.node === node)
  return (
    <>
      <IssueList items={items} busy={page.busy} onOpen={onShow} />
      {children}
      {instead ?? (
        <>
          {pills.length > 0 && <DevicePills pills={shown} selected={node} onSelect={onShow} />}
          {card ??
            (view ? (
              <PairView
                view={view}
                ask={ask}
                removing={removing === view.node}
                onRemoving={(next) => onRemoving(next ? view.node : undefined)}
                {...extra?.(view)}
              />
            ) : (
              ask && <AskView key={ask.node} ask={ask} />
            ))}
        </>
      )}
    </>
  )
}
