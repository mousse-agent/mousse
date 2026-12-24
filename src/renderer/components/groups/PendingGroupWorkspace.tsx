import { Hash } from '../../lib/icons'
import { cancelGroup, checkGroup, removeGroup, retryGroup, type PendingGroup } from '../../stores/groupCreations'
import { useGroupsStore } from '../../stores/groupsStore'
import { DelayedLoader } from '../ui/DelayedLoader'
import '../../styles/groups.css'

const reasons: Record<string, string> = {
  not_plus: 'Hosted Groups need Mousse Plus.',
  no_capacity: 'Mousse has no room for new Groups right now. Try again later.',
  unauthorized: 'Sign in to your Mousse ID, then try again.',
  expired: 'Setup took too long and was stopped.',
  unopened: 'Your Group was made, but it can’t be opened yet.',
  hosted_unsupported: 'Mousse Plus Groups need a newer Mousse on this computer.',
  hosted_not_ready: 'Mousse Plus Groups are still getting ready on this computer. Try again in a minute.'
}

/** The viewport of a Group still being set up, laid out like the Group that takes its place. */
export function PendingGroupWorkspace({ item }: { item: PendingGroup }) {
  const { request, error, slow, cancelling } = item
  const { opId, name } = request
  const online = useGroupsStore((s) => s.online)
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
              <h2>{error === 'unopened' ? name : name + ' was not created'}</h2>
              <p role="alert">{reasons[error] ?? 'Something went wrong while setting it up.'}</p>
              <div className="group-pending-actions">
                <button className="settings-btn" onClick={() => removeGroup(opId)}>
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
              {slow && !cancelling && (
                <button className="settings-btn" onClick={checkGroup}>
                  Check now
                </button>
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
    </main>
  )
}
