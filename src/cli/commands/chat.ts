import type { ParsedArgs } from '../parseArgs'
import { randomUUID } from 'node:crypto'
import { flagBool, flagString } from '../parseArgs'
import type { WorkflowChatRun } from '../../shared/workflowChat'
import { WORKFLOW_UUID_PATTERN } from '../../shared/workflows'
import { waitForWorkflowRun } from './workflow'
import { isInteractiveStdin, readStdinIfPiped, shouldUseReadlineTerminal } from '../parseArgs'
import { exitWithError, writeError, writeOutput } from '../output'
import {
  closeMmsContext,
  loadOrchestratorThread,
  openMms,
  resolveThreadId
} from '../mmsContext'
import { runInteractiveChat } from '../interactive/runInteractive'
import { isQualifiedId } from '../../shared/threadRef'
import { shortThreadId } from '../../shared/threadSelection'
import { waitForRemoteReply, type RemoteReply } from '../remoteReply'
import { createInterface } from 'readline'

export async function runChat(args: ParsedArgs): Promise<void> {
  const { globals, positional } = args
  const stdinText = await readStdinIfPiped()
  const messageParts = [...positional]
  if (stdinText) {
    messageParts.unshift(stdinText)
  }
  const message = messageParts.join(' ').trim()
  if (message.startsWith('/') && !message.startsWith('//')) {
    const request = args.flags.get('request-id')
    const error = globals.provider || globals.model || globals.apiKey
      ? 'Provider, model and API-key overrides are not supported on slash invocations; configure the agent or workflow before running it.'
      : request !== undefined && (typeof request !== 'string' || !WORKFLOW_UUID_PATTERN.test(request))
        ? '--request-id requires a UUID.'
        : args.flags.has('wait') && args.flags.has('no-wait')
          ? 'Choose --wait or --no-wait.'
          : undefined
    if (error) { writeError(error, globals.mode); process.exitCode = 2; return }
  }

  const wantInteractive =
    !globals.print && isInteractiveStdin() && !stdinText

  if (wantInteractive) {
    const ctx = await openMms(globals)
    // --private always starts a new private thread: it never continues one that other devices can see.
    const privateChat = flagBool(args.flags, 'private')
    const threadId = privateChat ? null : await resolveThreadId(ctx, globals)
    try {
      await runInteractiveChat({
        client: ctx.client,
        mode: globals.mode,
        initialThreadId: threadId,
        initialMessage: message || undefined,
        ...(privateChat ? { privateChat: true } : {})
      })
    } finally {
      await closeMmsContext(ctx)
    }
    return
  }

  if (!message && globals.print) {
    exitWithError('No message provided.', globals.mode)
  }
  if (!message) {
    exitWithError(
      'Provide a message, use -p/--print for non-interactive mode, or run on a TTY for interactive chat.',
      globals.mode
    )
  }

  const ctx = await openMms(globals)
  const client = ctx.client
  const threadId = await resolveThreadId(ctx, globals)
  // A thread on another computer (`<computer id>:<thread id>`) is loaded by that computer when the message reaches it.
  if (!isQualifiedId(threadId)) await loadOrchestratorThread(ctx, threadId)

  const trimmed = message.trim()

  if (trimmed === '/stop' || trimmed.startsWith('/stop ')) {
    const tid = threadId
    if (!tid) {
      writeOutput(globals.mode, { stopped: false, message: 'No thread specified.' })
      await closeMmsContext(ctx)
      return
    }
    const res = await client.request<{ ok: boolean }>('orchestrator.abort', {
      threadId: tid
    })
    writeOutput(
      globals.mode,
      globals.mode === 'json'
        ? { stopped: res.ok, message: res.ok ? 'Stop requested.' : 'Nothing to stop.' }
        : res.ok
          ? 'Stop requested.'
          : 'Nothing to stop — no in-flight turn.',
      (data: unknown) => String(data)
    )
    await closeMmsContext(ctx)
    return
  }

  if (trimmed.startsWith('/steer ') || trimmed === '/steer') {
    const steerText = trimmed.replace(/^\/steer\s*/, '').trim()
    if (!steerText) {
      exitWithError('Usage: mousse-cli /steer <prompt>', globals.mode)
    }
    let tid = threadId
    if (!tid) {
      const threads = await client.request<{ threads: { id: string; archivedAt?: string }[] }>(
        'threads.list'
      )
      tid = threads.threads.find((t) => !t.archivedAt)?.id ?? null
    }
    if (!tid) {
      exitWithError('No thread to steer.', globals.mode)
    }
    const res = await client.request<{ ok: boolean; steered?: boolean; queued?: boolean }>(
      'orchestrator.steer',
      { threadId: tid, text: steerText, source: 'cli' }
    )
    writeOutput(
      globals.mode,
      globals.mode === 'json'
        ? { steered: res.steered, queued: res.queued, text: steerText, threadId: tid }
        : res.ok
          ? `Steer accepted: ${steerText}`
          : 'No active turn to steer.',
      (data: unknown) => String(data)
    )
    await closeMmsContext(ctx)
    return
  }

  // --private always starts a new private thread, never one named by --session or --continue.
  let tid = flagBool(args.flags, 'private') ? undefined : threadId
  if (!tid) {
    const created = await client.request<{ thread: { id: string } }>('threads.create', {
      name: 'CLI Chat',
      // A private thread stays on this computer (`Thread.localOnly`).
      ...(flagBool(args.flags, 'private') ? { localOnly: true } : {})
    })
    tid = created.thread.id
  }

  // The run the message started, once the thread's computer has said which: Ctrl+C then stops only that run, never a
  // newer one. Until then it stops the thread, as before.
  let sentRun: string | undefined
  const onSigInt = (): void => {
    void client.request('orchestrator.abort', { threadId: tid, ...(sentRun ? { runId: sentRun } : {}) }).then((r) => {
      if ((r as { ok?: boolean }).ok) {
        process.stderr.write(sentRun ? '\nStop requested (Ctrl+C). Waiting for the turn to end…\n' : '\nStop requested for the thread (Ctrl+C). Waiting for the turn to abort…\n')
      }
    })
  }
  process.on('SIGINT', onSigInt)
  const requestId = flagString(args.flags, 'request-id') ?? randomUUID()
  let response: { error?: import('../../shared/errors').AppErrorShape; message?: string; actions?: unknown[]; queued?: boolean; workflowRun?: WorkflowChatRun; runId?: string }
  let remote: RemoteReply | undefined
  try {
    response = await client.request('orchestrator.send', {
      threadId: tid,
      content: message,
      requestId,
      // `--request-id` names the send: running the command again with it answers with the same run.
      clientRequestId: requestId,
      source: 'cli'
    })
    // A thread on another computer answers once the turn has started there: its reply is waited for there. Ctrl+C
    // still stops the turn (above), and the wait then ends with how it ended.
    if (isQualifiedId(tid) && !response.queued && !response.error && !response.message && !response.workflowRun && response.runId) {
      sentRun = response.runId
      try {
        remote = await waitForRemoteReply(client, tid, sentRun, { note: (text) => process.stderr.write(`${text}\n`) })
      } catch (error) {
        // The message was accepted there: say so, with what names it, so it is not sent a second time.
        await closeMmsContext(ctx)
        const reason = error instanceof Error ? error.message : String(error)
        if (globals.mode === 'json') writeOutput(globals.mode, { accepted: true, requestId, runId: sentRun, threadId: tid, error: { code: 'reply_unavailable', message: reason } })
        else process.stderr.write(`Sent: the message was accepted there (request ${requestId}, run ${sentRun}), but its reply could not be read: ${reason} Do not send it again; read the reply in Mousse, or run this command again with --request-id ${requestId}.\n`)
        process.exitCode = 3
        return
      }
    }
  } catch (error) {
    await closeMmsContext(ctx)
    if (!message.startsWith('/')) throw error
    writeError((error instanceof Error ? error.message : String(error)) + ' Request ID: ' + requestId, globals.mode)
    process.exitCode = 2
    return
  } finally {
    process.off('SIGINT', onSigInt)
  }

  if (response.workflowRun) {
    const run = response.workflowRun
    writeOutput(globals.mode, { kind: 'accepted', requestId, ...run })
    if (!flagBool(args.flags, 'no-wait')) {
      const abort = new AbortController()
      const cancel = () => abort.abort()
      process.on('SIGINT', cancel)
      try { process.exitCode = await waitForWorkflowRun(client, run.profileId, run.runId, { emit: (event) => writeOutput(globals.mode, event), signal: abort.signal }, true) }
      finally { process.off('SIGINT', cancel); await closeMmsContext(ctx) }
    } else await closeMmsContext(ctx)
    return
  }

  if (remote?.outdated) process.stderr.write(`Sent. Update Mousse on ${remote.outdated.name} to see its reply here.\n`)
  if (remote?.fullChars) process.stderr.write('(The reply is longer than this; the rest is in the thread in Mousse.)\n')
  const reply = remote ? remote.text : response.message
  const error = response.error ?? (remote?.error ? { code: 'run_not_completed', message: remote.error } : undefined)
  writeOutput(
    globals.mode,
    globals.mode === 'json'
      ? {
          message: reply,
          actions: response.actions,
          queued: response.queued,
          ...(error ? { error } : {}),
          requestId,
          threadId: tid,
          source: 'cli'
        }
      : response.queued
        ? `(queued for thread ${shortThreadId(tid)}) ${message}`
        : reply ?? '',
    (data: unknown) => String(data)
  )
  if (remote?.error && globals.mode !== 'json') process.stderr.write(`Error: ${remote.error}\n`)

  if (error) process.exitCode = 2
  await closeMmsContext(ctx)
}

export async function promptLine(question: string, secret = false): Promise<string> {
  if (!isInteractiveStdin()) {
    return ''
  }

  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: shouldUseReadlineTerminal()
  })
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close()
      resolve(secret ? answer : answer)
    })
  })
}

export async function promptSelect(
  question: string,
  options: Array<{ id: string; label: string }>
): Promise<string | null> {
  if (!isInteractiveStdin() || options.length === 0) return options[0]?.id ?? null
  process.stderr.write(`${question}\n`)
  options.forEach((o, i) => process.stderr.write(`  ${i + 1}. ${o.label}\n`))
  const answer = await promptLine('Choice: ')
  const n = Number(answer)
  if (Number.isFinite(n) && n >= 1 && n <= options.length) {
    return options[n - 1].id
  }
  return options.find((o) => o.id === answer || o.label === answer)?.id ?? null
}
