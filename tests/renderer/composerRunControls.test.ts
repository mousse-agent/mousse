// @vitest-environment jsdom
import { pickedSelection } from '../../src/shared/modelSelection'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ComposerFooter, type ComposerFooterProps, type ComposerRunProps } from '../../src/renderer/components/ComposerFooter'
import { modelOptions } from '../../src/mms/harness/acp/models'
import type { ProviderWithStatus } from '../../src/renderer/lib/providerSnapshots'
import type { PermissionMode } from '../../src/shared/permissionMode'
import type { LlmModelOption } from '../../src/shared/settings'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

const opus: LlmModelOption = { id: 'opus', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'], defaultEffort: 'medium', thinkingOff: false }
const sonnet: LlmModelOption = { id: 'sonnet', label: 'Sonnet 5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', thinkingOff: false }
const plain: LlmModelOption = { id: 'plain', label: 'Plain 1' }

function provider(models: LlmModelOption[], autoPermissionMode = true, label = 'Claude Code', id = 'claude-subscription'): ProviderWithStatus {
  return { id, instanceId: id === 'claude-subscription' ? 'claude' : id, label, models, caps: { toolControl: 'exact', autoPermissionMode, contextUsage: 'none' } as ProviderWithStatus['caps'] }
}

function render(options: { models?: LlmModelOption[]; modelId?: string; providerId?: string; instanceId?: string; mode?: PermissionMode; auto?: boolean; permission?: boolean; permissionDisabled?: boolean; ceiling?: PermissionMode; agent?: string; open?: boolean; readOnly?: boolean; connect?: boolean; providers?: ProviderWithStatus[]; footer?: Partial<ComposerFooterProps> } = {}) {
  const onModelMenuOpenChange = vi.fn()
  const onModelSelect = vi.fn()
  const onPermission = vi.fn()
  const onConnectAi = vi.fn()
  const providers = options.providers ?? [provider(options.models ?? [opus, sonnet, plain], options.auto ?? true, options.agent)]
  const props: ComposerFooterProps = {
    ...options.footer,
    run: {
      providers,
      selectedProviderId: options.providerId ?? 'claude-subscription',
      selectedInstanceId: options.instanceId ?? providers[0]?.instanceId,
      selectedModel: pickedSelection(options.modelId ?? 'opus:high', providers.flatMap((entry) => entry.models)),
      modelMenuOpen: options.open ?? true,
      onModelMenuOpenChange,
      onModelSelect,
      modelReadOnly: options.readOnly ?? false,
      onOpenSettings: vi.fn(),
      ...(options.connect ? { onConnectAi } : {}),
      contextUsage: { used: 0, limit: 0, percent: 0 } as unknown as ComposerRunProps['contextUsage'],
      contextOpen: false,
      onContextOpenChange: vi.fn()
    },
    onAttachClick: vi.fn(),
    ...(options.permission === false ? {} : { permission: { mode: options.mode ?? 'accept_edits', disabled: options.permissionDisabled, ...(options.ceiling ? { ceiling: options.ceiling, ceilingReason: 'This computer allows up to Auto-accept edits.' } : {}), onSelect: onPermission } })
  }
  act(() => root.render(createElement(ComposerFooter, props)))
  return { onModelMenuOpenChange, onModelSelect, onPermission, onConnectAi }
}

/** The reasoning column beside the model list (not its hidden sizing copy). */
const column = () => document.querySelector<HTMLElement>('.model-picker-run-settings')
/** The model whose levels the column shows, as its menu is named for screen readers. */
const columnModel = () => column()!.getAttribute('aria-label')!.replace(/^Reasoning for /, '')
const levelItems = () => [...column()!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
const levels = () => levelItems().map((item) => item.textContent)
const level = (name: string) => levelItems().find((item) => item.textContent!.startsWith(name))!
const checkedLevel = () => column()!.querySelector('[aria-checked="true"]')!.textContent
const note = () => column()!.querySelector('[role="note"]')?.textContent ?? null
const row = (name: string) => [...document.querySelectorAll<HTMLElement>('.model-picker-row')].find((entry) => entry.querySelector('.model-picker-row-title')!.textContent === name)!
const clickModel = (name: string) => act(() => row(name).querySelector<HTMLButtonElement>('.model-picker-row-main')!.click())

describe('composer model picker', () => {
  it('offers to connect an AI in place of a model when there is none', () => {
    const { onConnectAi, onModelMenuOpenChange } = render({ connect: true, open: false, providers: [], modelId: '', providerId: '' })
    const button = document.querySelector<HTMLButtonElement>('.composer-model-btn')!
    expect(button.textContent).toBe('Connect an AI')
    act(() => button.click())
    expect(onConnectAi).toHaveBeenCalledOnce()
    expect(onModelMenuOpenChange).not.toHaveBeenCalled()
  })

  // Model IDs and reasoning levels advertised by the legacy Antigravity ACP catalogue.
  it.each([
    { name: 'Neon', levels: ['High', 'Extra high', 'Medium', 'Low'] },
    { name: 'Hydrogen', levels: ['High', 'Extra high', 'Medium', 'Low'] },
    { name: 'Argon', levels: ['Medium', 'High', 'Low'] }
  ])('uses each advertised Gemini 4 $name model ID for its reasoning level', ({ name, levels: offered }) => {
    const id = 'antigravity'
    const model = `gemini-4-${name.toLowerCase()}`
    const models = offered.map((level) => ({
      id: `${model}-${level === 'Extra high' ? 'xhigh' : level.toLowerCase()}`,
      label: `Gemini 4 ${name} (${level === 'Extra high' ? 'XHigh' : level})`
    }))
    const { onModelSelect } = render({
      providerId: id,
      modelId: `${model}-high`,
      providers: [provider(models, false, 'Google Antigravity', id)]
    })

    expect(columnModel()).toBe(`Gemini 4 ${name}`)
    expect(levels()).toEqual(['Low', 'Medium', 'High', ...(offered.includes('Extra high') ? ['Extra high'] : [])])
    expect(checkedLevel()).toBe('High')
    act(() => level('Low').click())
    expect(onModelSelect).toHaveBeenCalledWith(id, `${model}-low`, id)
  })

  it('shows reasoning levels for native Antigravity agy models from session/new configOptions and availableModels', async () => {
    // Recorded agy 1.5.16 session/new response shape: base model IDs in configOptions[model],
    // active model's thought_level select, and per-level variants in models.availableModels.
    const models = modelOptions({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
            { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
            { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' }
          ]
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Extra' }
          ]
        }
      ],
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
          { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
          { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
          { modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
          { modelId: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
          { modelId: 'gemini-4-argon-low', name: 'Gemini 4 Argon (Low)' },
          { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
          { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
          { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
          { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' }
        ]
      }
    } as never)

    const agy = { providerId: 'antigravity', providers: [provider(models, false, 'Google Antigravity', 'antigravity')] }
    const { onModelSelect } = render({ ...agy, modelId: 'gemini-4-neon:xhigh' })

    expect(columnModel()).toBe('Gemini 4 Neon')
    expect(levels()).toEqual(['Low', 'Medium', 'HighDefault', 'Extra high'])
    expect(checkedLevel()).toBe('Extra high')
    act(() => level('Medium').click())
    expect(onModelSelect).toHaveBeenCalledWith('antigravity', 'gemini-4-neon:medium', 'antigravity')

    // Clicking Claude Opus 5.5 selects it at its default level. Beside Antigravity's logo it is named in full.
    clickModel('Claude Opus 5.5')
    expect(onModelSelect).toHaveBeenLastCalledWith('antigravity', 'claude-opus-5-5:high', 'antigravity')

    // Claude Opus 5.5 shows its three levels and notes that a saved Extra high runs at the default.
    render({ ...agy, modelId: 'claude-opus-5-5:xhigh' })
    expect(columnModel()).toBe('Opus 5.5')
    expect(levels()).toEqual(['Low', 'Medium', 'HighDefault'])
    expect(checkedLevel()).toBe('HighDefault')
    expect(note()).toContain("Extra high isn't offered")

    // Models without thinking levels show none.
    render({ ...agy, modelId: 'gpt-oss-120b-medium' })
    expect(column()!.querySelector('.model-picker-run-empty')!.textContent).toBe('None for this model')
  })
})
