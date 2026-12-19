import type { TabControls, TabControl } from '../../browser/TabControl'
import { NetError } from '../../../shared/net'
import { BrowserHostTransportError, type BrowserHostFrame, type BrowserHostInput, type BrowserHostLiveTab } from '../../../shared/browserHostTransport'
import type { RpcContext } from '../../net/contracts'

export interface BotBrowserSource {
  controls: TabControls
  latestTarget?(owned: BrowserHostLiveTab[]): string | undefined
  list(signal: AbortSignal): Promise<BrowserHostLiveTab[]>
  owns(botId: string, threadId: string): boolean
  input(threadId: string, tabId: string, version: number, input: BrowserHostInput, signal: AbortSignal): Promise<void>
  capture(threadId: string, tabId: string, signal: AbortSignal): Promise<BrowserHostFrame>
  /** Closes a tab (a person's close from another device, #3170). */
  close?(threadId: string, tabId: string, signal: AbortSignal): Promise<void>
  /** Notifies the host that a person closed a tab remotely so waiting runs wake up immediately. */
  personClosed?(threadId: string, tabId: string, runId: string | null): void
}

/** A viewer asks for another picture only after displaying the last. No watch or frame survives a call. */
export async function botBrowserView(
  source: BotBrowserSource,
  botId: string,
  selected: string | undefined,
  context: RpcContext,
  checkAccess: () => boolean
) {
  const { signal } = context
  const all = await source.list(signal)
  checkAccess()
  const owned = all.filter(tab => source.owns(botId, tab.threadId))
  const preferred = selected ?? source.latestTarget?.(owned)
  const page = owned.find(tab => tab.id === preferred) ?? (selected ? undefined : owned.at(-1))
  // The phone needs display labels and opaque tab ids only. Keep URLs and internal thread ids here.
  // Bound the labels even on a profile with hundreds of tabs and non-ASCII titles.
  const labels = owned.slice(-48)
  if (page && !labels.includes(page)) labels[0] = page
  const tabs = labels.map(({ id, title, url }) => ({
    id, title: title && title !== url ? Array.from(title).slice(0, 64).join('') : url ? new URL(url).hostname.slice(0, 64) : 'New tab'
  }))
  if (!page) return { tabs }
  const check = () => {
    signal.throwIfAborted()
    checkAccess()
    if (!source.owns(botId, page.threadId)) throw new NetError('stream_unknown')
  }
  check()
  const connection = context.connection
  const control = connection && checkAccess() ? source.controls.observe(page.id, page.documentVersion) : undefined
  const epoch = control?.current.epoch
  let frame: BrowserHostFrame
  try {
    frame = await source.capture(page.threadId, page.id, signal)
  } catch (error) {
    check()
    if (error instanceof BrowserHostTransportError && error.code === 'busy') throw new NetError('rate_limited')
    throw error
  }
  if (frame.tabId !== page.id || frame.threadId !== page.threadId) throw new NetError('stream_unknown')
  // Progress and terminal headers share the 64 KiB Net limit. Wait for each write before sending the next.
  const size = 40 * 1024
  let parts = 0
  for (let offset = 0; offset < frame.data.length; offset += size) {
    check()
    await context.progress({ part: parts++, data: frame.data.slice(offset, offset + size) })
  }
  check()
  const interactive = connection && !connection.aborted && control && checkAccess() &&
    control.current.epoch === epoch && source.controls.matching(page.id, frame.documentVersion) === control
  const ask = interactive ? askOf(control) : undefined
  return { tabs, frame: {
    tabId: page.id, mimeType: frame.mimeType, width: frame.width, height: frame.height,
    documentVersion: frame.documentVersion, parts,
    ...(interactive ? { control: status(control, connection) } : {}),
    ...(ask ? { ask } : {})
  } }
}

function status(control: TabControl, connection: AbortSignal) {
  const state = control.current
  return { epoch: state.epoch, held: state.kind === 'human' && state.connection === connection }
}

function askOf(control: TabControl) {
  const open = control.openAsk
  return open ? { requestId: open.askId, reason: open.reason } : undefined
}

export async function botBrowserControl(
  source: BotBrowserSource,
  botId: string,
  action: { tabId: string; epoch: number; documentVersion: number } &
    ({ op: 'take' | 'release' | 'close' } | { op: 'resume'; requestId: string } | { op: 'input'; input: BrowserHostInput }),
  context: RpcContext,
  checkAccess: () => void
) {
  const { connection, signal } = context
  if (!connection || connection.aborted) throw new NetError('forbidden')
  const tabs = await source.list(signal)
  signal.throwIfAborted()
  connection.throwIfAborted()
  checkAccess()
  const page = tabs.find(tab => tab.id === action.tabId)
  if (!page || !source.owns(botId, page.threadId)) throw new NetError('stream_unknown')
  const control = source.controls.matching(page.id, page.documentVersion)
  if (!control || page.documentVersion !== action.documentVersion) throw new NetError('conflict')
  // A person closes the bot's tab (#3170): on the page and control epoch they saw, never one another person holds.
  if (action.op === 'close') {
    const now = control.current
    if (now.epoch !== action.epoch) throw new NetError('conflict', 'Refresh the browser view before trying again.')
    if (now.kind === 'human' && now.connection !== connection) throw new NetError('conflict', 'Someone else is using the page.', { details: { reason: 'held_elsewhere' } })
    if (!source.close) throw new NetError('conflict', 'Browser unavailable')
    const runId = now.kind === 'agent' || now.kind === 'asked' ? now.runId
      : now.kind === 'human' || now.kind === 'paused' ? now.interrupted : null
    await source.close(page.threadId, page.id, signal)
    control.close()
    source.personClosed?.(page.threadId, page.id, runId)
    checkAccess()
    return { epoch: control.current.epoch, held: false }
  }
  try {
    if (action.op === 'input') {
      const ownership = control.humanInput(connection, action.epoch)
      const active = AbortSignal.any([signal, connection, ownership])
      await source.input(page.threadId, page.id, page.documentVersion, action.input, active)
      active.throwIfAborted()
    } else if (action.op === 'take') control.takeOver(connection, action.epoch)
    else if (action.op === 'resume') {
      const current = control.current
      if (current.kind === 'asked' && current.epoch === action.epoch && current.askId === action.requestId) {
        control.resume(action.epoch)
      } else {
        control.answer(connection, action.epoch, action.requestId)
      }
    }
    else control.handBack(connection, action.epoch)
  } catch {
    throw new NetError('conflict', 'Refresh the browser view before trying again.')
  }
  checkAccess()
  return status(control, connection)
}
