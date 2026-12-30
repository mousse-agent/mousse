import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import { Trash2 } from '../../lib/icons'
import { CopyButton } from '../../chat/components/agent-elements/copy-button'
import { unreachable } from '../../stores/groupOutbox'
import type { ProfileChat } from '../../stores/profileGroups'
import { Modal } from '../ui/Modal'
import { showToast } from '../ui/Toast'

/** Takes a message back, and says so when it could not be deleted: it would be sent after a restart. */
export function removeUnsent(chat: { outbox: { remove(channel: string, id: string): Promise<boolean> } }, channel: string, id: string) {
  void chat.outbox.remove(channel, id).then((removed) => {
    if (!removed) showToast({ key: 'groups.remove', tone: 'attention', message: 'Mousse couldn’t remove the message from this computer. Try again.' })
  })
}

/**
 * The person's own messages whose channel is not listed, after they left or lost the Group or joined it anew. They are
 * never sent anywhere else, so all there is to do is copy or remove them. One of a Group that is listed again is back
 * in its channel.
 */
export function UnsentGroupMessages({ chat }: { chat: ProfileChat }) {
  const [open, setOpen] = useState(false)
  const channels = useStore(chat.outbox.store, (s) => s.channels)
  const missing = useStore(chat.outbox.store, (s) => s.missing)
  const owner = useStore(chat.store, (s) => s.owner)
  const messages = useMemo(() => (owner === undefined ? [] : unreachable({ channels, missing }, owner)), [channels, missing, owner])
  if (!messages.length) return null
  return (
    <>
      <button className="group-link" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <span>Unsent messages</span>
        <small>{messages.length}</small>
      </button>
      {open &&
        createPortal(
          <Modal open title="Unsent messages" className="group-dialog" onClose={() => setOpen(false)}>
            <ul className="group-unsent">
              {messages.map(({ channel, message: { input, groupName, channelName } }) => (
                <li key={input.clientMessageId}>
                  <div>
                    <small>{groupName ? `${groupName} · #${channelName}` : 'A Group that is not listed'}</small>
                    <p className="group-message-text" dir="auto">
                      {input.text || input.files?.map((file) => file.name).join(', ')}
                    </p>
                  </div>
                  <CopyButton text={input.text} />
                  <button
                    type="button"
                    className="settings-icon-btn"
                    title="Remove"
                    aria-label="Remove"
                    onClick={() => removeUnsent(chat, channel, input.clientMessageId)}
                  >
                    <Trash2 size={14} />
                  </button>
                </li>
              ))}
            </ul>
          </Modal>,
          document.body
        )}
    </>
  )
}
