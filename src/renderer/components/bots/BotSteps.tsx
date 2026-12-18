import { useContext } from 'react'
import type { BotWatcherCard } from '../../../shared/bots/personal/cards'
import type { BotChip } from '../../../shared/bots/personal/chat'
import type { ClickModifiers } from '../../lib/sidePanelOpen'
import { isBotStartedThread, showBotSideThread } from '../../lib/sideThreadActions'
import { selectThread } from '../../lib/threadActions'
import { useAppStore } from '../../stores/appStore'
import { stepText } from './botChatShape'
import { chatThreadId } from './BotFiles'
import { BotFilesContext } from './botFilesHost'

/** Shows a thread the bot started, messaged or stopped, with its project's threads in the sidebar. */
function openThread(threadId: string, botId: string, event: ClickModifiers, started: boolean): void {
  if ((started || isBotStartedThread(botId, threadId)) && showBotSideThread(botId, threadId, event)) return
  useAppStore.getState().revealThreadsSidebarView('projects')
  void selectThread(threadId).catch(() => undefined)
}

/**
 * What a reply's work did, opened from its "Worked for" line: one plain line per step, never a tool log. A thread the
 * bot started, messaged or stopped offers Open; its hover is the first line of what the bot sent there. Work on a
 * model of its own names it on hover. Finished background commands open to their command and last output.
 */
export function BotSteps({ botId, chips, commands }: { botId: string; chips: readonly BotChip[]; commands?: readonly BotWatcherCard[] }) {
  // A bot of another computer names a thread on a chip by its id there, as it does in its words (`chatThreadId`).
  const remote = useContext(BotFilesContext)?.remote === true
  return <>
    {!!chips.length && <ul className="bot-steps">
      {chips.map((chip, index) => {
        const tip = chip.said ? `Sent: ${chip.said}` : chip.title
        return <li key={`${index}:${chip.icon}:${chip.text}`} {...(tip ? { title: tip } : {})}>
          <span>{stepText(chip)}</span>
          {chip.thread && <button type="button" className="bot-step-open" title="Open this thread"
            onClick={(event) => openThread(chatThreadId(chip.thread!, botId, remote, false, useAppStore.getState().threads), botId, event, chip.text === 'started thread')}>Open</button>}
        </li>
      })}
    </ul>}
    {!!commands?.length && <section className="bot-step-commands" aria-label="Completed commands">
      <p>{commands.length === 1 ? '1 command' : `${commands.length} commands`}</p>
      {commands.map(({ watcherId, title, command, result }) => <details key={watcherId}>
        <summary><span>{title}</span><span className="bot-step-command-status">{result?.status ?? 'Ended'}</span></summary>
        <pre><code>{command}</code></pre>
        {result?.tail && <pre aria-label="Last output">{result.tail}</pre>}
      </details>)}
    </section>}
  </>
}
