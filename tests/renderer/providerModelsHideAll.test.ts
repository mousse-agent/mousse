// @vitest-environment jsdom
/**
 * "Hide all" and "Show all" in Settings → Providers → Models: every model the provider lists flips at
 * once, however long the list (OpenRouter and Vercel's gateway list over 512), and stays that way
 * after a restart. A typed filter narrows them to the models that match. The section is mounted as
 * the page mounts it; each save goes through the daemon's protocol handler to a real gateway whose
 * prefs live in a real mousse.conf, and its reply is what the section shows next.
 *
 * Inputs: list size (553 as OpenRouter today, the limit), filter (none, typed), stored prefs (none,
 * a full list of ids no longer listed), actions (Hide all, Show all), and a restart.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import type { Harness } from '../../src/mms/harness/gateway'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { ProviderModelsSection } from '../../src/renderer/components/providers/ProviderModelsSection'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import { MODEL_PREFS_MAX_IDS } from '../../src/shared/harness/types'
import type { LlmModelOption } from '../../src/shared/settings'
import { PiStubAdapter } from '../support/piStub'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const VENDORS = ['Anthropic', 'Google', 'MiniMax', 'Mistral', 'OpenAI', 'Qwen', 'xAI']

/** `count` models named the way OpenRouter names them ("Mistral: Model 12", `mistral/model-12`). */
function listing(count: number): LlmModelOption[] {
  return Array.from({ length: count }, (_, index) => {
    const vendor = VENDORS[index % VENDORS.length]!
    return { id: `${vendor.toLowerCase()}/model-${index}`, label: `${vendor}: Model ${index}` }
  })
}

const homes: string[] = []
const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const pi = new PiStubAdapter()
const claude: ProviderAdapter = { driver: 'claude', capabilities: pi.capabilities, configured: () => true, startTurn: async () => { throw new Error('unused') }, interrupt: async () => 'not_active' }

/** The daemon of one profile, as it starts: its mousse.conf read from `home`, prefs stored there as the profile stores them. */
function daemon(home: string, listed: readonly LlmModelOption[]): { harness: Harness; ctx: HandlerContext } {
  const config = MousseConfigStore.loadProfile(home)
  const harness = testHarness({
    drivers: [adapterDriver(claude, { runtime: { models: () => [...listed] } })],
    instances: new ProviderInstanceService(),
    profileHome: home,
    prefs: { read: () => config.getProvidersSection().modelPrefs, write: (modelPrefs) => config.updateProvidersSection({ modelPrefs }) }
  })
  return { harness, ctx: { mms: { harness }, globalSequence: () => 0 } as unknown as HandlerContext }
}

/** The Models section of the `claude` entry, saving through the protocol and showing each reply. */
async function mountModels({ harness, ctx }: { harness: Harness; ctx: HandlerContext }) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  const render = (snapshot: InstanceSnapshot) => {
    const onSave = async (patch: unknown) => {
      const reply = (await dispatchMethod(ctx, 'providers.instances.setModelPrefs', { instanceId: 'claude', patch })) as { snapshot: InstanceSnapshot }
      render(reply.snapshot)
    }
    root.render(createElement(ProviderModelsSection, { snapshot, allowCustom: false, onSave, onRefresh: async () => undefined }))
  }
  const [first] = await harness.instances.snapshots({ kind: 'device' })
  await act(async () => render(first!))
  return container
}

const eyes = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('[role="switch"][aria-label$="in the model picker"]')]
const shownLabels = (container: HTMLElement) =>
  eyes(container).filter((eye) => eye.getAttribute('aria-checked') === 'true').map((eye) => eye.getAttribute('aria-label'))
const bulkButton = (container: HTMLElement) => [...container.querySelectorAll('button')].find((button) => /^(Hide|Show) /.test(button.textContent ?? ''))!

async function click(button: HTMLElement) {
  await act(async () => button.click())
  // The save and its reply settle on later ticks.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
}

async function type(container: HTMLElement, text: string) {
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter models"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function profileHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'mousse-hide-all-'))
  homes.push(home)
  return home
}

describe('Models: Hide all and Show all', () => {
  it.each([
    { size: 553, why: 'as many as OpenRouter lists' },
    { size: MODEL_PREFS_MAX_IDS, why: 'the most a list keeps' }
  ])('hides and shows every one of $size models ($why), and a restart keeps each state', async ({ size }) => {
    const home = profileHome()
    const listed = listing(size)
    let container = await mountModels(daemon(home, listed))
    expect(eyes(container)).toHaveLength(size)
    expect(bulkButton(container).textContent).toBe('Hide all')

    await click(bulkButton(container))
    expect(shownLabels(container)).toHaveLength(0)
    expect(bulkButton(container).textContent).toBe('Show all')

    // A restart reads mousse.conf again.
    container = await mountModels(daemon(home, listed))
    expect(shownLabels(container)).toHaveLength(0)

    await click(bulkButton(container))
    expect(shownLabels(container)).toHaveLength(size)
    expect(bulkButton(container).textContent).toBe('Hide all')
    container = await mountModels(daemon(home, listed))
    expect(shownLabels(container)).toHaveLength(size)
  }, 60_000)

  it('still hides every listed model when the stored list is already full of models no longer listed', async () => {
    const home = profileHome()
    const gone = Array.from({ length: MODEL_PREFS_MAX_IDS }, (_, index) => `retired/model-${index}`)
    const listed = listing(553)
    MousseConfigStore.loadProfile(home).updateProvidersSection({ modelPrefs: { claude: { hidden: gone } } })

    let container = await mountModels(daemon(home, listed))
    await click(bulkButton(container))
    expect(shownLabels(container)).toHaveLength(0)
    container = await mountModels(daemon(home, listed))
    expect(shownLabels(container)).toHaveLength(0)
  }, 60_000)

  it('with a filter typed, hides and shows only the models that match, and says how many', async () => {
    const home = profileHome()
    const listed = listing(553)
    const mistral = listed.filter((model) => model.id.startsWith('mistral/'))
    const container = await mountModels(daemon(home, listed))

    await type(container, 'mistral')
    expect(bulkButton(container).textContent).toBe(`Hide ${mistral.length}`)
    await click(bulkButton(container))
    expect(shownLabels(container)).toHaveLength(0)
    expect(bulkButton(container).textContent).toBe(`Show ${mistral.length}`)

    // Every other model is still shown.
    await type(container, '')
    expect(shownLabels(container)).toHaveLength(listed.length - mistral.length)
    expect(bulkButton(container).textContent).toBe('Hide all')

    await type(container, 'mistral')
    await click(bulkButton(container))
    await type(container, '')
    expect(shownLabels(container)).toHaveLength(listed.length)
  }, 60_000)
})
