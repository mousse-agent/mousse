/**
 * Interactive CLI chat over the daemon protocol only (no embedded MMS).
 * readline loop: send, stream events, /usage, /stop, /steer, /threads, /exit.
 */

import { createInterface } from 'readline'
import { createHash, randomUUID } from 'node:crypto'
import { ensureWindowsConsoleTty, shouldUseReadlineTerminal, type OutputMode } from '../parseArgs'
import type { DaemonClient } from '../daemonClient'
import type { ContextUsageSnapshot } from '../../shared/types'
import {
  handleInteractiveSlash,
  type InteractiveCommandContext,
  type InteractiveSessionState,
  type SessionModel
} from './sessionCommands'
import {
  classifySigint,
  createSigintState,
  DEFAULT_SIGINT_EXIT_WINDOW_MS
} from './sigintSemantics'
import { canUsePiTui, loadPiTui } from './piTui'
import { alwaysOption, describeApproval, handleApprovalCommand, type PendingApproval } from './approvals'
import { isQualifiedId } from '../../shared/threadRef'
import { shortThreadId } from '../../shared/threadSelection'

export interface InteractiveChatOptions {
  client: DaemonClient
  mode: OutputMode
  initialThreadId: string | null
  initialMessage?: string
  /** Start a new private thread (`Thread.localOnly`) instead of reusing one. */
  privateChat?: boolean
}

export async function runInteractiveChat(opts: InteractiveChatOptions): Promise<void> {
  const { client, initialThreadId, initialMessage } = opts
  let threadId = initialThreadId

  if (!threadId && !opts.privateChat) {
    const list = await client.request<{ threads: { id: string; archivedAt?: string }[] }>(
      'threads.list'
    )
    threadId = list.threads.find((t) => !t.archivedAt)?.id ?? null
  }
  if (!threadId) {
    const created = await client.request<{ thread: { id: string } }>('threads.create', {
      name: 'CLI session',
      ...(opts.privateChat ? { localOnly: true } : {})
    })
    threadId = created.thread.id
  }

  // A thread on another computer (`<computer id>:<thread id>`) is kept in view while the session shows it, so its
  // replies and requests stream here as they do to a window; the lease ends with this connection.
  let focused: string | null = null
  const show = async (id: string): Promise<void> => {
    if (focused && focused !== id) await client.request('threads.focus', { threadId: focused, focused: false }).catch(() => undefined)
    focused = null
    if (isQualifiedId(id)) {
      await client.request('threads.focus', { threadId: id, focused: true })
      focused = id
    }
    await client.request('thread.snapshot', { threadId: id })
  }

  await show(threadId)
  await client.client.subscribe(0).catch(() => undefined)

  const state: InteractiveSessionState = {
    threadId,
    modelOverride: undefined
  }

  let turnActive = false
  let shuttingDown = false
  const fifo: string[] = []
  const pendingRequests = new Map<string, string>()
  let drainChain: Promise<void> = Promise.resolve()

  let tuiWriteLine: ((line: string) => void) | null = null
  const writeLine = (line: string): void => {
    if (tuiWriteLine) tuiWriteLine(line)
    else process.stdout.write(`${line}\n`)
  }

  // Stream protocol events for this thread.
  const unsub = client.client.onEvent((ev) => {
    if (ev.threadId && ev.threadId !== state.threadId) return
    if (ev.type === 'thread.message') {
      const msg = (ev.data as { message?: { role?: string; content?: string } })?.message
      if (msg?.content) {
        const role = msg.role ?? 'assistant'
        writeLine(role === 'user' ? `you> ${msg.content}` : msg.content)
      }
    }
    // A saved approval request: show what it asks, why, and how to answer it from here.
    if (ev.type === 'questions.pending') {
      const entry = ev.data as PendingApproval
      if (entry?.approval && entry.requestId) {
        for (const line of describeApproval(entry)) writeLine(line)
        const short = entry.requestId.slice(0, 8)
        const always = entry.questions.some((question) => alwaysOption(question)) ? `, /approve always ${short} to allow it for this thread` : ''
        writeLine(`  /approve ${short} to allow once${always}, /deny ${short} [reason] to deny`)
      }
    }
    if (ev.type === 'turn.started') turnActive = true
    if (
      ev.type === 'turn.completed' ||
      ev.type === 'turn.interrupted' ||
      ev.type === 'turn.aborted'
    ) {
      turnActive = false
    }
  })

  const refreshTurn = async (): Promise<boolean> => {
    if (!state.threadId) return false
    try {
      const snap = await client.request<{
        activeTurn?: { active?: boolean; running?: boolean }
      }>('thread.snapshot', { threadId: state.threadId })
      const active = Boolean(snap.activeTurn?.active || snap.activeTurn?.running)
      turnActive = active
      return active
    } catch {
      return turnActive
    }
  }

  const listThreads = async (): Promise<Array<{ id: string; name?: string }>> => {
    // The other computers' threads too, by the ids that select them (`<computer id>:<thread id>`), as a window lists them.
    const res = await client.request<{ threads: { id: string; name?: string }[] }>(
      'threads.list',
      { otherComputers: true }
    )
    return res.threads
  }

  const listModels = async (): Promise<
    Array<{ id: string; label: string; models: Array<{ id: string; label: string }> }>
  > => {
    const res = await client.request<{
      options: {
        llmProviders: Array<{
          id: string
          label: string
          models: Array<{ id: string; label: string }>
        }>
      }
    }>('settings.getOptions')
    return res.options.llmProviders
  }

  // sessionCommands is sync; keep a small cache refreshed before slash handling.
  let threadCache: Array<{ id: string; name?: string }> = []
  let modelCache: Awaited<ReturnType<typeof listModels>> = []
  let contextUsage: ContextUsageSnapshot | null = null
  let globalModel: SessionModel = { llmProvider: 'mock', model: 'mock' }

  const refreshCaches = async (): Promise<void> => {
    threadCache = await listThreads()
    modelCache = await listModels()
    try {
      const s = await client.request<{
        settings: { provider: SessionModel }
      }>('settings.get')
      const { instanceId, llmProvider, model, effort, name } = s.settings.provider
      globalModel = { ...(instanceId ? { instanceId } : {}), llmProvider, model, ...(effort ? { effort } : {}), ...(name ? { name } : {}) }
    } catch {
      /* keep prior */
    }
    try {
      contextUsage = state.threadId
        ? await client.request<ContextUsageSnapshot>('orchestrator.contextUsage', {
            threadId: state.threadId
          })
        : null
    } catch {
      contextUsage = null
    }
    await refreshTurn()
  }

  const buildCtx = (): InteractiveCommandContext => ({
    state,
    listThreads: () => threadCache,
    listModels: () => modelCache,
    getGlobalModel: () => globalModel,
    getContextUsage: () => contextUsage,
    setGlobalModel: (model: SessionModel) => {
      globalModel = model
      void client.request('settings.set', {
        partial: { provider: { instanceId: model.instanceId, llmProvider: model.llmProvider, model: model.model } }
      })
    },
    isTurnActive: () => turnActive,
    abortTurn: () => {
      if (!state.threadId) return false
      void client.request('orchestrator.abort', { threadId: state.threadId })
      turnActive = false
      return true
    },
    steerTurn: (text: string) => {
      if (!state.threadId) return false
      void client.request('orchestrator.steer', {
        threadId: state.threadId,
        text,
        source: 'cli'
      })
      return true
    },
    bindThread: (id: string) => {
      state.threadId = id
      void show(id).catch((err: unknown) => writeLine(`Error: ${err instanceof Error ? err.message : String(err)}`))
    },
    setModelOverride: (override) => {
      state.modelOverride = override
      if (override) {
        void client.request('settings.set', {
          partial: {
            provider: { instanceId: override.instanceId, llmProvider: override.llmProvider, model: override.model }
          }
        })
      }
    }
  })

  const sendMessage = async (content: string): Promise<void> => {
    if (!state.threadId) return
    if (await refreshTurn() && !content.startsWith('/')) {
      fifo.push(content)
      writeLine(`(queued) ${content}`)
      return
    }
    turnActive = true
    const targetThreadId = state.threadId
    const signature = createHash('sha256').update(JSON.stringify([targetThreadId, content])).digest('hex')
    const requestId = pendingRequests.get(signature) ?? randomUUID()
    pendingRequests.set(signature, requestId)
    if (pendingRequests.size > 32) pendingRequests.delete(pendingRequests.keys().next().value!)
    try {
      const res = await client.request<{ message?: string; queued?: boolean }>(
        'orchestrator.send',
        {
          threadId: targetThreadId,
          content,
          requestId,
          source: 'cli'
        }
      )
      pendingRequests.delete(signature)
      if (res.queued) {
        writeLine(`(queued for ${targetThreadId.slice(0, 8)}) ${content}`)
      } else if (res.message) {
        writeLine(res.message)
      }
    } catch (err) {
      writeLine(`Error: ${err instanceof Error ? err.message : String(err)}${content.startsWith('/') ? ` Request ID: ${requestId}` : ''}`)
    } finally {
      turnActive = false
      if (fifo.length > 0) {
        const next = fifo.shift()!
        drainChain = drainChain.then(() => sendMessage(next))
      }
    }
  }

  await refreshCaches()

  let closeUi = (): void => undefined
  let startReadlinePrompt = (): void => undefined
  let resolveDone: (() => void) | null = null
  const done = new Promise<void>((resolve) => { resolveDone = resolve })

  const handleLine = async (line: string): Promise<void> => {
    const text = line.trim()
    if (!text) return
    if (/^\/(approve|deny)(\s|$)/i.test(text) && state.threadId) {
      try {
        const reply = await handleApprovalCommand(text, client, state.threadId)
        if (reply) writeLine(reply)
      } catch (err) {
        writeLine(`Error: ${err instanceof Error ? err.message : String(err)}`)
      }
      return
    }
    if (text.startsWith('/')) {
      await refreshCaches()
      const result = handleInteractiveSlash(text, buildCtx())
      if (!result.handled) { await sendMessage(text); return }
      if (result.reply) writeLine(result.reply)
      if (result.exit) {
        shuttingDown = true
        closeUi()
        resolveDone?.()
        return
      }
      if (text.startsWith('/stop') && state.threadId) {
        await client.request('orchestrator.abort', { threadId: state.threadId })
      } else if (text.startsWith('/steer ')) {
        const steerText = text.replace(/^\/steer\s*/, '').trim()
        if (state.threadId && steerText) {
          await client.request('orchestrator.steer', { threadId: state.threadId, text: steerText, source: 'cli' })
        }
      } else if ((text.startsWith('/thread') || text.startsWith('/threads')) && text.split(/\s+/).length > 1 && state.threadId) {
        await client.request('thread.snapshot', { threadId: state.threadId })
      }
      return
    }
    await sendMessage(text)
  }

  const pi = canUsePiTui() ? await loadPiTui() : null
  if (pi) {
    const tui = new pi.TUI(new pi.ProcessTerminal())
    const transcript = new pi.Container()
    const editor = new pi.Editor(tui, {
      borderColor: (s) => `\x1b[38;5;39m${s}\x1b[0m`,
      selectList: {
        selectedPrefix: (s) => `\x1b[36m${s}\x1b[0m`, selectedText: (s) => `\x1b[1m${s}\x1b[0m`,
        description: (s) => `\x1b[2m${s}\x1b[0m`, scrollInfo: (s) => `\x1b[2m${s}\x1b[0m`, noMatch: (s) => s
      }
    })
    tui.addChild(transcript)
    tui.addChild(new pi.Spacer(1))
    tui.addChild(editor)
    tuiWriteLine = (line) => {
      transcript.addChild(new pi.Text(line, 1, 0))
      tui.requestRender()
    }
    editor.onSubmit = (text) => { editor.setText(''); void handleLine(text) }
    tui.addInputListener((data) => {
      if (pi.matchesKey(data, 'ctrl+c')) {
        onSigInt()
        return { consume: true }
      }
      return undefined
    })
    tui.setFocus(editor)
    closeUi = () => tui.stop()
    tui.start()
  } else {
    ensureWindowsConsoleTty()
    if (typeof process.stdin.resume === 'function') process.stdin.resume()
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      // After ensureWindowsConsoleTty(), interactive Electron consoles report isTTY.
      // On Windows Electron, stay cooked so the console host echoes keys.
      terminal: shouldUseReadlineTerminal()
    })
    closeUi = () => rl.close()
    const prompt = (): void => {
      if (shuttingDown) return
      rl.question('> ', (line) => { void handleLine(line).finally(prompt) })
    }
    rl.on('close', () => resolveDone?.())
    startReadlinePrompt = prompt
  }

  if (initialMessage?.trim()) await handleLine(initialMessage.trim())
  writeLine(`Mousse — thread ${state.threadId ? shortThreadId(state.threadId) : undefined}  /help for commands  Ctrl+C stops; twice exits`)

  startReadlinePrompt()

  const sigint = createSigintState()
  function onSigInt(): void {
    if (classifySigint(sigint) === 'exit') {
      shuttingDown = true
      closeUi()
      resolveDone?.()
    } else if (state.threadId) {
      void client.request('orchestrator.abort', { threadId: state.threadId }).then(() => writeLine('Stop requested.'))
    }
  }
  process.on('SIGINT', onSigInt)
  await done
  process.off('SIGINT', onSigInt)
  unsub()
  closeUi()
}
