import { useState } from 'react'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { useBotsStore } from '../../stores/botsStore'
import { BackgroundWorkRowView, useBackgroundWorkNow, type BackgroundLine } from '../BackgroundWorkRow'

/** A bot's live commands are managed above its composer, just as in agent chat. */
export function BotBackgroundWork({ bot }: { bot: Pick<BotSummary, 'id' | 'watchers'> }) {
  const [open, setOpen] = useState(false)
  const count = bot.watchers?.length ?? 0
  const now = useBackgroundWorkNow(open && count > 0)
  if (!bot.watchers?.length) return null

  const watchers = bot.watchers
  const stop = (id: string) => useBotsStore.getState().stopWork(bot.id, id)
  const stopAll = async () => {
    for (const { id } of watchers) await stop(id)
  }
  const lines: BackgroundLine[] = watchers.map(({ id, title, command, lastLine, startedAt }) => ({
    key: id, title, kind: 'Command', tooltip: title, mark: { kind: 'command' }, command, lastLine,
    since: Date.parse(startedAt), stop: () => { void stop(id) }
  }))
  return <BackgroundWorkRowView headline={count === 1 ? '1 command running' : `${count} commands running`}
    lines={lines} open={open} onToggle={() => setOpen(!open)} onStopAll={() => { void stopAll() }} now={now} />
}
