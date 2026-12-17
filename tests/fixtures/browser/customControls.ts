import type { BrowserActionResult, BrowserElement, BrowserObservation, BrowserResolvedArtifact, BrowserSessionRecord, BrowserWorkerRequest, BrowserWorkerResponse } from '../../../src/shared/browser/types'

/**
 * An agent ticks the custom controls on `site/custom-controls.html` in either browser. Each is a real input the page
 * made invisible: laid over the box it draws (`opacity: 0`), or kept 1px and clipped for screen readers with a label
 * the person clicks. Beside them sit controls that must stay refused: one under a modal, one `visibility: hidden`, a
 * disabled one, and a 1px one no label names. `call` is the browser's own request handler (the worker's broker, or
 * the sidebar's attached backend). Each step keeps what the agent got back and what the page then shows.
 */
export interface ControlStep {
  /** The control was in the agent's reading of the page (`visibleOnly`), and how. */
  listed: { visible: boolean; states: string[] } | null
  ok: boolean
  outcome: string | null
  code: string | null
  message: string | null
  scrollY: { before: number; after: number }
  /** The page's own line after the step: `terms=on dark=off ... plan=pro avatar=a.txt`. */
  state: Record<string, string>
}

/** The steps, in the order they run: control, its role, and the action. */
export const CONTROL_STEPS = {
  overlayCheckbox: { name: 'Accept terms', role: 'checkbox', action: { type: 'check', checked: true } },
  overlayRadio: { name: 'Pro', role: 'radio', action: { type: 'check', checked: true } },
  overlaySwitch: { name: 'Dark mode', role: 'switch', action: { type: 'check', checked: true } },
  wrappedLabel: { name: 'Email me updates', role: 'checkbox', action: { type: 'check', checked: true } },
  forLabel: { name: 'Text me offers', role: 'checkbox', action: { type: 'check', checked: true } },
  untickForLabel: { name: 'Text me offers', role: 'checkbox', action: { type: 'check', checked: false } },
  clickWrappedLabel: { name: 'Email me updates', role: 'checkbox', action: { type: 'click' } },
  fileBehindLabel: { name: 'Choose avatar', role: 'button', action: { type: 'upload', files: ['/home/sam/avatar.txt'] } },
  disabledFile: { name: 'Disabled upload', role: 'button', action: { type: 'upload', files: ['/home/sam/avatar.txt'] } },
  fieldsetFile: { name: 'Locked group upload', role: 'button', action: { type: 'upload', files: ['/home/sam/avatar.txt'] } },
  invisibleLabel: { name: 'Invisible label', role: 'checkbox', action: { type: 'check', checked: true } },
  disabled: { name: 'Locked option', role: 'checkbox', action: { type: 'check', checked: true } },
  covered: { name: 'Covered option', role: 'checkbox', action: { type: 'check', checked: true } },
  invisible: { name: 'Ghost option', role: 'checkbox', action: { type: 'check', checked: true } },
  unlabelled: { name: 'Tiny option', role: 'checkbox', action: { type: 'check', checked: true } },
  ordinaryFile: { name: 'Ordinary upload', role: 'button', action: { type: 'upload', files: ['/home/sam/avatar.txt'] } },
  coveredFile: { name: 'Covered ordinary upload', role: 'button', action: { type: 'upload', files: ['/home/sam/avatar.txt'] } }
} as const
export type ControlStepName = keyof typeof CONTROL_STEPS

type Call = (request: BrowserWorkerRequest) => Promise<BrowserWorkerResponse>
type Request = (method: BrowserWorkerRequest['method'], params: Record<string, unknown>) => BrowserWorkerRequest

function pageState(observation: BrowserObservation): Record<string, string> {
  const lines = observation.elements.map((element) => element.name ?? '')
    .filter((name) => name.startsWith('Page state:') || name.startsWith('Upload state:'))
  return Object.fromEntries([...lines.join(' ').matchAll(/(\w+)=(\S+)/g)].map((match) => [match[1]!, match[2]!]))
}

/**
 * `stage`: puts the avatar file where the browser takes uploads from for this session, and says where it is.
 */
export async function tickCustomControls(call: Call, request: Request, opened: { session: BrowserSessionRecord }, stage: (sessionId: string) => Promise<BrowserResolvedArtifact>): Promise<Record<ControlStepName, ControlStep>> {
  const { session } = opened
  const observe = async (visibleOnly: boolean) => {
    const read = await call(request('observe', { sessionId: session.id, visibleOnly }))
    if (!read.ok) throw new Error('observe failed: ' + read.error?.message)
    return read.result as BrowserObservation
  }
  const find = (observation: BrowserObservation, name: string, role: string): BrowserElement | undefined =>
    observation.elements.find((element) => element.role === role && element.name === name)
  const steps = {} as Record<ControlStepName, ControlStep>
  for (const [key, { name, role, action }] of Object.entries(CONTROL_STEPS) as Array<[ControlStepName, typeof CONTROL_STEPS[ControlStepName]]>) {
    const seen = find(await observe(true), name, role)
    const all = await observe(false)
    const target = find(all, name, role)
    const extra = action.type === 'upload' ? { resolvedArtifacts: [await stage(session.id)] } : {}
    const response = target
      ? await call(request('act', {
        requestId: `req_custom_${key}`, sessionId: session.id, tabId: all.tabId, generation: all.generation,
        observationId: all.observationId, controlLeaseId: session.controlLeaseId, timeoutMs: 10_000,
        action: { ...action, ...extra, target: { kind: 'ref', ref: target.ref } }
      }))
      : undefined
    const result = response?.ok ? response.result as BrowserActionResult : undefined
    const after = await observe(false)
    steps[key] = {
      listed: seen ? { visible: true, states: seen.states } : target ? { visible: false, states: target.states } : null,
      ok: response?.ok === true,
      outcome: result?.outcome ?? null,
      code: response && !response.ok ? response.error?.code ?? null : target ? null : 'not_listed',
      message: response?.ok ? result?.message ?? null : response?.error?.message ?? null,
      scrollY: { before: all.viewport.scrollY, after: after.viewport.scrollY },
      state: pageState(after)
    }
  }
  return steps
}
