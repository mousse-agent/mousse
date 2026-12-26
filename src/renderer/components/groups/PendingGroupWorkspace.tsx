import { useState } from 'react'
import { createPortal } from 'react-dom'
import { Hash } from '../../lib/icons'
import { cancelGroup, removeGroup, retryGroup, type PendingGroup } from '../../stores/groupCreations'
import { useGroupsStore } from '../../stores/groupsStore'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Modal } from '../ui/Modal'
import '../../styles/groups.css'

const reasons: Record<string, string> = {
  limit: 'You’ve reached your Group limit.',
  not_plus: 'Hosted Groups need Mousse Plus.',
  no_capacity: 'Mousse has no room for new Groups right now. Try again later.',
  unauthorized: 'Sign in to your Mousse ID, then try again.',
  expired: 'Setup took too long and was stopped.',
  access_denied: 'The server doesn’t let this computer create Groups.',
  trust_failed: 'The server couldn’t prove that it is the right one.',
  hosted_unsupported: 'Mousse Plus Groups need a newer Mousse on this computer.',
  hosted_not_ready: 'Mousse Plus Groups are still getting ready on this computer. Try again in a minute.'
}
/** The same once the Group was made, and only can't be opened here. */
const madeReasons: Record<string, string> = {
  access_denied: 'Your Group was made, but this computer isn’t allowed to open it.',
  trust_failed: 'Your Group was made, but the server couldn’t prove that it is the right one.'
}
const reasonOf = ({ made, error }: PendingGroup) =>
  made
    ? (madeReasons[error!] ?? 'Your Group was made, but it can’t be opened yet.')
    : (reasons[error!] ?? 'Something went wrong while setting it up.')

/** Asks before a Group that was not set up goes, with what was typed for it. Every way out but Remove keeps it. */
function RemovePendingGroup({ item, close }: { item: PendingGroup; close: () => void }) {
  const { request, made } = item
  const chosen = ['name', ...(request.projectId ? ['project'] : []), ...(request.agentIds?.length ? ['bots'] : [])]
  return createPortal(
    <Modal
      open
      title={'Remove ' + request.name + '?'}
      className="group-dialog settings-scope"
      onClose={close}
      footer={
        <>
          <button type="button" className="settings-btn" onClick={close}>
            Keep
          </button>
          <button
            type="button"
            className="settings-btn danger"
            onClick={() => {
              close()
              removeGroup(item)
            }}
          >
            Remove
          </button>
        </>
      }
    >
      <p>
        Keep it to try again later. Removing it also removes the{' '}
        {chosen.length > 1 ? chosen.slice(0, -1).join(', ') + ' and ' + chosen.at(-1) : chosen[0]} you chose.
        {made && ' The Group itself stays.'}
      </p>
    </Modal>,
    document.body
  )
}

/** The viewport of a Group still being set up, laid out like the Group that takes its place. */
export function PendingGroupWorkspace({ item }: { item: PendingGroup }) {
  const { request, error, made, slow, cancelling } = item
  const { opId, name } = request
  const online = useGroupsStore((s) => s.online)
  const [removing, setRemoving] = useState(false)
  // It goes on after all: a later failure asks anew.
  if (removing && !error) setRemoving(false)
  return (
    <main
      className="chat-workspace group-workspace settings-scope"
      aria-label="Chats workspace"
      aria-busy={!error || undefined}
    >
      <section className="chat-conversation group-conversation">
        <header className="chat-conversation-header">
          <span className="group-symbol">
            <Hash size={16} />
          </span>
          <div>
            <h1>#general</h1>
            <span>{name}</span>
          </div>
        </header>
        <div className="chat-workspace-empty group-identity">
          {error ? (
            <>
              <h2>{made ? name : name + ' isn’t set up'}</h2>
              <p role="alert" className="group-pending-reason">{reasonOf(item)}</p>
              <div className="group-pending-actions">
                <button className="settings-btn" onClick={() => setRemoving(true)}>
                  Remove
                </button>
                <button className="settings-btn" disabled={!online} onClick={() => retryGroup(opId)}>
                  Try again
                </button>
              </div>
            </>
          ) : (
            <>
              <DelayedLoader label={cancelling ? 'Cancelling' : 'Setting up ' + name} />
              {!online ? (
                <p role="status">Offline. Setup continues when you reconnect.</p>
              ) : cancelling ? (
                <p role="status">Cancelling…</p>
              ) : (
                slow && <p role="status">This is taking longer than usual. You can leave, it keeps going.</p>
              )}
              {slow && !cancelling && request.target === 'hosted' && (
                <button className="settings-btn" onClick={() => void cancelGroup(opId)}>
                  Cancel
                </button>
              )}
            </>
          )}
        </div>
      </section>
      {removing && error && <RemovePendingGroup item={item} close={() => setRemoving(false)} />}
    </main>
  )
}
