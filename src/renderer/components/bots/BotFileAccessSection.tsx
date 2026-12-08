import { useEffect, useId, useState } from 'react'
import { FolderPlus, Monitor, X } from '../../lib/icons'
import { fileAccessWords, type BotFileAccessEntry, type BotFileAccessLevel } from '../../../shared/bots/personal/fileAccess'
import { useBotFileAccess } from '../../stores/botFileAccessStore'
import { useBotsStore } from '../../stores/botsStore'
import { sourceControlClient } from '../../lib/sourceControl'
import { RemoteProjectDialog } from '../RemoteProjectDialog'
import { Segmented } from '../settings/SettingsRow'
import { botSetupBlock } from './botSetup'

/**
 * The Files section of a bot's Sandbox settings (docs/bots.md "File access"): what the bot reaches of the owner's files
 * on its computer. Its files folder (always read and write), each granted folder or the whole computer with Read only or
 * Read and write and Remove, folders no longer there as Unavailable, Add folder… and Whole computer (both Read only to
 * start), then what its commands reach, one line each. Read from the bot's computer when shown; every change is sent
 * with the revision shown, and one made elsewhere meanwhile shows what holds now with one line saying so.
 */
export function BotFileAccessSection({ botId }: { botId: string }) {
  const view = useBotFileAccess((s) => s.views[botId])
  const note = useBotFileAccess((s) => s.notes[botId])
  const busy = useBotFileAccess((s) => Boolean(s.busy[botId]))
  const bot = useBotsStore((s) => s.bots.find((entry) => entry.id === botId))
  const [picking, setPicking] = useState(false)
  const away = Boolean(bot?.lives?.offline)
  useEffect(() => { if (!away) void useBotFileAccess.getState().load(botId) }, [botId, away])
  if (!view) return null
  const store = useBotFileAccess.getState
  const blocked = bot ? botSetupBlock(bot) : undefined
  const off = busy || Boolean(blocked)
  const whole = view.setting.scope.kind === 'wholeComputer'
  const add = (path: string) => store().change(botId, { add: { path, access: 'read' } })
  const addFolder = async () => {
    // A bot of another computer reaches that computer's folders: picked by browsing there.
    if (bot?.lives) return setPicking(true)
    const dir = await window.mousse.dialog.pickFolder({ title: `Choose a folder ${bot?.name ?? 'the bot'} may read`, buttonLabel: 'Choose' })
    if (dir) await add(dir)
  }
  return <div className="bot-file-access" data-testid="bot-file-access" aria-busy={busy || undefined}>
    {view.entries.map((entry) => <FileAccessRow key={`${entry.kind}:${entry.path}`} entry={entry} off={off} blocked={blocked}
      onAccess={(access) => void store().change(botId, { access: { path: entry.kind === 'wholeComputer' ? 'wholeComputer' : entry.path, access } })}
      onRemove={() => void store().change(botId, { remove: entry.kind === 'wholeComputer' ? 'wholeComputer' : entry.path })} />)}
    {!whole && <div className="settings-item bot-file-access-add">
      <button type="button" className="settings-btn" disabled={off} title={blocked ?? 'Read only to start'} onClick={() => void addFolder()}>
        <FolderPlus size={14} aria-hidden />Add folder…
      </button>
      <button type="button" className="settings-btn" disabled={off} title={blocked ?? "Read only to start. Mousse's own data stays closed."}
        onClick={() => void store().change(botId, { add: { path: view.platform === 'win32' ? 'C:\\' : '/', scope: 'wholeComputer', access: 'read' } })}>
        <Monitor size={14} aria-hidden />Whole computer
      </button>
    </div>}
    {view.commandLines.length > 0 && <div className="bot-file-access-commands">
      {view.commandLines.map((line) => <p key={line}>{line}</p>)}
    </div>}
    {note && <p className="bot-file-access-note" role="status">{note}</p>}
    {picking && bot?.lives && <RemoteProjectDialog
      deviceName={bot.lives.name}
      recents={[]}
      title={`Choose a folder on ${bot.lives.name}`}
      submitLabel="Choose"
      browse={(path) => sourceControlClient.browse(bot.lives!.node, path)}
      onSubmit={async (dir) => {
        await add(dir)
        const failed = useBotFileAccess.getState().notes[botId]
        if (failed) return failed
        setPicking(false)
        return undefined
      }}
      onClose={() => setPicking(false)} />}
  </div>
}

const ACCESS_OPTIONS: ReadonlyArray<{ value: BotFileAccessLevel; label: string }> = [
  { value: 'read', label: fileAccessWords('read') },
  { value: 'readWrite', label: fileAccessWords('readWrite') }
]

/** One place the bot reaches: its name left; its access, or Read only / Read and write and Remove, right. */
function FileAccessRow({ entry, off, blocked, onAccess, onRemove }: {
  entry: BotFileAccessEntry
  off: boolean
  blocked: string | undefined
  onAccess(access: BotFileAccessLevel): void
  onRemove(): void
}) {
  const titleId = useId()
  const own = entry.kind === 'files' || entry.kind === 'scratch'
  const name = entry.kind === 'files' ? 'Files folder' : entry.kind === 'scratch' ? 'Working folder' : entry.kind === 'wholeComputer' ? 'Whole computer' : entry.path
  const tip = own ? `${entry.path}. Always read and write.` : entry.kind === 'wholeComputer' ? "Everything your account reaches, except Mousse's own data." : entry.path
  return <div className={`settings-item bot-file-access-row${entry.unavailable ? ' is-unavailable' : ''}`} data-testid="bot-file-access-row" data-kind={entry.kind}>
    <div className="settings-item-text"><span className="settings-item-title" id={titleId} title={tip}>{name}</span></div>
    <div className="settings-item-control">
      {own ? <span className="bot-file-access-value">{fileAccessWords('readWrite')}</span>
        : entry.unavailable ? <span className="bot-file-access-value is-warn" title="Not on this computer now, or another drive is under the same letter">Unavailable</span>
          : <span title={blocked}><Segmented<BotFileAccessLevel> value={entry.access} options={ACCESS_OPTIONS} ariaLabelledBy={titleId} disabled={off}
            onChange={(next) => { if (next !== entry.access) onAccess(next) }} /></span>}
      {!own && <button type="button" className="settings-icon-btn" disabled={off} title={blocked ?? 'Remove'} aria-label={`Remove ${name}`} onClick={onRemove}>
        <X size={14} aria-hidden />
      </button>}
    </div>
  </div>
}
