import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GroupBotBindingRecord, GroupBotTool } from '../../../shared/groups'
import { SettingsRow, Switch } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'

/** What sharing each tool with a Group can give away, in one line. */
function risk(tool: GroupBotTool): string {
  if (tool.kind === 'web') return 'Searches and opens pages. Words from the channel can reach those sites.'
  if (tool.kind === 'app') return `Reads your ${tool.name}, never changes it. Anyone who can mention the bot can ask what is in it.`
  const names = (tool.folders ?? []).map((path) => path.split(/[\\/]/).filter(Boolean).pop() ?? path)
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
  const [tools, setTools] = useState<GroupBotTool[] | null>(null)
  const [chosen, setChosen] = useState<string[]>(bound.tools ?? [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    void (request('groups.bots.bindings.tools', { mousseBotId: bound.mousseBotId }) as Promise<{ tools: GroupBotTool[] }>)
      .then((result) => active && setTools(result.tools))
      .catch(() => active && setError(`Couldn’t read what ${name} can use. Close this and try again.`))
    return () => {
      active = false
    }
  }, [bound.mousseBotId, name, request])

  async function save() {
    setBusy(true)
    setError(null)
    try {
      // Only what is shown here: something chosen earlier that the bot no longer has does not come back by itself.
      const kept = (tools ?? []).map((tool) => tool.id).filter((id) => chosen.includes(id))
      // As it is now: who may mention it can have changed since this opened, and must not change back.
      const { bindings } = (await request('groups.bots.bindings.list', {})) as { bindings: GroupBotBindingRecord[] }
      const now = bindings.find((b) => b.groupId === bound.groupId && b.botId === bound.botId)
      if (now?.mousseBotId !== bound.mousseBotId) throw new Error('changed')
      const { groupId, botId, mousseBotId, allowed } = now
      await request('groups.bots.bindings.set', { groupId, botId, mousseBotId, allowed, tools: kept })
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
      {error && <p role="alert">{error}</p>}
    </Modal>,
    document.body
  )
}
