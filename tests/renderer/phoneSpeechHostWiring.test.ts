// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A bridge where anything not named below answers with nothing, and a listener registration returns its remover. */
function bridge(named: Record<string, unknown>): unknown {
  const make = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => (typeof key === 'string' ? (named[`${path}${key}`] ?? make(`${path}${key}.`)) : undefined),
      apply: () => (path.split('.').at(-2)?.startsWith('on') ? () => undefined : Promise.resolve(undefined))
    })
  return make('')
}

afterEach(() => {
  vi.resetModules()
})

it('the window says it works while it runs a job another device sent, stops after, and offers no model whose server does not say what it does', async () => {
  const working: boolean[] = []
  const answers: unknown[] = []
  const listed = { providerId: 'local-server', providerLabel: 'My server', label: 'A model', can: { listen: { live: false } } }
  let announced = false
  let finish: () => void = () => undefined
  const finished = new Promise<void>((resolve) => (finish = resolve))
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'speech.host.wait') {
      if (announced) return new Promise(() => undefined)
      announced = true
      return { jobs: [{ id: 'sj_wiring_job', op: 'options', kind: 'dictation' }], cancelled: [] }
    }
    if (method === 'speech.host.take') return { job: { id: params?.id, op: 'options', kind: 'dictation', params: {} } }
    if (method === 'speech.host.finish') {
      answers.push(params?.result)
      finish()
    }
    return { active: true }
  })
  ;(window as unknown as { mousse: unknown }).mousse = bridge({
    'platformRequest.request': request,
    'speech.setWorking': async (busy: boolean) => void working.push(busy),
    'settings.getOptions': async () => ({ llmProviders: [], voiceModels: [{ ...listed, modelId: 'unclear', unsaid: true }, { ...listed, modelId: 'whisper-1' }] }),
    'dictation.localModels': async () => [],
    'readAloud.localModels': async () => []
  })
  const { PhoneSpeechHost } = await import('../../src/renderer/speechRelay/PhoneSpeechHost')
  const root = createRoot(document.createElement('div'))
  await act(async () => root.render(createElement(PhoneSpeechHost)))
  await finished
  await vi.waitFor(() => expect(working).toEqual([true, false]))
  await act(async () => root.unmount())
  expect(JSON.stringify(answers)).toContain('"modelId":"whisper-1"')
  expect(JSON.stringify(answers)).not.toContain('unclear')
})
