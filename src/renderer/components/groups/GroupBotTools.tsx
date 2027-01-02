import { useCallback, useEffect, useRef, useState } from 'react'
import type { GroupInfo } from '../../../shared/groups'
import type { GroupToolsCalls, GroupToolsChange } from '../../../shared/groupTools'
import { X } from '../../lib/icons'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { AboutPage, Row } from '../bots/AgentSettingsParts'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Select } from '../ui/Select'

type Listed = GroupToolsCalls['groups.channelTools.list'][1]
type Tools = GroupToolsChange['tools']
const request = <M extends keyof GroupToolsCalls>(method: M, input: GroupToolsCalls[M][0]) =>
  window.mousse.platformRequest.request(method as never, input as never) as Promise<GroupToolsCalls[M][1]>
const keyOf = ({ serverId, tool }: { serverId: string; tool: string }) => JSON.stringify([serverId, tool])
const plain = (tools: Tools): Tools => tools.map(({ serverId, tool, digest }) => ({ serverId, tool, digest }))

function why(code: unknown): string {
  if (code === 'not_confirmed') return 'Not changed: it was not confirmed.'
  if (code === 'stale_revision' || code === 'readers_changed') return 'Something changed meanwhile. Check it and try again.'
  if (code === 'not_available') return 'This tool isn’t there any more.'
  if (code === 'unprotected') return 'This needs secure storage on this computer. Check that it’s available and unlocked.'
  if (code === 'access_denied') return 'Only the bot’s owner can change this.'
  return 'Can’t check this Group right now. Try again.'
}

/**
 * The owner's MCP tools that their bot may use in this channel when another of their bots asks it, or while others read
 * along. A change is made for exactly the people and tools shown here, and refused when either is another by then.
 */
export function GroupBotTools({ view, bot, onBack }: { view: GroupView; bot: GroupInfo['bots'][number]; onBack: () => void }) {
  const { groupId, myMemberId: memberId, revision, members } = view.group
  const { channelId, name: channel } = view.channel
  const online = useGroupsStore((s) => s.online)
  const [listed, setListed] = useState<Listed>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const asks = useRef(0)

  const load = useCallback(async () => {
    const ask = ++asks.current
    try {
      const now = await request('groups.channelTools.list', { groupId, channelId, memberId, botId: bot.botId })
      if (ask !== asks.current) return
      setListed(now)
      setError(undefined)
    } catch (failure) {
      if (ask === asks.current) setError(why((failure as { code?: unknown } | null)?.code))
    }
  }, [groupId, channelId, memberId, bot.botId])
  useEffect(() => {
    void load()
    // An answer that comes after this closed, or for a Group that changed since, is not shown.
    return () => void asks.current++
  }, [load, revision, online])

  const save = async (tools: Tools, removing?: true) => {
    if (!listed) return
    setBusy(true)
    setError(undefined)
    let failed: string | undefined
    try {
      await request('groups.channelTools.save', {
        groupId, channelId, memberId, botId: bot.botId, account: listed.account, opId: crypto.randomUUID().replaceAll('-', ''),
        expectedVersion: listed.bot.version ?? null, readers: listed.readers, tools: plain(tools), ...(removing ? { removing } : {})
      })
    } catch (failure) {
      failed = why((failure as { code?: unknown } | null)?.code)
    }
    await load()
    setError(failed)
    setBusy(false)
  }

  const tools = listed?.bot.tools ?? []
  const changed = listed?.bot.readersChanged === true
  const on = new Set(tools.filter(({ state }) => state === 'on').map(keyOf))
  const others = (listed?.readerIds ?? []).filter((id) => id !== memberId).map((id) => members.find((one) => one.memberId === id)?.name ?? 'somebody new')
  const locked = busy || !online
  const left = (listed?.available ?? []).filter((tool) => !on.has(keyOf(tool)))
  return (
    <AboutPage id="tools" title="Tools" onBack={onBack}>
      <p className="group-agent-note">
        For {bot.name} in #{channel} when another of your bots asks it.
        {others.length ? ` What it finds is read by ${others.join(', ')} too.` : ''}
      </p>
      {/* Such a turn gets none of them until the Group says who may ask for that (`permit` with `tools`). */}
      <p className="group-agent-note">This doesn’t work yet: when another of your bots asks, {bot.name} gets none of these tools.</p>
      {error && <p role="alert" className="group-agent-note">{error}</p>}
      {!listed && !error && <DelayedLoader label="Loading tools" />}
      {changed && (
        <div className="group-agent-notice" role="alert">
          <p>Other people read this channel now, so these are off.</p>
          <button type="button" className="settings-btn" disabled={busy} onClick={() => void save([], true)}>Remove all</button>
          <button type="button" className="settings-btn" disabled={locked} onClick={() => void save(tools.filter(({ state }) => state === 'on'))}>Turn on again</button>
        </div>
      )}
      {tools.map((tool) => (
        <Row
          key={keyOf(tool)}
          title={tool.tool}
          desc={tool.serverName}
          {...(tool.state === 'on' ? {} : { status: { text: tool.state === 'changed' ? 'Changed, add it again' : 'Not available', tone: 'warn' as const } })}
        >
          {!changed && (
            <button type="button" className="settings-icon-btn" title="Remove" aria-label={`Remove ${tool.tool} of ${tool.serverName}`} disabled={busy}
              onClick={() => void save(tools.filter((one) => one !== tool), true)}>
              <X size={14} aria-hidden />
            </button>
          )}
        </Row>
      ))}
      {listed && !tools.length && <p className="group-agent-note">None yet.</p>}
      {listed && !changed && !!left.length && (
        <Select
          value=""
          placeholder="Add a tool"
          ariaLabel="Add a tool"
          disabled={locked}
          options={left.map((tool) => ({ value: keyOf(tool), label: `${tool.serverName} · ${tool.tool}` }))}
          onChange={(key) => {
            const tool = left.find((one) => keyOf(one) === key)
            if (tool) void save([...tools.filter((one) => keyOf(one) !== key), tool])
          }}
        />
      )}
    </AboutPage>
  )
}
