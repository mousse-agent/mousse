import { useState } from 'react'
import type { BotAskCard } from '../../../shared/bots/personal/chat'
import { BOT_SERVER_OPEN_BROWSER, botServerOpenOnPort, forwardUrl, serverAskHostPort } from '../../../shared/bots/personal/localServers'
import { useBotSandbox } from '../../stores/botSandboxStore'
import { openExternalUrl } from '../pullRequestPanelLogic'

/**
 * A server ask as quick replies under the bot's bubble (docs/plans/bot-sandbox-setting.md "Local servers"): the bot's
 * reason, then Open in browser (a free port on the bot's computer, opened in the browser of this window when it is that
 * computer), Open on port N (the port it asked for, else the same as inside) or Don't allow. Both opens answer the card
 * on the bot's computer (`bots.sandbox.forward` with the ask's id); Don't allow is the ask's Not now. A forward shows,
 * and is closed, under Local servers in the Sandbox dialog.
 */
export function BotServerAskReplies({ botId, ask, local, onDecline }: {
  botId: string
  ask: BotAskCard & { server: NonNullable<BotAskCard['server']> }
  /** The bot runs on this computer: its browser is the one to open. */
  local: boolean
  /** Don't allow: the ask's Not now (`bots.asks.answer`). */
  onDecline(): Promise<unknown> | void
}) {
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<{ text: string; bad: boolean } | undefined>()
  const { port, reason } = ask.server
  const hostPort = serverAskHostPort(ask.server)
  const open = async (to: 'browser' | number) => {
    setBusy(true)
    setSaid(undefined)
    try {
      const result = await useBotSandbox.getState().forward(botId, { open: { port, to } }, ask.askId)
      if (result.refused) setSaid({ text: result.refused, bad: true })
      else if (result.opened && to === 'browser') {
        // Its address is on the bot's computer: this window's browser reaches it only there.
        if (local) openExternalUrl(forwardUrl(result.opened))
        else setSaid({ text: `Open ${forwardUrl(result.opened)} on its computer.`, bad: false })
      }
    } finally {
      setBusy(false)
    }
  }
  const decline = async () => {
    setBusy(true)
    try { await onDecline() } finally { setBusy(false) }
  }
  return <div className="bot-ask-replies bot-server-ask">
    {reason && <p className="bot-file-ask-note">{reason}</p>}
    <div className="bot-ask-buttons" data-mousse-decision="" role="group" aria-label={`Answer: ${ask.title}`}>
      <button type="button" className="is-primary" disabled={busy} onClick={() => void open('browser')}>{BOT_SERVER_OPEN_BROWSER}</button>
      <button type="button" disabled={busy} title={`Opens it at 127.0.0.1:${hostPort} on its computer`} onClick={() => void open(hostPort)}>{botServerOpenOnPort(hostPort)}</button>
      <button type="button" disabled={busy} onClick={() => void decline()}>Don't allow</button>
    </div>
    {said && <p className={said.bad ? 'bot-file-ask-refused' : 'bot-file-ask-note'} role={said.bad ? 'alert' : 'status'}>{said.text}</p>}
  </div>
}
