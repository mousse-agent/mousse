import { useEffect, useRef, type ReactNode } from 'react'
import { computerFailureLine } from '../../../shared/bridge/computerErrors'
import { Laptop, Monitor } from '../../lib/icons'
import { UNKNOWN_COMPUTER_NAME, isOtherComputer, useComputers } from '../../lib/computers'
import { attachBotTerminal, botTerminalHome, useBotTerminals, type BotTerminal } from '../../stores/botTerminalsStore'
import { Select, type SelectOption } from '../ui/Select'
import { DelayedLoader } from '../ui/DelayedLoader'
import { AskFullButton } from '../AskFullButton'

/**
 * A bot's Terminal view in its side panel: a thin bar (the computer the shell runs on, and the bot's folder there) over
 * the same xterm a thread's terminal uses. The shell, its state and its xterm are the store's (`botTerminalsStore`);
 * this view only shows one, so it can come and go with its tab.
 */

/** The picker's value for this computer. */
const HERE = ''

export interface BotTerminalComputer {
  node: string
  name: string
  online: boolean
}

/** The other computers a bot's terminal can run on, by the one rule every computer picker uses, with their status. */
export function useBotTerminalComputers(): readonly BotTerminalComputer[] {
  const { devices, byNode } = useComputers()
  return devices
    .filter(isOtherComputer)
    .map((device) => ({ node: device.node, name: byNode[device.node]?.name ?? device.name, online: byNode[device.node]?.online ?? false }))
}

/** What a terminal tab is called: "Terminal" here, "Terminal · Mac mini" on another computer. */
export function botTerminalTabLabel(computerName: string | null): string {
  return computerName ? `Terminal · ${computerName}` : 'Terminal'
}

/** The bot's folder, shortened to its end: `…\bots\files\<botId>`, `~/…/bots/files/<botId>`. The whole path is its tooltip. */
export function shortFolder(path: string): string {
  const sep = path.includes('\\') ? '\\' : '/'
  const parts = path.split(sep)
  if (parts.length <= 4) return path
  return `…${sep}${parts.slice(-3).join(sep)}`
}

export function BotTerminalView({ terminalId, onOpenElsewhere }: {
  terminalId: string
  /** A running shell keeps its computer: picking another opens a new terminal tab there. */
  onOpenElsewhere(node: string | null): void
}) {
  const terminal = useBotTerminals((state) => state.terminals[terminalId])
  const computers = useBotTerminalComputers()
  const hostRef = useRef<HTMLDivElement>(null)

  // Shown while this view is: the shell and its output go on when the tab is switched or the panel closes.
  useEffect(() => {
    const host = hostRef.current
    if (!host || !terminal) return
    return attachBotTerminal(terminalId, host)
  }, [terminalId, Boolean(terminal)])

  if (!terminal) return null
  const name = terminal.node ? computers.find((entry) => entry.node === terminal.node)?.name ?? UNKNOWN_COMPUTER_NAME : 'This computer'
  // A bot of another computer has its files folder there alone: its terminal stays on that computer, with no picker.
  const pinned = botTerminalHome(terminal.botId) !== null

  const options: SelectOption[] = [
    { value: HERE, textValue: 'This computer', label: <span className="bot-terminal-computer"><Laptop size={14} aria-hidden />This computer</span> },
    ...computers.map((entry): SelectOption => ({
      value: entry.node,
      textValue: entry.name,
      label: <span className="bot-terminal-computer">
        <Monitor size={14} aria-hidden />{entry.name}
        {!entry.online && <span className="bot-terminal-offline">Offline</span>}
      </span>
    }))
  ]
  const pick = (value: string) => {
    const node = value === HERE ? null : value
    if (node === terminal.node) return
    if (terminal.state === 'live') onOpenElsewhere(node)
    else useBotTerminals.getState().move(terminal.id, node)
  }

  // A running shell on a computer that went offline: its output stays, and it goes on when that computer is back.
  const away = terminal.state === 'live' && terminal.node !== null && computers.find((entry) => entry.node === terminal.node)?.online === false

  return <div className="bot-terminal" data-state={terminal.state}>
    <div className="bot-terminal-bar">
      {/* With no other computer there is nothing to pick: the bar names the folder alone. */}
      {computers.length > 0 && !pinned && <Select variant="menu" size="small" className="bot-terminal-select" ariaLabel="Computer"
        value={terminal.node ?? HERE} options={options} onChange={pick}
        renderValue={() => <span className="bot-terminal-computer">{terminal.node ? <Monitor size={14} aria-hidden /> : <Laptop size={14} aria-hidden />}{name}</span>} />}
      {terminal.folder && <span className="bot-terminal-folder" title={terminal.folder}>{shortFolder(terminal.folder)}</span>}
    </div>
    <div className="terminal-panel">
      <div className="terminal-container" ref={hostRef}>
        <BotTerminalNotice terminal={terminal} name={name} pinned={pinned} />
      </div>
      {away && <div className="terminal-ended" role="status"><span>{name} is offline</span></div>}
      {terminal.state === 'ended' && <div className="terminal-ended">
        <span>Ended</span>
        <button type="button" className="settings-btn bot-terminal-action" onClick={() => useBotTerminals.getState().restart(terminal.id)}>Restart</button>
      </div>}
    </div>
  </div>
}

/** What a terminal that has no shell yet shows in its place: one line and one action. */
function BotTerminalNotice({ terminal, name, pinned }: { terminal: BotTerminal; name: string; pinned: boolean }) {
  const store = useBotTerminals.getState()
  const action = (label: string, run: () => void) => <button type="button" className="settings-btn bot-terminal-action" onClick={run}>{label}</button>
  let line: ReactNode
  let button: ReactNode
  switch (terminal.state) {
    case 'live':
    case 'ended':
      return null
    case 'starting':
      // This computer's shell starts at once: only a loader, and only if it is slow.
      if (!terminal.node) return <div className="terminal-empty bot-terminal-notice"><DelayedLoader label="Starting the terminal" size="small" /></div>
      line = <>
        <DelayedLoader label={`Connecting to ${name}`} size="small" />
        <p>Connecting to {name}…</p>
      </>
      // Cancel takes it back to the computer it was on; a terminal that stays on one computer has none (its tab closes it).
      if (!pinned) button = action('Cancel', () => store.cancel(terminal.id))
      break
    case 'offline':
      line = <p>{name} is offline</p>
      button = action('Retry', () => store.restart(terminal.id))
      break
    case 'denied':
      // That computer decides who may open a terminal there.
      line = <p>A terminal needs Full on {name}</p>
      // Once it is given there, the same tab tries again; the picker moves it to another computer.
      button = <>
        {terminal.node && <AskFullButton node={terminal.node} className="settings-btn bot-terminal-action" />}
        {action('Retry', () => store.restart(terminal.id))}
      </>
      break
    case 'update':
      line = <p>Update Mousse on {name} to open a terminal there</p>
      button = action('Retry', () => store.restart(terminal.id))
      break
    case 'failed':
      line = <p>{terminal.failure ? computerFailureLine(terminal.failure, name) : terminal.error}</p>
      button = action('Retry', () => store.restart(terminal.id))
      break
  }
  return <div className="terminal-empty bot-terminal-notice" role="status">{line}{button}</div>
}
