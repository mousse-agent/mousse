import { useEffect, useRef, useState } from 'react'
import { Link2, Plus } from '../../lib/icons'
import { useChatsStore } from '../../stores/chatsStore'
import { offersHostedGroups, turnNetworkingOnForGroups, useGroupsNetworking } from '../../stores/groupsNetworking'
import { type CreationSession, useGroupsStore } from '../../stores/groupsStore'
import { useEngineStatus } from '../netEngine/useEngineStatus'
import { plusAllowed } from '../netEngine/usePlusAccount'
import { Modal } from '../ui/Modal'
import { PillTabs } from '../ui/PillTabs'
import { GroupCreationPane } from './GroupCreationDialog'
import { GroupJoinPane, StartHostedJoin } from './GroupJoinDialog'
import { GroupPane } from './GroupPane'
import '../../styles/threads-sidebar.css'
import '../../styles/groups.css'

type Side = 'create' | 'join'

/** The connection a side was opened on. A new `round` starts the side over. */
interface Opened<T> {
  session: T
  round: number
}
/** Creates on a private server alone, not because Mousse's networking is away for the moment. */
const ownServerOnly = (creation: CreationSession | null) => !!creation && !creation.away && creation.port.signedIn === undefined
const again = <T,>(opened: Opened<T>, session = opened.session): Opened<T> => ({ session, round: opened.round + 1 })

/**
 * Only this button turns networking on for the first connection. Opening the dialog or looking at the tab changes nothing.
 * Once it is on, this waits for Groups to be ready, and can wait again. Nothing can be pressed until it is known whether
 * it is `on`. A server of the person's `own` needs none of it.
 */
function NetworkingPane({ on, side, go, own }: { on: boolean | undefined; side: Side; go: () => void; own?: () => void }) {
  const { busy, error } = useGroupsNetworking()
  // Not known yet, with nothing going on and nothing gone wrong: + opened this because it is off.
  const off = on === undefined ? !busy && !error : !on
  return (
    <GroupPane
      footer={
        <>
          {own && (
            <button type="button" className="group-selfhost" disabled={busy} onClick={own}>
              selfhost your spaces
            </button>
          )}
          <button type="button" className="settings-btn ui-btn-primary" disabled={busy || on === undefined} onClick={go}>
            {off ? 'Connect to Mousse' : 'Try again'}
          </button>
        </>
      }
    >
      {off && (
        <>
          <strong>{side === 'create' ? 'Connect to create a Group' : 'Connect to join a Group'}</strong>
          <p>
            {side === 'create' ? 'Next, choose a Group name.' : 'Next, sign in and paste your invitation.'}
          </p>
          <p>Connecting also lets devices you’ve paired reach this computer.</p>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div role="status" className="group-create-status">
        {busy ? (on ? 'Getting Groups ready…' : 'Connecting…') : ''}
      </div>
    </GroupPane>
  )
}

/**
 * Create or join a Group: a tab each, Create first, or only the one this connection offers. Both stay mounted, so what
 * was typed in one is still there after a look at the other. With neither offered because networking is off, it offers
 * to turn that on.
 */
export function CreateOrJoinDialog() {
  const connected = useGroupsStore((s) => s.connected)
  const creation = useGroupsStore((s) => s.creation)
  const join = useGroupsStore((s) => s.join)
  const requested = useGroupsStore((s) => !!s.pendingJoin)
  // Creating comes once networking is on: its side offers that, and stays while it turns on. Joining can work without.
  const { status: engine } = useEngineStatus()
  const turning = useGroupsNetworking((s) => s.busy || !!s.error)
  // Until the status is read: with neither side to show, + opened this because networking is off.
  const networkingOffered = !creation && (engine ? plusAllowed(engine) && (!engine.on || turning) : !join)
  // This window can create on a private server, but not on Mousse's before networking is on: the person chooses which.
  const ownOnly = ownServerOnly(creation) && !!engine && plusAllowed(engine) && (!engine.on || turning)
  const [own, setOwn] = useState(false)
  const [side, setSide] = useState<Side>(creation || !join ? 'create' : 'join')
  const [creating, setCreating] = useState({ session: creation, round: 0 })
  const [joining, setJoining] = useState({ session: join, round: 0 })
  const sides = useRef<HTMLDivElement>(null)
  const goOn = useRef(false)
  const onScreen = useRef(side)
  onScreen.current = side
  const close = () => useChatsStore.setState({ newChatOpen: false })
  // A request that settles while Create is on screen must not take the new Group's draft with it. Asked when it settles:
  // the answer can come after the tab was changed.
  const leaveJoin = () => (onScreen.current === 'join' ? close() : setJoining((now) => again(now)))

  // Before the first sign-in there may be no chat profile to preview invitations. MMS provisions one at sign-in.
  // A helper restart can briefly remove creation too. Only the empty Join pane can wait through that gap.
  const firstJoin = side === 'join' && !joining.session
  const awaitingHelper = firstJoin && connected && !creation && engine?.on && plusAllowed(engine)
  const setup = !join && (networkingOffered || awaitingHelper || creation?.port.signedIn === false ||
    (firstJoin && creation?.port.signedIn === true))
  // The side on screen ends with the connection it was opened on: another one, or none, closes the dialog.
  const expired =
    side === 'create'
      ? creating.session
        ? creation !== creating.session && !(ownServerOnly(creating.session) && offersHostedGroups(creation))
        : !creation && !networkingOffered
      : joining.session
        ? join !== joining.session
        : !join && !setup
  useEffect(() => {
    if (expired) close()
  }, [expired])
  // The other side only starts over, and leaves what is on screen alone. So does Create once networking brings it.
  if (!expired && creation !== creating.session) setCreating(again(creating, creation))
  if (!expired && join !== joining.session) {
    if (side === 'join' && join) goOn.current = true
    setJoining(again(joining, join))
  }

  // A click on a tab goes on into its form, and so does turning networking on. The arrow keys stay on the tabs.
  const canCreate = !!creation
  useEffect(() => {
    if (!goOn.current) return
    goOn.current = false
    sides.current?.querySelector<HTMLElement>(':scope > :not([hidden]) input:not(:disabled)')?.focus()
  }, [side, canCreate, ownOnly, own, join])

  if (expired) return null
  const connection = (
    <NetworkingPane
      on={engine?.on}
      side={side}
      go={() => {
        goOn.current = true
        void turnNetworkingOnForGroups({ on: !!engine?.on, hosted: !!creation })
      }}
      own={
        side === 'create' && creation?.port.servers
          ? () => {
              goOn.current = true
              setOwn(true)
            }
          : undefined
      }
    />
  )
  const both = (setup || !!join) && (!!creation || networkingOffered)
  const panel = (id: Side) => ({
    id: `group-entry-${id}-panel`,
    hidden: side !== id,
    ...(both ? { role: 'tabpanel', 'aria-labelledby': `group-entry-${id}-tab` } : {})
  })
  return (
    <Modal
      open
      className="group-dialog group-entry"
      hideTitle={both}
      title={
        both || !(creation || join)
          ? 'Create or join a Group'
          : creation
            ? 'Create a new Group'
            : requested
              ? 'Join request'
              : 'Join Group'
      }
      onClose={close}
      headerStart={
        both && (
          <div
            className="group-entry-tabs"
            onClickCapture={(event) => (goOn.current = event.detail > 0)}
            onKeyDownCapture={() => (goOn.current = false)}
          >
            <PillTabs
              ariaLabel="Create or join"
              idPrefix="group-entry"
              value={side}
              onSelect={setSide}
              tabs={[
                { id: 'create', label: 'Create a Group', icon: Plus },
                { id: 'join', label: requested ? 'Join request' : 'Join a Group', icon: Link2 }
              ]}
            />
          </div>
        )
      }
    >
      <div ref={sides} className="group-entry-sides">
        {(creation || networkingOffered) && (
          <div className="group-creation" {...panel('create')}>
            {creation && (!ownOnly || own) ? (
              <GroupCreationPane
                key={creating.round}
                session={creation}
                shown={side === 'create'}
                leaveOwn={ownOnly ? () => setOwn(false) : undefined}
                close={close}
              />
            ) : (
              side === 'create' && connection
            )}
          </div>
        )}
        {(join || setup) && (
          <div className="group-join" {...panel('join')}>
            {join ? (
              <GroupJoinPane key={joining.round} session={join} close={leaveJoin} shown={side === 'join'} engine={engine} />
            ) : networkingOffered ? (
              side === 'join' && connection
            ) : awaitingHelper ? (
              <GroupPane footer={null}>
                <p role="status">Getting Groups ready…</p>
              </GroupPane>
            ) : (
              <StartHostedJoin signedIn={!!creation?.port.signedIn} engine={engine} />
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}
