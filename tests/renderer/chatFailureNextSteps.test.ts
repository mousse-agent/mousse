// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { ToolRenderer } from '../../src/renderer/chat/components/agent-elements/tools/tool-renderer'
import { ToolCallsGroup } from '../../src/renderer/chat/components/agent-elements/tools/tool-calls-group'
import { BashToolRow } from '../../src/renderer/chat/components/agent-elements/tools/bash-tool'
import { ErrorMessage } from '../../src/renderer/chat/components/agent-elements/error-message'
import { createTurnActions, TurnActionsContext, type TurnActions } from '../../src/renderer/chat/components/agent-elements/turn-actions'
import { chatStatusFromPhase, errorTitle, mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import type { ChatImageAttachment, ChatMessage } from '../../src/shared/types'
import { RunInterruptedNotice } from '../../src/renderer/chat/components/MousseAgentChatShell'
import { useBugReportStore } from '../../src/renderer/stores/bugReportStore'
import type { TimelineStep } from '../../src/renderer/chat/components/agent-elements/types/timeline'
import { providerRollbackAction } from '../../src/renderer/lib/providerRollback'
import type { InstanceSnapshot, RollbackOffer } from '../../src/shared/harness/status'
import { VERIFICATION_REQUIRED_CODE } from '../../src/shared/harness/verification'
import { VERIFY_URL } from '../fixtures/agyVerification'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const render = (element: ReactElement) => act(() => root.render(element))
const text = () => host.textContent?.replace(/\s+/g, ' ') ?? ''
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

describe('a failed tool', () => {
  it('reads "Failed <tool>" for a generic tool', () => {
    render(createElement(ToolRenderer, { part: { type: 'tool-Read', toolCallId: 'r1', state: 'output-error', input: { file_path: 'src/app.ts' } } }))
    expect(text()).toContain('Failed Read')
    expect(text()).toContain('app.ts')
  })

  it('reads "Failed <tool>" for an MCP tool', () => {
    render(createElement(ToolRenderer, { part: { type: 'tool-mcp__tracker__search_issues', toolCallId: 'm1', state: 'output-error', input: { query: 'crash' } } }))
    expect(text()).toContain('Failed Search Issues')
  })

  it('keeps a title that already says the call failed', () => {
    render(createElement(ToolRenderer, { part: { type: 'tool-Subagent', subagentTool: 'delegate_task', toolCallId: 's1', state: 'output-error', input: {} } }))
    expect(text()).toContain("Couldn't start subagent")
    expect(text()).not.toContain('Failed')
  })

  it('does not say failed for a successful call', () => {
    render(createElement(ToolRenderer, { part: { type: 'tool-Read', toolCallId: 'r1', state: 'output-available', input: { file_path: 'a.ts' }, output: 'x' } }))
    expect(text()).not.toContain('Failed')
  })
})

describe('a tool call group with failures', () => {
  const group = (failed: number) =>
    createElement(ToolCallsGroup, { count: 3, title: 'Ran 3 commands', failed, children: createElement('div', { 'data-testid': 'rows' }, 'rows') })
  const open = () => host.querySelector('[data-testid="rows"]') !== null && !host.querySelector('[hidden] [data-testid="rows"]')

  it('names the failures in the collapsed header', () => {
    render(group(1))
    expect(text()).toMatch(/Ran 3 commands\s*· 1 failed/)
    expect(open()).toBe(false)
  })
})

describe('the turn line of a failed call', () => {
  const at = (s: number) => `2026-11-05T10:00:0${s}.000Z`
  const call = (id: string, status: 'done' | 'failed', s: number): ChatMessage => ({
    id, role: 'system', content: '', timestamp: at(s), kind: 'mcp_tool_call',
    toolCall: { title: 'Read', summary: 'Read', details: [], status: 'complete' },
    activity: { id, callId: id, toolName: 'Read', kind: 'generic', status, startedAt: at(s) } as unknown as ChatMessage['activity'],
  })
  const thread = (...rest: ChatMessage[]): ChatMessage[] => [{ id: 'u1', role: 'user', content: 'Read the config', timestamp: at(0) }, ...rest]
  const show = (messages: ChatMessage[], status: 'ready' | 'error') =>
    render(createElement(MessageList, { messages: mousseToUIMessages(messages), status }))

  it('does not name a failure the agent got past', () => {
    show(thread(call('a', 'failed', 1), call('b', 'done', 2), { id: 'r', role: 'assistant', content: 'Done.', timestamp: at(3) }), 'ready')
    expect(text()).not.toMatch(/· \d+ failed/)
  })

  it('names a failure that ended the turn', () => {
    const error: ChatMessage = { id: 'e', role: 'system', content: 'failed', timestamp: at(3), error: { code: 'orchestrator_turn_failed', message: 'failed' } }
    show(thread(call('a', 'done', 1), call('b', 'failed', 2), error), 'error')
    expect(text()).toMatch(/· 1 failed/)
  })
})

describe('the command row', () => {
  const step = (patch: Partial<Extract<TimelineStep, { type: 'tool-call' }>>) =>
    ({ id: 'b1', type: 'tool-call', toolName: 'Bash', bashCommand: 'npm test', ...patch }) as Extract<TimelineStep, { type: 'tool-call' }>
  const card = (patch: Partial<Extract<TimelineStep, { type: 'tool-call' }>>, isError = false) =>
    createElement(BashToolRow, { step: step(patch), state: 'complete', onComplete: () => {}, isError })

  it('shows no status for a successful command', () => {
    render(card({ bashExitCode: 0 }))
    expect(host.querySelectorAll('svg')).toHaveLength(2) // terminal icon and chevron only
    expect(text()).not.toContain('exit')
  })

  it('shows the exit code of a failed command without expanding', () => {
    render(card({ bashExitCode: 2 }, true))
    expect(text()).toMatch(/^Failed\s*npm test/)
    expect(text()).toContain('exit 2')
  })

  it('copies the command and the output from the expanded row', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(card({ bashExitCode: 0, bashOutput: 'all passed' }))
    act(() => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
    await act(async () => button('Copy command')!.click())
    await act(async () => button('Copy output')!.click())
    expect(writeText.mock.calls).toEqual([['npm test'], ['all passed']])
  })
})

describe('an error in the transcript', () => {
  it('offers Retry when given one', () => {
    const onRetry = vi.fn()
    render(createElement(ErrorMessage, { title: 'Request failed', message: 'Rate limited', onRetry }))
    expect(text()).toContain('Request failed')
    // A text button right after the message, not an icon at the end of the row.
    expect(button('Retry')!.textContent).toBe('Retry')
    expect(button('Retry')!.previousSibling?.textContent).toBe('Rate limited')
    act(() => button('Retry')!.click())
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('has no box and, without a retry, only Report, which the Report button setting hides', () => {
    render(createElement(ErrorMessage, { message: 'Rate limited' }))
    expect([...host.querySelectorAll('button')].map((item) => item.textContent)).toEqual(['Report'])
    expect(host.innerHTML).not.toMatch(/bg-red|border-red/)
    act(() => useBugReportStore.getState().setSettings({ enabled: false }))
    expect(host.querySelector('button')).toBeNull()
    act(() => useBugReportStore.getState().setSettings({ enabled: true }))
  })

  const turn = (id: string, prompt: string): UIMessage[] => [
    { id: `${id}-u`, role: 'user', parts: [{ type: 'text', text: prompt }] },
    { id: `${id}-a`, role: 'assistant', parts: [{ type: 'error', title: 'Request failed', message: 'Overloaded' }] } as unknown as UIMessage
  ]
  const actions = (): TurnActions => ({ retryTitle: () => 'Retry', retry: vi.fn(), continueRun: vi.fn() })
  const list = (value: TurnActions, status: 'ready' | 'streaming') =>
    createElement(TurnActionsContext.Provider, { value }, createElement(MessageList, { messages: [...turn('t1', 'First'), ...turn('t2', 'Second')], status }))

  it('retries the last turn only', () => {
    const value = actions()
    render(list(value, 'ready'))
    expect(host.querySelectorAll('button[aria-label="Retry"]')).toHaveLength(1)
    act(() => button('Retry')!.click())
    expect(value.retry).toHaveBeenCalledWith('t2-u')
  })

  it('offers no Retry while a run streams', () => {
    render(list(actions(), 'streaming'))
    expect(button('Retry')).toBeNull()
  })
})

describe('a failed turn', () => {
  const failedThread: ChatMessage[] = [
    { id: 'u1', role: 'user', content: 'Fix the staging deploy', timestamp: '2026-11-05T10:00:00.000Z' },
    {
      id: 's1',
      role: 'system',
      content: '[provider_request_invalid] The provider could not accept this request.',
      timestamp: '2026-11-05T10:00:01.000Z',
      error: { code: 'provider_request_invalid', message: 'The provider could not accept this request.' }
    }
  ]
  const shown = (
    messages: ChatMessage[],
    send: (content: string, images?: ChatImageAttachment[]) => void,
    images: Pick<Parameters<typeof createTurnActions>[0], 'fetchImage' | 'retryFailed'> = {}
  ) =>
    createElement(
      TurnActionsContext.Provider,
      { value: createTurnActions({ prompt: (id) => messages.find((message) => message.id === id && message.role === 'user'), send, ...images }) },
      createElement(MessageList, { messages: mousseToUIMessages(messages), status: chatStatusFromPhase('failed') })
    )

  it('shows its error in the transcript with Retry', () => {
    render(shown(failedThread, vi.fn()))
    expect(text()).toContain('Provider error')
    expect(text()).toContain('The provider could not accept this request.')
    expect(button('Retry')?.disabled).toBe(false)
  })

  it('shows the provider\'s own status and message, with its reference and Retry on a quiet line under it', () => {
    const refused: ChatMessage[] = [
      failedThread[0],
      {
        id: 's1', role: 'system', timestamp: '2026-11-05T10:00:01.000Z',
        content: '[provider_api_error] 400 · messages.3.content.0: tool_use ids were found without tool_result blocks',
        error: { code: 'provider_api_error', message: '400 · messages.3.content.0: tool_use ids were found without tool_result blocks', details: { provider: 'claude', status: 400, supportId: '1ecec6b5-2610-41b1-80f9-099a6f0732cc' } }
      }
    ]
    render(shown(refused, vi.fn()))
    expect(text()).toContain('Provider error')
    expect(host.querySelector('.an-error-text')!.textContent).toBe('400 · messages.3.content.0: tool_use ids were found without tool_result blocks')
    const meta = host.querySelector('.an-error-meta')!
    expect(meta.textContent).toBe('Reference 1ecec6b5-2610-41b1-80f9-099a6f0732cc' + 'Retry' + 'Report')
    expect(meta.querySelector('button[aria-label="Retry"]')).not.toBeNull()
    expect(text()).not.toContain('Something went wrong')
  })

  it('moves the reference of a generic failure under its message', () => {
    render(createElement(ErrorMessage, { title: 'Request failed', message: 'Something went wrong. Please try again or report this error. Reference: 02fb3fb4-25fb', onRetry: vi.fn() }))
    expect(host.querySelector('.an-error-text')!.textContent).toBe('Something went wrong. Please try again or report this error.')
    expect(host.querySelector('.an-error-meta')!.textContent).toBe('Reference 02fb3fb4-25fbRetryReport')
  })

  it("an app limit says so in Mousse's words and offers ChatGPT's App limits before Retry", () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)
    const limited: ChatMessage[] = [
      failedThread[0],
      {
        id: 's1', role: 'system', timestamp: '2026-11-05T10:00:01.000Z',
        content: '[provider_app_limit] Codex limit for Mousse reached. Your plan may still have usage.',
        error: { code: 'provider_app_limit', message: 'Codex limit for Mousse reached. Your plan may still have usage.', details: { provider: 'codex', retries: { attempt: 5, max: 5 } } }
      }
    ]
    render(shown(limited, vi.fn()))
    expect(text()).toContain('App limit reached')
    expect(text()).not.toContain('retries')
    expect(host.querySelector('.an-error-text')!.textContent).toBe('Codex limit for Mousse reached. Your plan may still have usage.' + 'App limits' + 'Retry' + 'Report')
    const appLimits = [...host.querySelectorAll('button')].find((each) => each.textContent === 'App limits')!
    expect(appLimits.title).toMatch(/App limits/)
    act(() => appLimits.click())
    expect(open).toHaveBeenCalledWith('https://chatgpt.com/settings/usage', '_blank', 'noopener,noreferrer')
  })

  it("an account Google asks to verify offers Google's verify page before Retry, with the link out of the words", () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)
    const words = 'Google asks you to verify your Antigravity account. Open the link to verify, then retry'
    const refused: ChatMessage[] = [
      failedThread[0],
      {
        id: 's1', role: 'system', timestamp: '2026-12-08T20:02:59.000Z',
        content: `[${VERIFICATION_REQUIRED_CODE}] ${words}: ${VERIFY_URL}`,
        error: { code: VERIFICATION_REQUIRED_CODE, message: `${words}: ${VERIFY_URL}`, details: { provider: 'antigravity', status: 403, verifyUrl: VERIFY_URL } }
      }
    ]
    render(shown(refused, vi.fn()))
    expect(text()).not.toContain('accounts.google.com')
    expect(host.querySelector('.an-error-text')!.textContent).toBe(`${words}.` + 'Verify account' + 'Retry' + 'Report')
    const verify = [...host.querySelectorAll('button')].find((each) => each.textContent === 'Verify account')!
    act(() => verify.click())
    expect(open).toHaveBeenCalledWith(VERIFY_URL, '_blank', 'noopener,noreferrer')
  })

  it('offers no Verify account for a link that is not on Google account pages', () => {
    const refused: ChatMessage[] = [
      failedThread[0],
      { id: 's1', role: 'system', timestamp: '2026-12-08T20:02:59.000Z', content: 'x', error: { code: VERIFICATION_REQUIRED_CODE, message: 'Google asks you to verify your Antigravity account. Open the link to verify, then retry: https://evil.example/verify', details: { verifyUrl: 'https://evil.example/verify' } } }
    ]
    render(shown(refused, vi.fn()))
    expect([...host.querySelectorAll('button')].some((each) => each.textContent === 'Verify account')).toBe(false)
  })

  it('titles a failure by what refused it', () => {
    expect(errorTitle({ code: 'provider_api_error' })).toBe('Provider error')
    expect(errorTitle({ code: 'provider_usage_limit' })).toBe('Usage limit reached')
    expect(errorTitle({ code: 'orchestrator_turn_failed' })).toBe('Request failed')
    expect(errorTitle(undefined)).toBe('Request failed')
  })

  it('sends the prompt again through the send path on Retry', () => {
    const send = vi.fn()
    render(shown(failedThread, send))
    act(() => button('Retry')!.click())
    expect(send).toHaveBeenCalledExactlyOnceWith('Fix the staging deploy', undefined)
  })

  // b.png came by name only: an older or large image, or a thread of another computer.
  const withImages: ChatMessage[] = [
    { ...failedThread[0], images: [{ name: 'a.png', mimeType: 'image/png', data: 'AAAA' }, { name: 'b.png', mimeType: 'image/png', data: '' }] },
    failedThread[1]
  ]

  it('sends every image again, fetching one known by name only first', async () => {
    const send = vi.fn()
    const fetchImage = vi.fn(async () => ({ name: 'b.png', mimeType: 'image/png', data: 'BBBB' }))
    render(shown(withImages, send, { fetchImage }))
    await act(async () => button('Retry')!.click())
    expect(fetchImage).toHaveBeenCalledExactlyOnceWith('u1', 1)
    expect(send).toHaveBeenCalledExactlyOnceWith('Fix the staging deploy', [
      { name: 'a.png', mimeType: 'image/png', data: 'AAAA' },
      { name: 'b.png', mimeType: 'image/png', data: 'BBBB' }
    ])
  })

  it('sends nothing when an image cannot be fetched, and names it', async () => {
    const send = vi.fn()
    const retryFailed = vi.fn()
    render(shown(withImages, send, { fetchImage: async () => { throw new Error('Studio is offline.') }, retryFailed }))
    await act(async () => button('Retry')!.click())
    expect(send).not.toHaveBeenCalled()
    expect(retryFailed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('b.png'))
    expect(retryFailed.mock.calls[0]![0]).not.toContain('a.png')
  })

  it('keeps other lines from Mousse out of the transcript', () => {
    expect(mousseToUIMessages([{ id: 's2', role: 'system', content: 'Turn stopped.', timestamp: '2026-11-05T10:00:02.000Z' }])
      .flatMap((message) => message.parts).some((part) => (part as { type: string }).type === 'error')).toBe(false)
  })
})

describe('going back to the CLI version that worked, from a failed turn', () => {
  const failed = (id: string, code: string): ChatMessage[] => [
    { id: `${id}-u`, role: 'user', content: 'Fix the deploy', timestamp: '2026-11-05T10:00:00.000Z' },
    { id: `${id}-s`, role: 'system', content: `[${code}] failed`, timestamp: '2026-11-05T10:00:01.000Z', error: { code, message: 'It failed.' } }
  ]
  const back = () => [...host.querySelectorAll('button')].filter((entry) => entry.textContent?.startsWith('Roll back') || entry.textContent === 'Rolling back…')
  const shown = (messages: ChatMessage[], run: () => Promise<void>) =>
    createElement(
      TurnActionsContext.Provider,
      { value: { ...createTurnActions({ prompt: (id) => messages.find((message) => message.id === id), send: vi.fn() }), rollback: { label: 'Roll back to v2.1.0', title: 'Run Claude Code v2.1.0 again', run } } },
      createElement(MessageList, { messages: mousseToUIMessages(messages), status: chatStatusFromPhase('failed') })
    )

  it('offers it before Retry on the last failed turn only, and reads Rolling back… until it ends', async () => {
    let finish!: () => void
    const run = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    render(shown([...failed('t1', 'provider_api_error'), ...failed('t2', 'orchestrator_turn_failed')], run))
    expect(back()).toHaveLength(1)
    expect(back()[0]!.nextElementSibling?.textContent).toBe('Retry')
    act(() => back()[0]!.click())
    expect(run).toHaveBeenCalledOnce()
    expect(back()[0]!.textContent).toBe('Rolling back…')
    expect(back()[0]!.disabled).toBe(true)
    await act(async () => finish())
    expect(back()[0]!.textContent).toBe('Roll back to v2.1.0')
  })

  it('is not offered for a failure a version cannot cause', () => {
    for (const code of ['provider_usage_limit', 'provider_auth_invalid', 'provider_rate_limited']) {
      render(shown(failed('t1', code), vi.fn(async () => {})))
      expect(back()).toHaveLength(0)
    }
  })

  it('is offered only while Mousse can roll back itself (a kept version or a command it runs), and says how it went', async () => {
    const entry = snapshotWith({ version: '2.1.0', kept: true })
    const say = vi.fn()
    const start = vi.fn(async (instanceId: string) => ({ operationId: 'op', instanceId, kind: 'rollback' as const }))
    const outcome = vi.fn(async () => ({ operationId: 'op', instanceId: 'claude', kind: 'rollback' as const, phase: 'completed' as const }))
    expect(providerRollbackAction(snapshotWith(undefined), { start, outcome, say })).toBeUndefined()
    expect(providerRollbackAction(snapshotWith({ version: '2.1.0' }), { start, outcome, say })).toBeUndefined()
    expect(providerRollbackAction(snapshotWith({ version: '2.1.0', command: 'claude install 2.1.0' }), { start, outcome, say })?.label).toBe('Roll back to v2.1.0')
    expect(providerRollbackAction(snapshotWith({ version: '2.1.0', command: 'sudo npm i -g x@2.1.0', manual: true }), { start, outcome, say })).toBeUndefined()
    const action = providerRollbackAction(entry, { start, outcome, say })!
    expect(action.label).toBe('Roll back to v2.1.0')
    await action.run()
    expect(start).toHaveBeenCalledWith('claude', '2.1.0')
    expect(say).toHaveBeenCalledWith('success', 'Claude Code is back on v2.1.0.')
    outcome.mockResolvedValueOnce({ operationId: 'op', instanceId: 'claude', kind: 'rollback', phase: 'failed', error: { code: 'protocol', message: 'The earlier Claude Code files changed since install.' } } as never)
    await action.run()
    expect(say).toHaveBeenLastCalledWith('error', 'The earlier Claude Code files changed since install.')
  })
})

function snapshotWith(rollback: RollbackOffer | undefined): InstanceSnapshot {
  return { instanceId: 'claude', displayName: 'Claude Code', ...(rollback ? { rollback } : {}) } as InstanceSnapshot
}

describe('a stopped run', () => {
  const continueButton = () => [...host.querySelectorAll('button')].find((entry) => entry.textContent === 'Continue')

  it('offers Continue on the interrupted notice', () => {
    const onContinue = vi.fn()
    render(createElement(RunInterruptedNotice, { onContinue }))
    expect(text()).toContain('Run interrupted')
    act(() => continueButton()!.click())
    expect(onContinue).toHaveBeenCalledOnce()
  })

  it('shows no Continue without one, as while a run is going', () => {
    render(createElement(RunInterruptedNotice, {}))
    expect(continueButton()).toBeUndefined()
  })

  it('keeps Continue off while another run is starting', () => {
    const onContinue = vi.fn()
    render(createElement(RunInterruptedNotice, { onContinue, failed: 'Mousse is busy. Try again in a moment.', disabled: true }))
    expect(text()).toContain("Couldn't continue: Mousse is busy. Try again in a moment.")
    act(() => continueButton()!.click())
    expect(continueButton()!.disabled).toBe(true)
    expect(onContinue).not.toHaveBeenCalled()
  })
})

describe('a run a restart left uncertain (SPEC §16.4)', () => {
  const byText = (label: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === label)
  const uncertain = { runId: 'run:1', tools: ['bash', 'mcp__fs__write'] }

  it('offers no plain Continue: the tools that may have run show beside Continue anyway, which continues the run in one click', () => {
    const onContinue = vi.fn()
    const onContinueUncertain = vi.fn()
    render(createElement(RunInterruptedNotice, { onContinue, uncertain, onContinueUncertain }))
    expect(byText('Continue')).toBeUndefined()
    expect(text()).toContain('May have run: bash, mcp__fs__write')
    act(() => byText('Continue anyway')!.click())
    expect(onContinueUncertain).toHaveBeenCalledWith('run:1')
    expect(onContinue).not.toHaveBeenCalled()
  })

  it('the turn actions continue the run acknowledged, through the window\'s continuation', () => {
    const continueRunOf = vi.fn()
    const actions = createTurnActions({ prompt: () => undefined, send: vi.fn(), continueRunOf })
    const failed = vi.fn()
    actions.continueUncertain!('run:1', failed)
    expect(continueRunOf).toHaveBeenCalledWith('run:1', failed)
  })
})
