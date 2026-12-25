import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { PersonDevice } from '../../../shared/people'
import { plusLinked, type NetEngineRemoval, type NetEngineStatus, type NetEngineWay } from '../../../shared/netEngine/local'
import type { SshRecordView } from '../../../shared/net/local'
import { refreshComputers, useComputers } from '../../lib/computers'
import { heldDevices, sshRecordFor } from '../../lib/netDevices'
import { deviceOf, personOf, usePeople } from '../../lib/people'
import { openSettingsSection, takePendingAddDevice, takePendingDevice } from '../../lib/settingsNavigation'
import { useAppStore } from '../../stores/appStore'
import { useUpdateStore } from '../../stores/updateStore'
import { UndoSetupDialog } from '../devices/SshRecordDialogs'
import { Modal } from '../ui/Modal'
import { CodeEntry } from './SendLinkParts'
import { saveDeviceNickname } from './DeviceNickname'
import { EnginePlusGroup, EnginePlusOffGroup, PlusSignInError } from './EnginePlusGroup'
import { legacyOn, useLegacyNet } from './legacyRows'
import { takeOfferedPairLink, useOfferedPairLink } from './PairLinkHost'
import { hostLabel } from './plusRows'
import { useAskOnPage } from './AskHost'
import { useEngineStatus } from './useEngineStatus'
import { plusWhenOn } from './usePlusAccount'
import { AddDevice } from './page/AddDevice'
import { AskBox } from './page/Ask'
import { deviceAsks } from './page/asks'
import { runFix } from './page/Between'
import { DevicesHead, FIND_FROM } from './page/DevicesHead'
import { viewTone, type DeviceView } from './page/deviceView'
import { issueItems } from './page/issueItems'
import { IssueList } from './page/IssueList'
import { followCards } from './page/cardMotion'
import { OldNetworking } from './page/OldNetworking'
import { OpenLinks } from './page/OpenLinks'
import { PageProvider, type PageApi } from './page/pageApi'
import { PairView } from './page/PairView'
import { LostDevices, PeopleList, WhoseAreThese, type Opened, type PillState } from './page/People'
import { PersonPanel } from './page/PersonPanel'
import { RemoveCard } from './page/RemoveCard'
import { seenId, useKeptDevices } from './page/seenDevices'
import { useDeviceUpdates } from './page/useDeviceUpdates'
import { useDeviceViews } from './page/useDeviceViews'
import { usePageRequests } from './page/usePageRequests'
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

/** With fewer devices than this the first one is open: there is room for it, and nothing to look for. */
const FEW = 5

/**
 * Settings → Devices: my devices, then each person with theirs, and what is open under its row: a person with what they
 * may do here, or a device face to face with this computer. What needs the owner is listed above everything.
 */
export function EngineDevicesSection({ computerMenu }: { computerMenu?: ReactNode } = {}) {
  useAskOnPage()
  const { status, read } = useEngineStatus()
  const legacy = useLegacyNet()
  const v1On = legacyOn(legacy.status)
  const v1Ready = v1On && !!legacy.status?.self && legacy.status.keystore === 'unlocked'
  const { devices: nodes, listed } = useComputers(!!status?.on || v1Ready)
  const current = useUpdateStore((state) => state.currentVersion) || undefined
  const profile = useAppStore((state) => state.profileId)
  const { people, asked: peopleAsked, read: readPeople } = usePeople()
  const reloadLegacy = legacy.reload
  const reload = useCallback(() => {
    read()
    void refreshComputers()
    void reloadLegacy().catch(() => undefined)
    readPeople()
  }, [read, reloadLegacy, readPeople])
  const { views, held } = useDeviceViews({ status, legacy, nodes, listed, current })
  const { error, ...requests } = usePageRequests(reload)
  const { act, busy } = requests

  const [notNow, setNotNow] = useState<readonly string[]>([])
  const asks = useMemo(
    () => deviceAsks(status, heldDevices(legacy.devices)).filter((ask) => !notNow.includes(ask.request)),
    [status, legacy.devices, notNow]
  )
  const askedOn = useRef<ReadonlySet<string | undefined>>(new Set())
  askedOn.current = new Set(asks.map((ask) => ask.invitation))
  /** What was opened, or closed again; undefined until something was. */
  const [chosen, setChosen] = useState<Opened | null>()
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<string>()
  const [find, setFind] = useState('')
  const [undoing, setUndoing] = useState<{ record: SshRecordView; name: string }>()
  const root = useRef<HTMLDivElement>(null)
  const drawn = !!status || !!legacy.status
  useLayoutEffect(() => (drawn && root.current ? followCards(root.current) : undefined), [drawn])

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
      setChosen({ device: node })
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
    setChosen({ device: node })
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

  const seen = useKeptDevices(profile)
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
    people,
    current,
    platform: PLATFORM[window.mousse?.platform ?? ''] ?? '',
    ...requests,
    pair: openAdd,
    remove: (node) => {
      setAdding(false)
      setChosen({ device: node })
      setRemoving(node)
    },
    thisComputer: (anchor) => openSettingsSection('this-computer', anchor),
    reload
  }
  if ((!status && !legacy.status) || !peopleAsked) return null

  const fix = (view: DeviceView) => runFix(page, view)
  const ids = (view: DeviceView) => [view.node, ...view.others]
  const viewOf = (id: string) => views.find((view) => ids(view).includes(id))
  // One the list of people doesn't know shows all the same.
  const lost = views
    .filter((view) => !deviceOf(people, ids(view)))
    .map(({ node, name, phone, online }): PersonDevice => ({ device: node, name, kind: phone ? 'phone' : 'computer', direction: 'both', online }))
  const all = [...(people ? [...people.people.flatMap((person) => person.devices), ...people.unplaced] : []), ...lost]
  const items = issueItems({
    page,
    views,
    now: Date.now(),
    seen: {
      isKept: (view) => seen.isKept(seenId(view), view.lastSeenAt),
      keep: (view) => seen.keep(seenId(view))
    },
    open: show,
    fix
  })

  const askingNow = new Set(asks.map((ask) => ask.node))
  const pill = ({ device, online }: PersonDevice): PillState => {
    const view = viewOf(device)
    return view ? { tone: viewTone(view, askingNow.has(view.node)), status: view.line.text } : { tone: online ? 'ok' : 'off', status: online ? 'Connected' : 'Offline' }
  }
  const wanted = find.trim().toLowerCase()
  const has = (name: string) => name.toLowerCase().includes(wanted)
  const rows = (people?.people ?? [])
    .map((person) => (!wanted || has(person.name) ? person : { ...person, devices: person.devices.filter(({ name }) => has(name)) }))
    .filter((person) => person.devices.length > 0)
  // The pairing a device was opened by may since be kept under another one of the same device.
  const same = chosen && 'device' in chosen ? [chosen.device, ...views.filter((item) => ids(item).includes(chosen.device)).flatMap(ids)] : []
  const device = chosen === null ? undefined : (all.find((item) => same.includes(item.device)) ?? (all.length < FEW ? all[0] : undefined))
  const opened: Opened | undefined = chosen && 'person' in chosen ? chosen : device && { device: device.device }
  const view = opened && 'device' in opened ? viewOf(opened.device) : undefined
  // One that waits for a yes on the old networking has no page of its own to remove it on.
  const heldRemoval = removing ? held.find((item) => item.node === removing) : undefined
  const addPage = on && !notInBuild && !!status?.on && (adding || !all.length)
  // Before the first device, Add a device is the page's body, and what needs the owner, their Mousse ID and a phone they
  // turned away stay around it (signed out, Add a device shows Sign in itself). Opened by the button, it is the whole page.
  const addOnly = addPage && all.length > 0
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
  const open = (next: Opened | undefined) => {
    setRemoving(undefined)
    setChosen(next ?? null)
  }
  const duo = view && (
    <PairView
      key="duo"
      view={view}
      person={personOf(people, ids(view))}
      update={updates.updateOf(view, record)}
      record={record}
      removing={removing === view.node}
      onRemoving={(next) => setRemoving(next ? view.node : undefined)}
      onRename={rename}
      onUndoSetup={(found) => setUndoing({ record: found, name: view.name })}
    />
  )
  const list = { opened, onOpen: open, pill }
  const unplaced = !!opened && 'device' in opened && !!people?.unplaced.some(({ device }) => device === opened.device)

  return (
    <PageProvider value={page}>
      <div ref={root} className="dp" data-settings-anchor="devices-list">
        <DevicesHead
          computerMenu={computerMenu}
          find={all.length >= FIND_FROM && !addPage ? { text: find, onText: setFind } : undefined}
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
        {asks.map((ask) =>
          ask.letting ? (
            <p key={ask.request} className="dp-note">
              <span>You let {ask.name} in. It shows up as soon as it’s connected.</span>
              {ask.invitation && (
                <button type="button" className="dp-text" disabled={busy} onClick={() => void act('netEngine.invite.cancel', { invitation: ask.invitation })}>
                  Cancel
                </button>
              )}
            </p>
          ) : (
            <section key={ask.request} className="dp-ask" aria-label={ask.name}>
              <AskBox
                ask={ask}
                people={people}
                status={status}
                {...(ask.kind === 'held'
                  ? ask.joined || !legacy.status?.self?.isAuthority
                    ? { noWords: 'Not now', onNo: () => setNotNow((now) => [...now, ask.request]) }
                    : { noWords: 'Remove…', onNo: () => page.remove(ask.node) }
                  : {})}
                onDone={(yes) => {
                  if (yes) follow()
                  reload()
                }}
              />
            </section>
          )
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
            first={!all.length}
            initialLink={link}
            initialWay={way}
            mine={views.filter((item) => item.fromAccount)}
            asked={askedOn}
            onOpen={show}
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
            {heldRemoval && <RemoveCard key={heldRemoval.node} view={heldRemoval} onClose={() => setRemoving(undefined)} />}
            {people && <WhoseAreThese view={people} onDone={reload} {...list} duo={unplaced && duo} />}
            {people && rows.length > 0 && (
              <PeopleList people={rows} view={people} {...list} duo={!unplaced && duo} panel={(person) => <PersonPanel key={person.id} person={person} view={people} onDone={reload} />} />
            )}
            {lost.length > 0 && <LostDevices devices={lost} {...list} />}
            {opened && 'device' in opened && lost.some(({ device }) => device === opened.device) && duo}
          </>
        )}
        {status && <OpenLinks status={status} />}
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
      {undoing && (
        <UndoSetupDialog record={undoing.record} name={undoing.name} onClose={() => setUndoing(undefined)} onDone={reload} />
      )}
    </PageProvider>
  )
}
