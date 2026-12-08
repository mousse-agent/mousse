import { useEffect, useMemo, useState } from 'react'
import type { BotAskCard } from '../../../shared/bots/personal/chat'
import { askScopePath, driveOf, fileAccessWords, type BotFileAccessLevel, type BotFileAskScope } from '../../../shared/bots/personal/fileAccess'
import { useBotFileAccess } from '../../stores/botFileAccessStore'
import { Select, type SelectOption } from '../ui/Select'

/**
 * A folder ask as quick replies under the bot's bubble (docs/bots.md "File access"): the bot's reason, how far to allow
 * it (the folder, its drive or the whole computer, starting at the folder), and Read only, Read and write or Don't allow.
 * Read only and Read and write change the bot's file access on its computer with the ask's id (`bots.fileAccess.set`),
 * which answers the card there; Don't allow is the ask's Not now. Once answered, the chat shows a quiet line instead.
 */
export function BotFileAskReplies({ botId, ask, onDecline }: {
  botId: string
  ask: BotAskCard & { files: NonNullable<BotAskCard['files']> }
  /** Don't allow: the ask's Not now (`bots.asks.answer`). */
  onDecline(): Promise<unknown> | void
}) {
  const view = useBotFileAccess((s) => s.views[botId])
  const [scope, setScope] = useState<BotFileAskScope>('folder')
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<string | undefined>()
  useEffect(() => { void useBotFileAccess.getState().load(botId) }, [botId])
  const { folder, access: asked, reason } = ask.files
  const platform = view?.platform ?? (/^[A-Za-z]:/.test(folder) ? 'win32' : 'posix')
  const scopes = useMemo(() => {
    const options: Array<SelectOption<BotFileAskScope>> = [{ value: 'folder', label: askScopePath(folder, 'folder', platform) }]
    const drive = driveOf(folder, platform)
    // Its drive only when that is more than the folder, and not the whole computer already ("/").
    if (drive !== askScopePath(folder, 'folder', platform) && drive !== '/') options.push({ value: 'drive', label: `All of ${drive}` })
    options.push({ value: 'wholeComputer', label: 'Whole computer' })
    return options
  }, [folder, platform])
  const allow = async (access: BotFileAccessLevel) => {
    setBusy(true)
    setRefused(undefined)
    try {
      setRefused(await useBotFileAccess.getState().answer(botId, ask.askId, folder, scope, access))
    } finally {
      setBusy(false)
    }
  }
  const decline = async () => {
    setBusy(true)
    try { await onDecline() } finally { setBusy(false) }
  }
  return <div className="bot-ask-replies bot-file-ask">
    {reason && <p className="bot-file-ask-note">{reason}</p>}
    <Select<BotFileAskScope> value={scope} options={scopes} onChange={setScope} size="small" variant="menu" ariaLabel="How far to allow" className="bot-file-ask-scope"
      disabled={busy} title="Allow this folder, its drive or the whole computer" />
    <div className="bot-ask-buttons" data-mousse-decision="" role="group" aria-label={`Answer: ${ask.title}`}>
      {(['read', 'readWrite'] as const).map((access) => <button key={access} type="button" className={access === asked ? 'is-primary' : undefined} disabled={busy}
        onClick={() => void allow(access)}>{fileAccessWords(access)}</button>)}
      <button type="button" disabled={busy} onClick={() => void decline()}>Don't allow</button>
    </div>
    {refused && <p className="bot-file-ask-refused" role="alert">{refused}</p>}
  </div>
}
