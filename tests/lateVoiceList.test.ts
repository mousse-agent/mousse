/**
 * OpenRouter's two lists of voice models come in one after the other. A page that is open already must read its models
 * again after each of them, through the real profile (`MmsProfileServices`): the second notice names the same providers
 * with the same ordinary models as the first, so only what it says about the voice models tells them apart.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { DomainHandlerRegistry } from '../src/mms/protocol/domainRegistry'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { onProviderListingsChanged } from '../src/renderer/lib/providerSnapshots'
import type { ProviderSnapshotsEvent } from '../src/shared/harness/status'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.unstubAllGlobals()
})

it('an open page reads its models again when the second voice list comes late', async () => {
  const listening = { data: [{ id: 'openai/whisper-1', name: 'Whisper', output_modalities: [{ type: 'transcription', supported_parameters: { response_format: { values: ['json'] } } }] }] }
  const speaking = { data: [{ id: 'sesame/csm-1b', name: 'Sesame', input_modalities: [{ type: 'text' }], output_modalities: [{ type: 'speech', supported_parameters: { response_format: { values: ['mp3'] } } }] }] }
  let answerLate!: () => void
  const late = new Promise<void>((resolve) => (answerLate = resolve))
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.endsWith('/audio/transcriptions/models')) return Response.json(listening)
    if (url.endsWith('/audio/speech/models')) return late.then(() => Response.json(speaking))
    return new Response('not found', { status: 404 })
  })

  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-late-list-')))
  cleanup.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }))
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  cleanup.push(() => auth.stop())
  await auth.refreshDynamicModels()
  const services = new MmsProfileServices(
    MousseConfigStore.loadProfile(home),
    { homeDir: home, repoRoot: home, headless: true },
    null,
    home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID() }
  )
  cleanup.push(() => services.stop())

  // The page, open from before the first list.
  const heard: Array<(event: ProviderSnapshotsEvent) => void> = []
  vi.stubGlobal('window', { mousse: { providers: { onSnapshots: (listener: (event: ProviderSnapshotsEvent) => void) => (heard.push(listener), () => undefined) } } })
  const reads: number[] = []
  cleanup.push(onProviderListingsChanged(() => reads.push(auth.openRouterVoices.models().length), 0))
  cleanup.push(services.harness.instances.subscribe((event) => event.type === 'snapshots' && heard.forEach((listener) => listener(structuredClone(event.data)))))

  await auth.credentials.modify('openrouter', async () => ({ type: 'api_key', key: 'sk-or-test' }))
  // As a saved key does: the refresh of the models starts both lists and waits for neither.
  await auth.refreshDynamicModels()
  await vi.waitFor(() => expect(reads.at(-1)).toBe(1))
  // Every other notice of the start has come by the time the late list answers.
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(reads.at(-1)).toBe(1)
  answerLate()
  await vi.waitFor(() => expect(reads.at(-1)).toBe(2))
}, 60_000)
