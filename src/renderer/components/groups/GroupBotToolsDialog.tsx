import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { GROUP_TOOL_FOLDERS, GROUP_TOOL_WEB, isGroupMemoryChoice, type GroupBotBindingRecord, type GroupBotTool } from '../../../shared/groups'
import { SettingsRow, Switch } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'

type Shown = GroupBotTool & { missing?: true }

/** What sharing each tool with a Group can give away, in one line. */
function risk(tool: Shown): string {
  if (tool.missing) return 'On, but the bot can’t use it now. It works again when it is back.'
  if (tool.kind === 'web') return 'Searches and opens pages. Words from the channel can reach those sites.'
  if (tool.kind === 'app') return `Reads your ${tool.name}, never changes it. Anyone who can mention the bot can ask what is in it.`
  const parts = (tool.folders ?? []).map((path) => path.split(/[\\/]/).filter(Boolean))
  const last = parts.map((path) => path.at(-1))
  // Two folders of one name are told apart by the folder each is in.
  const names = parts.map((path, i) => (last.indexOf(last[i]) === last.lastIndexOf(last[i]) ? path.at(-1) : path.slice(-2).join('/')))
  return `Reads ${names.join(', ')}. Anyone who can mention the bot can ask for any file there.`
}

/**
 * What one of your bots may use when someone mentions it in this Group (`groups.bots.bindings.tools`): nothing until you
 * switch it on, only from what the bot may already use, and only here.
 */
export function GroupBotToolsDialog({
  name,
  groupName,
  bound,
  online,
  request,
  onClose,
  onSaved
}: {
  name: string
  groupName: string
  bound: GroupBotBindingRecord
  online: boolean
  request: (method: string, input: unknown) => Promise<unknown>
  onClose: () => void
  onSaved: () => void
}) {
  const [tools, setTools] = useState<Shown[] | null>(null)
  const before = bound.tools ?? []
  const [chosen, setChosen] = useState<string[]>(before)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    void (request('groups.bots.bindings.tools', { mousseBotId: bound.mousseBotId }) as Promise<{ tools: GroupBotTool[] }>)
      .then((result) => {
        if (!active) return
        // Something switched on that can't be read now (an app that is not answering) still shows, to be switched off.
        const missing = (bound.tools ?? []).filter((id) => !isGroupMemoryChoice(id) && !result.tools.some((tool) => tool.id === id))
        setTools([...result.tools, ...missing.map((id) => ({ id, kind: 'app' as const, name: id === GROUP_TOOL_WEB ? 'Web' : id === GROUP_TOOL_FOLDERS ? 'Folders' : 'An app', missing: true as const }))])
      })
      .catch(() => active && setError(`Couldn’t read what ${name} can use. Close this and try again.`))
    return () => {
      active = false
    }
  }, [bound.mousseBotId, bound.tools, name, request])

  async function save() {
    setBusy(true)
    setError(null)
    try {
      const { groupId, botId, mousseBotId } = bound
      await request('groups.bots.bindings.tools.set', {
        groupId,
        botId,
        mousseBotId,
        on: chosen.filter((id) => !before.includes(id)),
        off: before.filter((id) => !chosen.includes(id))
      })
      onSaved()
    } catch {
      setError('Couldn’t save. Try again.')
      setBusy(false)
    }
  }

  return createPortal(
    <Modal
      open
      title={`What ${name} can use here`}
      className="group-dialog settings-scope"
      closeDisabled={busy}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="settings-btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="settings-btn ui-btn-primary" disabled={busy || !online || !tools} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      <p>
        Used when someone mentions it in {groupName}. Everyone in the channel reads its answer. Your private chat with it is
        never shared.
      </p>
      {tools?.map((tool) => (
        <SettingsRow
          key={tool.id}
          title={tool.name}
          description={risk(tool)}
          control={
            <Switch
              label={tool.name}
              checked={chosen.includes(tool.id)}
              disabled={busy || !online}
              onChange={(on) => setChosen((ids) => (on ? [...ids, tool.id] : ids.filter((id) => id !== tool.id)))}
            />
          }
        />
      ))}
      {tools?.length === 0 && <p className="group-bot-dialog-note">{name} has nothing it can use in a Group.</p>}
      {!online && <p className="group-bot-dialog-note">Reconnect to change this.</p>}
      {error && <p role="alert">{error}</p>}
    </Modal>,
    document.body
  )
}
