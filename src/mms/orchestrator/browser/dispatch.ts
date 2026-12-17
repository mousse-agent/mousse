import { digestToolArguments } from '../../agentDefinitions/runtimePolicy'
import type {
  BrowserAutomationTool,
  BrowserToolContext,
  BrowserUploadSource,
  BrowserToolOutput
} from '../../../shared/browser/automation'
import type { BrowserRuntimePort } from '../../../shared/browser/runtime'
import type { ExecutionContext } from '../../../shared/execution/types'
import { BROWSER_PROBLEM_CODES, browserNoteForAgent, browserProblemForAgent, type BrowserNavigation, type BrowserNoteReader, type BrowserProblem } from '../../../shared/browser/navigation'
import { ExecutionPolicyService } from '../../execution/ExecutionPolicyService'
import {
  type BrowserExecutionBinding,
  type HostBrowserTarget,
  isGuiBrowserSource
} from './binding'
import { browserToolCapability, browserToolEffect, isBrowserAutomationTool } from './tools'

const FORGED_HOST_CLAIM_KEYS = new Set([
  'backend',
  'uiTabId',
  'profile',
  'profileId',
  'execution',
  'target',
  'source',
  'threadId',
  'runId',
  'policy',
  'policySnapshotId',
  'cancellationId',
  'actor',
  'turnId',
  'persistent',
  'workspaceId'
])

const MODEL_RESULT_MAX_CHARS = 64 * 1024
const authorizer = new ExecutionPolicyService()

export interface BrowserDispatchResult {
  image?: { data: string; mimeType: 'image/png' }
  text: string
  isError: boolean
  dispatched: boolean
}

export function rejectForgedBrowserHostClaims(name: BrowserAutomationTool, args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return 'Browser tool arguments must be an object.'
  }
  const keys = Object.keys(args)
  const forged = keys.filter((key) => FORGED_HOST_CLAIM_KEYS.has(key))
  if (forged.length > 0) {
    return `Browser tool "${name}" cannot include host authority fields: ${forged.join(', ')}.`
  }
  return undefined
}

export function resolveTrustedBrowserTarget(
  port: BrowserRuntimePort,
  execution: ExecutionContext
): { target?: HostBrowserTarget; error?: string } {
  let resolved: BrowserToolContext['target']
  try {
    resolved = port.resolveTarget(execution)
  } catch (error) {
    return { error: formatBrowserError(error, 'Failed to resolve the host browser target.') }
  }
  if (resolved) {
    return { target: resolved }
  }
  if (isGuiBrowserSource(execution.source)) {
    return {
      error:
        'setup_required: Select an in-app browser tab or an explicit managed session before running browser tools.'
    }
  }
  return { target: { backend: 'managed-chromium' } }
}

export async function dispatchBrowserTool(input: {
  port: BrowserRuntimePort
  binding: BrowserExecutionBinding
  name: string
  args: unknown
  signal?: AbortSignal
  /** The files an upload may take, from the turn the call runs in (`BrowserToolContext.uploads`). */
  uploads?: BrowserUploadSource
}): Promise<BrowserDispatchResult> {
  if (!isBrowserAutomationTool(input.name)) {
    return { text: `Unknown browser tool: ${input.name}`, isError: true, dispatched: false }
  }
  if (input.binding.mode === 'disabled') {
    return { text: 'Browser tools are disabled by /settings/browser/mode.', isError: true, dispatched: false }
  }
  if (input.binding.mode !== 'structured') {
    return {
      text: `Browser mode "${input.binding.mode}" is not implemented by this generic tool loop.`,
      isError: true,
      dispatched: false
    }
  }
  if (input.signal?.aborted) {
    return { text: 'Browser tool dispatch was cancelled.', isError: true, dispatched: false }
  }
  const args = (input.args && typeof input.args === 'object' && !Array.isArray(input.args)
    ? input.args
    : {}) as Record<string, unknown>
  const forged = rejectForgedBrowserHostClaims(input.name, args)
  if (forged) return { text: forged, isError: true, dispatched: false }
  const decision = authorizer.authorize(input.binding.execution, input.binding.policy, {
    toolId: input.name,
    classification: browserToolEffect(input.name, args),
    capability: browserToolCapability(input.name),
    requestDigest: digestToolArguments(args),
    description: input.name
  })
  if (decision.status === 'denied') {
    return {
      text: `Browser tool "${input.name}" is denied by execution policy (${decision.code}).`,
      isError: true,
      dispatched: false
    }
  }
  if (decision.status === 'approval-required') {
    return {
      text: `Browser tool "${input.name}" requires host approval; auto-approve is never defaulted.`,
      isError: true,
      dispatched: false
    }
  }

  // A subagent's call on its parent's session goes to that session: it needs no tab of its own.
  let borrowed: BrowserToolContext['target']
  try { borrowed = input.port.borrowedTarget?.(input.binding.execution, input.name, args) }
  catch (error) { return { text: formatBrowserError(error, 'Failed to resolve the host browser target.'), isError: true, dispatched: false } }
  if (!borrowed) {
    try {
      // A thread agent at the window waits here for a tab of its thread; nothing asks the person.
      await input.port.requestAccess?.(input.binding.execution, input.signal)
    } catch (error) {
      return { text: formatBrowserError(error, 'Browser access request failed.'), isError: true, dispatched: false }
    }
  }
  if (input.name === 'browser_screenshot' && !input.binding.vision) {
    return { text: 'This model does not support image input. Use browser_observe or browser_find instead.', isError: true, dispatched: false }
  }
  const resolved = borrowed ? { target: borrowed } : resolveTrustedBrowserTarget(input.port, input.binding.execution)
  if (resolved.error) return { text: resolved.error, isError: true, dispatched: false }

  const context: BrowserToolContext = {
    execution: input.binding.execution,
    policy: input.binding.policy,
    signal: input.signal,
    vision: input.binding.vision === true,
    target: resolved.target,
    ...(input.uploads ? { uploads: input.uploads } : {})
  }
  // A bot has no sign-in of its own: a page's sign-in form, or a check a person can pass, is its owner's to do.
  const actor = input.binding.execution.actor
  const reader: BrowserNoteReader = actor.kind === 'agent' && actor.definitionId?.startsWith('bot:') ? 'bot' : 'agent'
  try {
    const output = await input.port.dispatch(context, input.name, args)
    // A screenshot's elements repeat what browser_observe gives: left out unless the caller asked for them.
    const compact = input.name === 'browser_screenshot' && args.maxElements === undefined
    const result = formatBrowserToolOutput(output, reader, { omitElements: compact })
    const screenshot = output.observation?.screenshot
    if (input.name === 'browser_screenshot') {
      if (!context.vision || !input.port.readScreenshot || !screenshot || !output.observation) {
        return { text: 'Screenshot image delivery is unavailable for this model or browser session.', isError: true, dispatched: true }
      }
      const observation = output.observation
      try {
        const shot = await input.port.readScreenshot(context, observation.sessionId, screenshot.artifactId)
        result.image = { data: shot.data, mimeType: shot.mimeType }
        if (shot.note) result.text = `${result.text}\n${shot.note}`
      } catch (error) {
        // The screenshot was taken: say why its picture is missing, and where it is saved.
        let saved: string | undefined
        try { saved = input.port.screenshotPath?.(context, observation.sessionId, screenshot.artifactId) } catch { saved = undefined }
        const reason = formatBrowserError(error, 'Screenshot image delivery failed.')
        return { text: `${result.text}\nThe screenshot was taken but its picture could not be attached: ${reason}${saved ? `\nIt is saved at ${saved}` : ''}`, isError: true, dispatched: true }
      }
    } else if (input.name === 'browser_observe' && args.includeScreenshot === true && context.vision && screenshot && output.observation && input.port.readScreenshot) {
      // An observation that asked for a screenshot delivers its image too, never to a model without vision.
      try {
        const shot = await input.port.readScreenshot(context, output.observation.sessionId, screenshot.artifactId)
        result.image = { data: shot.data, mimeType: shot.mimeType }
        if (shot.note) result.text = `${result.text}\n${shot.note}`
      } catch (error) {
        result.text = `${result.text}\n${formatBrowserError(error, 'Screenshot image delivery failed.')}`
      }
    }
    return result
  } catch (error) {
    // A navigation that opened no page, in its class: a bot hears it as a plain fact.
    const problem = (error as { details?: { problem?: BrowserProblem } } | undefined)?.details?.problem
    const text = problem && reader === 'bot' && BROWSER_PROBLEM_CODES[problem.kind]
      ? `${BROWSER_PROBLEM_CODES[problem.kind]}: ${browserProblemForAgent(problem)}`
      : formatBrowserError(error, 'Browser tool dispatch failed.')
    return { text, isError: true, dispatched: true }
  }
}

/**
 * How a page went, for the model, as facts: its state; for a failure, its class; for a page that
 * opened, what it shows; a download it started instead, or the address the tab really ended on.
 * Still loading is no failure.
 */
function navigationForModel(navigation: BrowserNavigation | undefined, reader: BrowserNoteReader): Record<string, unknown> | undefined {
  if (!navigation) return undefined
  const notes = [
    ...(navigation.state === 'loading' ? ['Still loading. This is not a failure: carry on with what is there, or browser_wait with {"type":"document-ready"}.'] : []),
    ...(navigation.download ? [`This address started a download (${navigation.download.name}) instead of opening a page; the tab stays on ${navigation.url}.`] : []),
    ...(navigation.replaced ? [`Another navigation replaced the one to ${navigation.replaced.asked}: the tab is on ${navigation.url}.`] : []),
    ...(navigation.notes ?? []).map((note) => browserNoteForAgent(note, reader))
  ]
  return {
    url: navigation.url,
    state: navigation.state,
    ...(navigation.download ? { download: navigation.download.name } : {}),
    ...(navigation.notes?.length ? { shows: navigation.notes.map((note) => note.kind === 'http-status' ? `http-${note.status}` : note.kind) } : {}),
    ...(notes.length ? { note: notes.join(' ') } : {}),
    ...(navigation.problem ? { problem: BROWSER_PROBLEM_CODES[navigation.problem.kind], ...(navigation.problem.reason ? { reason: navigation.problem.reason } : {}), detail: browserProblemForAgent(navigation.problem) } : {})
  }
}

export function formatBrowserToolOutput(output: BrowserToolOutput, reader: BrowserNoteReader = 'agent', options: { omitElements?: boolean } = {}): BrowserDispatchResult {
  const actionOutcome = output.action?.outcome
  const isError =
    actionOutcome === 'unknown-effect' ||
    actionOutcome === 'failed' ||
    actionOutcome === 'blocked' ||
    output.navigation?.state === 'failed' ||
    output.action?.navigation?.state === 'failed'
  const payload = {
    untrusted: true,
    provenance: 'untrusted-page' as const,
    session: output.session,
    observation: output.observation ? sanitizeObservation(output.observation, options.omitElements) : undefined,
    tabs: output.tabs,
    matches: output.matches,
    observationId: output.observationId,
    truncated: output.truncated,
    generation: output.generation,
    controlLeaseId: output.controlLeaseId,
    action: output.action
      ? {
          requestId: output.action.requestId,
          outcome: output.action.outcome,
          dispatched: output.action.dispatched,
          // A person took the browser over while it ran: whether it took effect (applied, not-applied, unknown).
          ...(output.action.takeover ? { takeover: output.action.takeover } : {}),
          code: output.action.code,
          message: output.action.message,
          navigation: navigationForModel(output.action.navigation, reader),
          observation: output.action.observation ? sanitizeObservation(output.action.observation) : undefined
        }
      : undefined,
    navigation: navigationForModel(output.navigation, reader),
    extraction: output.extraction,
    artifacts: output.artifacts?.map((artifact) => ({
      id: artifact.id,
      mediaType: artifact.mediaType,
      byteLength: artifact.byteLength,
      displayName: artifact.displayName
    })),
    handoff: output.handoff,
    handedBack: output.handedBack
  }
  return {
    text: boundJson(payload),
    isError,
    dispatched: true
  }
}

function sanitizeObservation(observation: NonNullable<BrowserToolOutput['observation']>, omitElements = false): Record<string, unknown> {
  const screenshot = observation.screenshot
  return {
    sessionId: observation.sessionId,
    tabId: observation.tabId,
    generation: observation.generation,
    observationId: observation.observationId,
    documentId: observation.documentId,
    capturedAt: observation.capturedAt,
    url: observation.url,
    title: observation.title,
    viewport: observation.viewport,
    tabs: observation.tabs,
    ...(omitElements
      ? { elementsOmitted: `${observation.elements?.length ?? 0} elements left out; use browser_observe or browser_find for refs.` }
      : { elements: observation.elements }),
    truncated: observation.truncated,
    continuation: observation.continuation,
    warnings: observation.warnings,
    provenance: 'untrusted-page',
    ...(screenshot
      ? {
          screenshot: {
            artifactId: screenshot.artifactId,
            pixelWidth: screenshot.pixelWidth,
            pixelHeight: screenshot.pixelHeight
          }
        }
      : {})
  }
}

function boundJson(value: unknown): string {
  const text = JSON.stringify(value)
  if (text.length <= MODEL_RESULT_MAX_CHARS) return text
  const envelope = (content: string): string => JSON.stringify({
    untrusted: true,
    provenance: 'untrusted-page',
    truncated: true,
    content
  })
  let low = 0
  let high = text.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (envelope(text.slice(0, middle)).length <= MODEL_RESULT_MAX_CHARS) low = middle
    else high = middle - 1
  }
  return envelope(text.slice(0, low))
}

function formatBrowserError(error: unknown, fallback: string): string {
  const record = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : undefined
  const code = typeof record?.code === 'string' ? record.code : undefined
  const message = error instanceof Error
    ? error.message
    : typeof record?.message === 'string'
      ? record.message
      : fallback
  // A message may already start with its code (`invalid_action: ...`): say it once.
  return code && !message.startsWith(`${code}:`) ? `${code}: ${message}` : message
}
