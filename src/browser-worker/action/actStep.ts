import type { BrowserAction, BrowserActionOutcome, BrowserActionRequest, BrowserActionResult, BrowserArtifactMetadata, BrowserObservation, BrowserWaitCondition } from '../../shared/browser/types'
import { classifyOpenedPage, type BrowserNavigation } from '../../shared/browser/navigation'
import type { CdpTransport } from '../cdp/transport'
import { fail } from '../errors'
import type { ObservedNode } from '../observation/ReferenceStore'
import { NO_PROGRESS_MESSAGE, type RepeatedActionTracker } from '../session/progress'
import { labelledControl, prepareActionableTarget, readFilledText, type ActionableTarget } from './actionability'
import { isFileInputTarget, readOpenedPageSigns, type ActionDispatched } from './dispatch'
import { watchAgentChoosers, withChooserGuidance, type AgentChooserWatch } from './fileChooser'
import type { JournalPhase } from './journal'
import { actionOutcome, fillReadBack, UNCHECKED_ACTION_MESSAGE } from './outcome'

/**
 * One agent action, from its checked request to its result, for both browsers: Mousse's own Chrome (`ManagedSession`)
 * and the in-app tab (`AttachedPageSession`). The step is the same in both: journal the intent, resolve the target,
 * send the input, read a fill back, observe, refuse a repeat that changed nothing, wait for `expected`, and say what was
 * confirmed. What differs stays in each session, behind four hooks: how a target is found and made ready (`prepare`),
 * how input reaches the page (`send`: the person's take-over, the in-app keyboard fence, how a page loads), how the page
 * is read (`observe`) and how an `expected` state is matched (`matches`). The checks before a step (the person's lease,
 * a dialog left open) and what a failure means (preempted, taken over) stay with the session too.
 */

export type ResolvedTarget = ActionableTarget | { from: ActionableTarget; to: ActionableTarget }

/** What a session's `send` did. */
export interface ActSent {
  effect?: ActionDispatched
  /** How a navigation went (navigate, back, forward, reload): ready or still loading, and what the page shows. */
  navigation?: BrowserNavigation
  /** The page confirmed a navigation loaded. A function reads it from the observation after the step (a hash change). */
  loaded?: boolean | ((observation: BrowserObservation) => boolean)
  /** Files the step downloaded. */
  downloads?: BrowserArtifactMetadata[]
}

export interface ActStep<Node> {
  request: BrowserActionRequest
  /** Aborts on the call's Stop, or when the person cuts in. */
  signal: AbortSignal
  /** The connection the step's page speaks on: fill read-backs and file choosers use it. */
  cdp(): CdpTransport
  /** The tab's own session: input with no element goes there. */
  pageSessionId: string
  /** The session's in-flight record: `dispatched` turns true the moment before input goes, and never back. */
  progress: { dispatched: boolean }
  repeats: RepeatedActionTracker
  journal(phase: JournalPhase, dispatched: boolean, outcome?: BrowserActionOutcome): void | Promise<void>
  /** A person who holds the tab's file chooser (their view answers it) keeps it when the step ends. */
  keepChoosers(): boolean
  /** Resolves the target and does what comes before input (the cursor, image points checked again). Sends nothing. */
  prepare(): Promise<{ target?: ResolvedTarget; expectedNode?: Node }>
  /** Sends the input. `choosers` starts the step's file-chooser watch, which the step ends however it ends. */
  send(target: ResolvedTarget | undefined, actionSessionId: string, choosers: () => Promise<AgentChooserWatch>): Promise<ActSent>
  observe(): Promise<BrowserObservation>
  matches(observation: BrowserObservation, expected: BrowserWaitCondition, node: Node | undefined): boolean | Promise<boolean>
}

function notCancelled(signal: AbortSignal): void {
  if (signal.aborted) fail('cancelled', 'Action cancelled before dispatch')
}

/**
 * Runs one step. A failure is thrown as it came; `progress.dispatched` tells the session whether input may have reached
 * the page. `verified` only when something read the effect back (`actionOutcome`).
 */
export async function runActStep<Node>(step: ActStep<Node>): Promise<BrowserActionResult> {
  const { request, signal } = step
  const action = request.action
  let choosers: AgentChooserWatch | undefined
  try {
    await step.journal('intent', false)
    notCancelled(signal)
    const { target, expectedNode } = await step.prepare()
    notCancelled(signal)
    step.progress.dispatched = true
    await step.journal('dispatched', true)
    const actionSessionId = target && 'from' in target
      ? target.from.cdpSessionId === target.to.cdpSessionId
        ? target.from.cdpSessionId
        : (fail('unsupported', 'Cross-frame drag is not certified'), step.pageSessionId)
      : target?.cdpSessionId ?? step.pageSessionId
    const sent = await step.send(target, actionSessionId, async () => choosers ??= await watchAgentChoosers(step.cdp(), {
      sessionIds: [...new Set([step.pageSessionId, actionSessionId])],
      // An upload on a button: only the targeted frame's chooser takes the files.
      upload: action.type === 'upload' && target && !('from' in target) && !isFileInputTarget(target)
        ? { sessionId: target.cdpSessionId, ...(target.frameId ? { frameId: target.frameId } : {}) }
        : undefined,
      keep: () => step.keepChoosers()
    }))
    if (action.type === 'drag') await new Promise((resolve) => setTimeout(resolve, 100))
    // A fill is read back once, as the field shows it: never typed again (the text may already be in). A saved
    // password's fill is never read back: its message would quote the password to the agent, whatever the field says it is.
    const filled = action.type === 'fill' && !('secret' in action) && target && !('from' in target) && !target.secret
      ? fillReadBack(action.text, await readFilledText(step.cdp(), target.cdpSessionId, target.objectId, signal))
      : undefined
    const observation = await step.observe()
    if (step.repeats.record(action, observation) && !request.expected) fail('no_progress', NO_PROGRESS_MESSAGE)
    const navigation = sent.navigation ? { navigation: sent.navigation } : {}
    if (request.expected && !(await step.matches(observation, request.expected, expectedNode))) {
      await step.journal('outcome', true, 'unverified')
      return {
        requestId: request.requestId, outcome: 'unverified', dispatched: true, observation, artifactIds: [],
        code: 'timeout', message: withChooserGuidance('Expected state was not observed', action, choosers), ...navigation
      }
    }
    const loaded = typeof sent.loaded === 'function' ? sent.loaded(observation) : sent.loaded === true
    const outcome = actionOutcome(action, { readBack: filled?.matched, stateRead: sent.effect?.stateRead, loaded, expected: Boolean(request.expected) })
    const message = withChooserGuidance(undefined, action, choosers) ?? filled?.message ?? (outcome === 'unverified' ? UNCHECKED_ACTION_MESSAGE : undefined)
    const downloads = sent.downloads ?? []
    await step.journal('outcome', true, outcome)
    return {
      requestId: request.requestId, outcome, dispatched: true, observation,
      artifactIds: [...(observation.screenshot ? [observation.screenshot.artifactId] : []), ...downloads.map((item) => item.artifactId)],
      ...(downloads.length ? { artifacts: downloads } : {}),
      ...(message ? { message } : {}),
      ...navigation
    }
  } finally {
    // Success, failure, a Stop or a takeover alike: the browser's own file chooser comes back.
    await choosers?.stop()
  }
}

/** The actions that put a value in a field. */
const FIELD_ACTIONS = new Set<BrowserAction['type']>(['fill', 'type', 'select'])

/**
 * An observed element made ready for an action. A form action on a label's words, which observations list beside the
 * field they name, goes to that field. An upload goes to a file input that may be hidden (observations list those too).
 */
export async function actionableElement(cdp: CdpTransport, sessionId: string, node: ObservedNode, action: BrowserAction, signal?: AbortSignal): Promise<ActionableTarget> {
  const control = FIELD_ACTIONS.has(action.type) ? await labelledControl(cdp, sessionId, node.backendNodeId, signal) : undefined
  return prepareActionableTarget(cdp, sessionId, control ? { ...node, backendNodeId: control } : node, signal,
    action.type === 'upload' ? { fileInput: true } : undefined)
}

/**
 * A navigation's outcome for a browser that follows it by its load event (the in-app tab): ready once the page loaded,
 * else still loading, with what the page shows as notes (`classifyOpenedPage`), as Mousse's own Chrome reports it.
 * Facts only: a page that opened is never a failure.
 */
export async function loadedPageNavigation(cdp: CdpTransport, sessionId: string, frameId: string | undefined, url: string, ready: boolean): Promise<BrowserNavigation> {
  const signs = frameId ? await readOpenedPageSigns(cdp, sessionId, frameId).catch(() => undefined) : undefined
  const notes = signs ? classifyOpenedPage({ ...signs, url: signs.url ?? url }).notes : []
  return { url, state: ready ? 'ready' : 'loading', ...(notes.length ? { notes } : {}) }
}
