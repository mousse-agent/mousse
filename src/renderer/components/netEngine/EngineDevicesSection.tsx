import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { plusLinked, type NetEngineRemoval, type NetEngineStatus, type NetEngineWay } from '../../../shared/netEngine/local'
import type { SshRecordView } from '../../../shared/net/local'
import { refreshComputers, useComputers } from '../../lib/computers'
import { canWorkOnThreads, sshRecordFor, workOnThreadsDisclosure, WORKS_ON_THREADS, type Device } from '../../lib/netDevices'
import { openSettingsSection, takePendingAddDevice, takePendingDevice } from '../../lib/settingsNavigation'
import { useAppStore } from '../../stores/appStore'
import { useEditorAskStore } from '../../stores/editorAskStore'
import { useUpdateStore } from '../../stores/updateStore'
import { UndoSetupDialog } from '../devices/SshRecordDialogs'
import { Modal } from '../ui/Modal'
import { CodeEntry } from './SendLinkParts'
import { saveDeviceNickname } from './DeviceNickname'
import { EnginePlusGroup, EnginePlusOffGroup, PlusSignInError } from './EnginePlusGroup'
import { legacyOn, useLegacyNet } from './legacyRows'
import { takeOfferedPairLink, useOfferedPairLink } from './PairLinkHost'
import { hostLabel } from './plusRows'
import { useEngineStatus } from './useEngineStatus'
import { plusWhenOn } from './usePlusAccount'
import { AddDevice } from './page/AddDevice'
import { DEFAULT_ANSWER, deviceAsks, type DeviceAsk } from './page/asks'
import { runFix } from './page/Between'
import { DevicePills, type Pill } from './page/DevicePills'
import { DevicesHead, FIND_FROM } from './page/DevicesHead'
import { viewTone, type DeviceView } from './page/deviceView'
import { sendAnswer } from './page/HereCard'
import { issueItems } from './page/issueItems'
import { IssueList } from './page/IssueList'
import { followMoves } from './page/moves'
import { OldNetworking } from './page/OldNetworking'
import { OpenLinks } from './page/OpenLinks'
import { PageProvider, type PageApi } from './page/pageApi'
import { AskView, PairView } from './page/PairView'
import { RemoveCard } from './page/RemoveCard'
import { seenId, useSeenDevices } from './page/seenDevices'
import { useDeviceUpdates } from './page/useDeviceUpdates'
import { useDeviceViews } from './page/useDeviceViews'
import { RunningDialog } from './page/RunningDialog'
import { usePageRequests } from './page/usePageRequests'
import { endOnlyShown } from './page/useShownInvite'
import '../../styles/devices.css'
import './engine.css'
import './page/devices-page.css'

const NOT_IN_BUILD = 'Networking isn’t in this build.'

/** What the page says while networking is not simply on. */
function helperLine(status: NetEngineStatus): string | undefined {
  if (status.paused) return status.paused
  if (status.helper.state === 'not_in_build') return NOT_IN_BUILD
  if (status.helper.text) return status.helper.text
  if (status.enabled && (status.helper.state === 'starting' || status.helper.state === 'restarting')) return 'Starting…'
  return undefined
}

/** A removal another computer hasn't carried out yet, as one quiet line. Finished ones say nothing. */
function removalLine(item: NetEngineRemoval): string | undefined {
  const name = item.name || 'A device you removed'
  const host = hostLabel(item)
  // It refused, or has paired with the device again since: either way the device still gets in there.
  if (item.state === 'done') return item.result === 'applied' ? undefined : `${host} still lets ${name} in. Remove it there.`
  if (item.state === 'expired') return `${host} couldn’t be reached to remove ${name}. Remove it there.`
  return `${host} drops ${name} when it’s next online.`
}

const PLATFORM: Record<string, string> = { darwin: 'Mac', win32: 'Windows', linux: 'Linux' }

/**
 * Settings → Devices: this computer and one device face to face, what each may do on the other, and how they connect.
 * One entry per device, whatever pairings with it are stored; what needs the owner is listed above everything.
 */
export function EngineDevicesSection({ computerMenu }: { computerMenu?: ReactNode } = {}) {
  const { status, read } = useEngineStatus()
  const legacy = useLegacyNet()
  const v1On = legacyOn(legacy.status)
  const v1Ready = v1On && !!legacy.status?.self && legacy.status.keystore === 'unlocked'
  const { devices: nodes, listed } = useComputers(!!status?.on || v1Ready)
  const current = useUpdateStore((state) => state.currentVersion) || undefined
  const profile = useAppStore((state) => state.profileId)
  const reloadLegacy = legacy.reload
  const reload = useCallback(() => {
    read()
    void refreshComputers()
    void reloadLegacy().catch(() => undefined)
  }, [read, reloadLegacy])
  const { views, held } = useDeviceViews({ status, legacy, nodes, listed, current })
  const { asking, error, ...requests } = usePageRequests(reload, (node) => views.find((view) => view.node === node)?.name ?? 'This device')
  const { act, busy } = requests

  const asks = useMemo(() => deviceAsks(status), [status])
  const editorAsks = useEditorAskStore((state) => state.asks)
  const answerEditor = useEditorAskStore((state) => state.answer)
  const [selected, setSelected] = useState<string>()
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<string>()
  const [find, setFind] = useState('')
  const [undoing, setUndoing] = useState<{ record: SshRecordView; name: string }>()
  const [granting, setGranting] = useState<Device>()
  const root = useRef<HTMLDivElement>(null)
  const drawn = !!status || !!legacy.status
  useLayoutEffect(() => (drawn && root.current ? followMoves(root.current) : undefined), [drawn])

  // A `mousse://pair` link that opened Mousse opens Add a device with it.
  const offered = useOfferedPairLink()
  const [link, setLink] = useState<string>()
  useEffect(() => {
    if (!offered || !status) return
    const taken = takeOfferedPairLink()
    if (taken) {
      setLink(taken)
      setAdding(true)
    }
  }, [offered, status])

  // A device, or Add a device, asked for from elsewhere in the app.
  const [way, setWay] = useState<NetEngineWay>()
  useEffect(() => {
    const add = () => {
      const pending = takePendingAddDevice()
      if (!pending) return
      setWay(pending.way)
      setAdding(true)
    }
    const pick = () => {
      const node = takePendingDevice()
      if (!node) return
      setSelected(node)
      setAdding(false)
      setRemoving(undefined)
    }
    pick()
    add()
    window.addEventListener('mousse:settings-device', pick)
    window.addEventListener('mousse:settings-add-device', add)
    return () => {
      window.removeEventListener('mousse:settings-device', pick)
      window.removeEventListener('mousse:settings-add-device', add)
    }
  }, [])

  const show = useCallback((node: string) => {
    setSelected(node)
    setAdding(false)
    setLink(undefined)
    setWay(undefined)
    setRemoving(undefined)
  }, [])

  // While something is being added or let in, whatever comes next is what this person is waiting for: it opens.
  const before = useRef<ReadonlySet<string> | undefined>(undefined)
  const here = useMemo(() => [...asks.map((ask) => ask.node), ...views.map((view) => view.node)], [asks, views])
  const follow = useCallback(() => {
    before.current = new Set(here)
  }, [here])
  useEffect(() => {
    const next = before.current && here.find((node) => !before.current!.has(node))
    if (!next) return
    before.current = adding ? new Set(here) : undefined
    show(next)
  }, [here, adding, show])

  // A device came in and Add a device closed: what it showed and nobody took is not left open.
  const addShown = !!status?.on && (adding || !here.length)
  const beforeAdd = useRef<ReadonlySet<string> | undefined>(undefined)
  useEffect(() => {
    if (!status) return
    if (addShown) {
      beforeAdd.current ??= new Set(views.map((view) => view.node))
      return
    }
    if (!beforeAdd.current || !views.some((view) => !beforeAdd.current!.has(view.node))) return
    beforeAdd.current = undefined
    endOnlyShown(status, new Set(asks.map((ask) => ask.invitation)))
  }, [addShown, status, views, asks])

  const seen = useSeenDevices(
    profile,
    useMemo(() => views.map(seenId), [views]),
    !!status?.on
  )
  const updates = useDeviceUpdates(nodes, current, reload)
  const cutOff = (status?.devices ?? [])
    .filter((device) => device.needsUpdate)
    .map((device) => device.node)
    .join(' ')
  const cut = updates.cut
  useEffect(() => {
    if (cutOff) cut(new Set(cutOff.split(' ')))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cutOff])

  const on = !!status?.enabled || v1On
  const notInBuild = !status || status.helper.state === 'not_in_build'
  const openAdd = useCallback(() => {
    follow()
    setRemoving(undefined)
    setAdding(true)
  }, [follow])

  const page: PageApi = {
    status,
    current,
    platform: PLATFORM[window.mousse?.platform ?? ''] ?? '',
    ...requests,
    pair: openAdd,
    remove: (node) => {
      setAdding(false)
      setSelected(node)
      setRemoving(node)
    },
    thisComputer: (anchor) => openSettingsSection('this-computer', anchor),
    reload
  }
  if (!status && !legacy.status) return null

  const answer = (ask: DeviceAsk, yes: boolean) => {
    if (yes) follow()
    void sendAnswer(page, ask, yes && DEFAULT_ANSWER)
  }
  const fix = (view: DeviceView) => runFix(page, view)
  // The pairing a device was opened by may since be kept under another one of the same device.
  const chosen = views.find((view) => view.node === selected || (selected && view.others.includes(selected)))
  const asked = asks.find((ask) => ask.node === selected)
  const node = chosen?.node ?? asked?.node ?? views[0]?.node ?? asks[0]?.node
  const open = adding ? undefined : node
  const items = issueItems({
    page,
    views,
    // The one that is open asks right there.
    asks: asks.filter((ask) => ask.node !== open),
    editorAsks: editorAsks.filter((ask) => ask.expiresAt > Date.now()),
    now: Date.now(),
    seen: {
      isKnown: (view) => seen.isKnown(seenId(view)),
      know: (view) => seen.know(seenId(view)),
      isKept: (view) => seen.isKept(seenId(view), view.lastSeenAt),
      keep: (view) => seen.keep(seenId(view))
    },
    open: show,
    answer,
    answerEditor: (ask, yes) => void answerEditor(ask.node, yes).then(reload),
    fix
  })

  const askOf = new Map(asks.map((ask) => [ask.node, ask]))
  const pills: Pill[] = [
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
      tone: viewTone(view, askOf.has(view.node)),
      status: view.line.text,
      fromAccount: view.fromAccount
    }))
  ]
  const wanted = find.trim().toLowerCase()
  const shown = wanted ? pills.filter((pill) => pill.name.toLowerCase().includes(wanted)) : pills
  const view = views.find((item) => item.node === node)
  const ask = node ? askOf.get(node) : undefined
  // One that waits for a yes on the old networking has no page of its own to remove it on.
  const heldRemoval = removing ? held.find((item) => item.node === removing) : undefined
  const addPage = on && !notInBuild && !!status?.on && (adding || pills.length === 0)
  // Before the first device, Add a device is the page's body, and what needs the owner, their Mousse ID and a phone they
  // turned away stay around it (signed out, Add a device shows Sign in itself). Opened by the button, it is the whole page.
  const addOnly = addPage && pills.length > 0
  const removals = (status?.on ? (status.removals ?? []) : []).flatMap((item) => {
    const line = removalLine(item)
    return line ? [{ key: `${item.host}-${item.removed}`, line }] : []
  })
  const codeJoin = status?.joins?.find((join) => join.needsCode && join.node)
  const waitsForCode = codeJoin && { join: codeJoin, name: status?.devices.find((device) => device.node === codeJoin.node)?.name }
  const blocked = status?.on ? (status.account?.phones ?? []).filter((phone) => phone.blocked) : []
  const line = status && helperLine(status)
  const rename = async (target: string, name: string | undefined) => {
    await saveDeviceNickname(target, name)
    reload()
  }
  const record = view && (view.legacy ? sshRecordFor(view.legacy, legacy.ssh) : undefined)
  const keepsList = !!legacy.status?.self?.isAuthority

  return (
    <PageProvider value={page}>
      <div ref={root} className="dp" data-settings-anchor="devices-list">
        <DevicesHead
          computerMenu={computerMenu}
          find={pills.length >= FIND_FROM && !addPage ? { text: find, onText: setFind } : undefined}
          onAdd={on && !notInBuild && !addPage ? openAdd : undefined}
          addDisabled={!status?.on}
        />
        {line && (
          <p className="dp-note" role="status">
            {line}
          </p>
        )}
        {error && (
          <p role="alert" className="chat-error dp-note">
            {error}
          </p>
        )}
        {!addOnly && <IssueList items={items} busy={busy} onOpen={show} />}
        <OldNetworking legacy={legacy} onUndo={(found, name) => setUndoing({ record: found, name })} />
        {addOnly || (addPage && !plusLinked(status?.plus)) ? null : status?.on && status.plus?.configured ? (
          <EnginePlusGroup status={status} read={read} />
        ) : (
          plusWhenOn(status) && <EnginePlusOffGroup read={read} />
        )}
        <PlusSignInError />
        {!on && !notInBuild && (
          <section className="dp-off">
            <b>Networking is off</b>
            <p className="dp-muted">Nothing can reach this computer, and it can’t use other devices. Devices you paired stay saved.</p>
            <button type="button" className="settings-btn ui-btn-primary" disabled={busy} onClick={() => void act('netEngine.enable', {})}>
              Turn on
            </button>
          </section>
        )}
        {addPage ? (
          <AddDevice
            status={status!}
            first={pills.length === 0}
            initialLink={link}
            initialWay={way}
            signIn={status!.plus?.configured ? <EnginePlusGroup status={status!} read={read} /> : undefined}
            onBack={() => {
              before.current = undefined
              setAdding(false)
              setLink(undefined)
              setWay(undefined)
            }}
          />
        ) : (
          <>
            {pills.length > 0 && <DevicePills pills={shown} selected={node} onSelect={show} />}
            {heldRemoval ? (
              <RemoveCard key={heldRemoval.node} view={heldRemoval} onClose={() => setRemoving(undefined)} />
            ) : view ? (
              <PairView
                view={view}
                ask={ask}
                update={updates.updateOf(view, record)}
                record={record}
                removing={removing === view.node}
                onRemoving={(next) => setRemoving(next ? view.node : undefined)}
                onRename={rename}
                onUndoSetup={(found) => setUndoing({ record: found, name: view.name })}
                onWorksOnThreads={
                  view.legacy && keepsList && canWorkOnThreads(view.legacy)
                    ? (next) =>
                        next
                          ? setGranting(view.legacy)
                          : void act('bridge.setCaps', { node: view.node, caps: view.legacy!.caps.filter((cap) => cap !== WORKS_ON_THREADS) })
                    : undefined
                }
              />
            ) : (
              ask && <AskView key={ask.node} ask={ask} />
            )}
          </>
        )}
        {status && <OpenLinks status={status} oneShown={addPage} />}
        {!addOnly &&
          blocked.map((phone) => (
            <p key={phone.id} className="dp-note">
              <span>You didn’t let {phone.name || 'a phone'} in.</span>
              <button type="button" className="dp-text" disabled={busy} onClick={() => void act('netEngine.account.unblock', { id: phone.id })}>
                Let it ask again
              </button>
            </p>
          ))}
        {!addOnly &&
          removals.map((item) => (
            <p key={item.key} className="dp-note">
              {item.line}
            </p>
          ))}
      </div>

      {/* A pairing over a sent link that goes on after a restart asks for its code here. */}
      {waitsForCode && !addPage && (
        <Modal open title={waitsForCode.name ? `Pair with ${waitsForCode.name}` : 'Finish pairing'} onClose={() => undefined}>
          <CodeEntry join={waitsForCode.join} />
        </Modal>
      )}
      {updates.dialogs}
      {asking && <RunningDialog ask={asking} />}
      {undoing && (
        <UndoSetupDialog record={undoing.record} name={undoing.name} onClose={() => setUndoing(undefined)} onDone={reload} />
      )}
      {granting && (
        <Modal
          open
          title={`Let ${granting.name} work on threads here?`}
          onClose={() => setGranting(undefined)}
          footer={
            <button
              type="button"
              className="settings-btn ui-btn-primary"
              disabled={busy}
              onClick={() => {
                const device = granting
                setGranting(undefined)
                void act('bridge.setCaps', { node: device.node, caps: [...device.caps, WORKS_ON_THREADS] })
              }}
            >
              Turn on
            </button>
          }
        >
          <div className="devices-dialog">
            <p>{workOnThreadsDisclosure(granting.name, granting.policy?.maxPermissionMode)}</p>
          </div>
        </Modal>
      )}
    </PageProvider>
  )
}
