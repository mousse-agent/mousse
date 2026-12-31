import { useEffect, useId, useState } from 'react'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import type { BotLook } from '../../../shared/bots/personal/look'
import type { BotComputerChoice } from '../../../shared/bots/personal/methods'
import { useBotsStore, type BotConfirmCommand } from '../../stores/botsStore'
import { runConfirmed } from './runBotCommand'
import { useChatsStore } from '../../stores/chatsStore'
import { BotLookPicker } from './face/BotLookPicker'
import { BOT_FULL_TRUST_PERMISSION } from '../../../shared/bots/personal/manifest'
import { botSetupBlock } from './botSetup'
import { botComputerOptions } from './BotRunsOn'
import { Select } from '../ui/Select'
import { Modal } from '../ui/Modal'

const close = () => useBotsStore.setState({ dialog: null, error: null })

function RenameDialog({ bot }: { bot: BotSummary }) {
  const [name, setName] = useState(bot.name)
  const busy = useBotsStore((s) => s.busy)
  const error = useBotsStore((s) => s.error)
  const trimmed = name.trim()
  return <Modal open title="Rename" className="chat-dialog bot-dialog" onClose={() => { if (!busy) close() }} closeDisabled={busy}>
    <form onSubmit={(event) => {
      event.preventDefault()
      if (!trimmed || trimmed === bot.name) { close(); return }
      void useBotsStore.getState().update(bot.id, { name: trimmed }).then((ok) => { if (ok) close() })
    }}>
      <label className="bot-new-label" htmlFor="bot-rename">Name</label>
      <input id="bot-rename" className="bot-new-name" maxLength={60} value={name} onChange={(event) => setName(event.target.value)} />
      {error && <p role="alert" className="chat-error">{error}</p>}
      <div className="bot-new-foot"><button type="submit" className="chat-primary-button" disabled={busy || !trimmed}>Save</button></div>
    </form>
  </Modal>
}

function LookDialog({ bot, others }: { bot: BotSummary; others: BotLook[] }) {
  const [look, setLook] = useState<BotLook>(bot.look)
  const busy = useBotsStore((s) => s.busy)
  const error = useBotsStore((s) => s.error)
  return <Modal open title="Change look" className="chat-dialog bot-dialog bot-look-dialog" onClose={() => { if (!busy) close() }} closeDisabled={busy}>
    <BotLookPicker look={look} onChange={setLook} existingLooks={others} />
    {error && <p role="alert" className="chat-error">{error}</p>}
    <div className="bot-new-foot">
      <button type="button" className="chat-primary-button" disabled={busy} onClick={() => {
        void useBotsStore.getState().update(bot.id, { look }).then((ok) => { if (ok) close() })
      }}>Save</button>
    </div>
  </Modal>
}

/** The confirm before Delete: the chat and memory are kept 30 days, then erased. */
function DeleteDialog({ bot }: { bot: BotSummary }) {
  const busy = useBotsStore((s) => s.busy)
  const error = useBotsStore((s) => s.error)
  return <Modal open title={`Delete ${bot.name}?`} className="chat-dialog bot-dialog" onClose={() => { if (!busy) close() }} closeDisabled={busy}>
    <p className="bot-dialog-text">It stops at once and leaves your bots. Its chat and memory are kept for 30 days, then erased.</p>
    {error && <p role="alert" className="chat-error">{error}</p>}
    <div className="bot-new-foot">
      <button type="button" className="bot-ghost-button" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="chat-primary-button bot-danger-button" disabled={busy} onClick={() => {
        void useBotsStore.getState().remove(bot.id).then((ok) => {
          if (ok && useChatsStore.getState().activeBotId === bot.id) useChatsStore.setState({ activeBotId: null })
        })
      }}>Delete bot</button>
    </div>
  </Modal>
}

/** What each confirming `/` command asks, and its button. */
const COMMAND_CONFIRMS: Record<BotConfirmCommand, { title: (name: string) => string; text: string; action: string }> = {
  forget: { title: (name) => `Wipe ${name}'s memory?`, text: 'Every saved memory entry and what automations do without asking are forgotten.', action: 'Wipe memory' },
  'forget-history': { title: () => 'Wipe chat history?', text: 'The chat, run notes and what automations do without asking go; saved memory stays.', action: 'Wipe history' },
  reset: { title: (name) => `Reset ${name}?`, text: 'Chat, memory, schedules and reminders go. Name, look, permissions and models stay.', action: 'Reset' }
}

/** The confirm before `/forget`, `/forget history` or `/reset` runs. */
function CommandConfirmDialog({ bot, command }: { bot: BotSummary; command: BotConfirmCommand }) {
  const copy = COMMAND_CONFIRMS[command]
  return <Modal open title={copy.title(bot.name)} className="chat-dialog bot-dialog" onClose={close}>
    <p className="bot-dialog-text">{copy.text}</p>
    <div className="bot-new-foot">
      <button type="button" className="bot-ghost-button" onClick={close}>Cancel</button>
      <button type="button" className="chat-primary-button bot-danger-button" onClick={() => { void runConfirmed(bot.id, command) }}>{copy.action}</button>
    </div>
  </Modal>
}

/**
 * The approval before "Allow everything" turns on: what it grants and what still holds, then Allow. Turning it off needs
 * no approval (About's switch narrows at once).
 */
function FullTrustDialog({ bot }: { bot: BotSummary }) {
  const busy = useBotsStore((s) => s.busy)
  const error = useBotsStore((s) => s.error)
  return <Modal open title={`Allow ${bot.name} everything?`} className="chat-dialog bot-dialog" onClose={() => { if (!busy) close() }} closeDisabled={busy}>
    <p className="bot-dialog-text">It can use every tool without asking. Your switches, Settings and Labs still apply.</p>
    {error && <p role="alert" className="chat-error">{error}</p>}
    <div className="bot-new-foot">
      <button type="button" className="bot-ghost-button" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="chat-primary-button" disabled={busy} onClick={() => {
        void useBotsStore.getState().setPermission(bot.id, BOT_FULL_TRUST_PERMISSION, true).then(() => { if (!useBotsStore.getState().error) close() })
      }}>Allow everything</button>
    </div>
  </Modal>
}

/**
 * Moves a bot from its current computer to another paired computer, after choosing the destination and confirming.
 * Offline computers and computers without Full stay visible and disabled with their reason.
 */
function TransferDialog({ bot, initialTarget }: { bot: BotSummary; initialTarget?: string }) {
  const busy = useBotsStore((s) => s.busy)
  const error = useBotsStore((s) => s.error)
  const allComputers = useBotsStore((s) => s.allComputers)
  const remoteComputers = useBotsStore((s) => s.remoteComputers)
  const otherList: BotComputerChoice[] = allComputers.length
    ? allComputers
    : remoteComputers.map((c) => ({
        id: c.node,
        name: c.name,
        ...(c.offline ? { offline: true as const, unavailable: `${c.name} is offline.` } : {})
      }))
  const destinations: BotComputerChoice[] = bot.lives
    ? [{ id: 'this_computer', name: 'This computer' }, ...otherList.filter((c) => c.id !== bot.lives!.node)]
    : otherList
  const firstAvailable = destinations.find((c) => !c.unavailable)?.id ?? ''
  const [target, setTarget] = useState<string>(() => {
    if (initialTarget && destinations.some((c) => c.id === initialTarget && !c.unavailable)) return initialTarget
    return firstAvailable
  })
  const selected = destinations.find((c) => c.id === target && !c.unavailable) ?? null
  const sourceLabel = bot.lives ? bot.lives.name : 'this computer'
  const destinationLabel = selected ? (selected.id === 'this_computer' ? 'this computer' : selected.name) : 'the destination computer'
  const noneReady = destinations.every((c) => Boolean(c.unavailable))
  const selectId = useId()
  return <Modal open title={`Move ${bot.name}?`} className="chat-dialog bot-dialog" onClose={() => { if (!busy) close() }} closeDisabled={busy}>
    <div className="bot-transfer-row">
      <label className="bot-new-label" htmlFor={selectId}>Destination computer</label>
      <Select
        id={selectId}
        ariaLabel="Destination computer"
        size="default"
        value={selected?.id ?? ''}
        placeholder={noneReady ? 'No computer ready' : 'Choose a computer'}
        options={botComputerOptions(destinations)}
        disabled={busy || destinations.length === 0}
        onChange={setTarget}
      />
    </div>
    <p className="bot-dialog-text">
      {noneReady
        ? 'No other computer that gives this one Full is online. Set it in Settings → Devices on the computer the bot should move to.'
        : `Its chat, memory, open items, files, permissions, schedules and reminders move to ${destinationLabel}. Active work stops and the copy on ${sourceLabel} is removed once the move finishes.`}
    </p>
    {error && <p role="alert" className="chat-error">{error}</p>}
    <div className="bot-new-foot">
      <button type="button" className="bot-ghost-button" disabled={busy} onClick={close}>Cancel</button>
      <button
        type="button"
        className="chat-primary-button"
        disabled={busy || !selected}
        onClick={() => {
          if (!selected) return
          const wasActive = useChatsStore.getState().activeBotId === bot.id
          void useBotsStore.getState().transfer(bot.id, selected.id).then((result) => {
            if (!result) return
            // One that isn't listed here any more (a private bot) closes its chat; a warning is about the copy left here.
            const listed = useBotsStore.getState().bots.some((entry) => entry.id === result.bot.id)
            if (wasActive) {
              if (listed) void useChatsStore.getState().openBot(result.bot.id)
              else useChatsStore.setState({ activeBotId: null, botThread: null })
            }
            if (result.warnings?.length) useBotsStore.getState().addNote(listed ? result.bot.id : bot.id, result.warnings.join(' '), true)
            if (result.modelsNeedPick) {
              useBotsStore.getState().addNote(result.bot.id, `Moved to ${destinationLabel}. Pick a model in About → Runs on to continue here.`)
            }
          })
        }}
      >
        {busy ? 'Moving…' : 'Move bot'}
      </button>
    </div>
  </Modal>
}

/** Whichever of Rename, Change look, the Delete confirm, a command's confirm, Allow everything or Move is open. */
export function BotDialogs() {
  const dialog = useBotsStore((s) => s.dialog)
  const bots = useBotsStore((s) => s.bots)
  const bot = dialog && bots.find((entry) => entry.id === dialog.botId)
  // Its computer went offline, or lowered this one to Use: the dialog closes rather than change what it no longer can.
  const blocked = Boolean(bot && botSetupBlock(bot))
  useEffect(() => {
    if (blocked) close()
  }, [blocked])
  if (!dialog || !bot || blocked) return null
  if (dialog.kind === 'confirm') return <CommandConfirmDialog key={`${bot.id}:${dialog.command}`} bot={bot} command={dialog.command} />
  if (dialog.kind === 'rename') return <RenameDialog key={bot.id} bot={bot} />
  if (dialog.kind === 'fullTrust') return <FullTrustDialog key={bot.id} bot={bot} />
  if (dialog.kind === 'transfer') return <TransferDialog key={`${bot.id}:${dialog.targetNode ?? ''}`} bot={bot} {...(dialog.targetNode ? { initialTarget: dialog.targetNode } : {})} />
  if (dialog.kind === 'look') return <LookDialog key={bot.id} bot={bot} others={bots.filter((entry) => entry.id !== bot.id).map((entry) => entry.look)} />
  return <DeleteDialog key={bot.id} bot={bot} />
}
