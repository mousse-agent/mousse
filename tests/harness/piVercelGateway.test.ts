import { readFileSync, writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { PiBridge } from '../../src/mms/harness/pi/bridge'
import type { PiCatalogProvider } from '../../src/mms/harness/pi/extension/protocol'
import { launchPi, scratchDir, testExtension, testSettings } from './piRpcFixture'

it('streams a Vercel model selected from the Mousse catalogue in the pinned Pi child', async () => {
  const scratch = scratchDir()
  const bridge = new PiBridge()
  try {
    await bridge.start()
    const id = 'vercel-ai-gateway'
    const provider: PiCatalogProvider = {
      id, builtin: true, models: [{
        id: 'example/chat', name: 'Example', api: 'anthropic-messages', provider: id, baseUrl: 'https://ai-gateway.vercel.sh',
        reasoning: false, input: ['text'], cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 4096
      }]
    }
    const registration = bridge.register({
      catalog: async first => ({ provider, apiKey: first ? 'fixture-vercel' : undefined, catalogRevision: 1 }),
      ready: () => {},
      turn: async () => ({ attemptToken: 'a1', sessionInstructions: '', tools: [], activeBuiltins: [], mcp: null, catalogRevision: 1 }),
      gate: async () => ({ allow: false, reason: 'test' }),
      request: async () => ({ ok: true }),
      quiesce: async () => ({ ok: false, reason: 'test' }),
      fatal: () => {}
    })
    // Pi configures fetch at startup. Install the hand-authored fixture in the test extension
    // after that happens, so the child can never forward this request to a live provider.
    const body = [
      { type: 'text-start', id: 'a' }, { type: 'text-delta', id: 'a', delta: 'Gateway works' }, { type: 'text-end', id: 'a' },
      { type: 'finish', finishReason: 'stop', usage: { inputTokens: 12, cachedInputTokens: 4, outputTokens: 2, totalTokens: 14 } }
    ].map(part => 'data: ' + JSON.stringify(part) + '\n\n').join('')
    const extension = await testExtension(scratch.dir)
    const fixture = `globalThis.fetch = async (url, init) => {
      const headers = new Headers(init?.headers)
      if (String(url) !== 'https://ai-gateway.vercel.sh/v1/ai/language-model' ||
          headers.get('Authorization') !== 'Bearer fixture-vercel' ||
          headers.get('ai-language-model-id') !== 'example/chat') throw Error('Unexpected request')
      return new Response(${JSON.stringify(body)}, { headers: { 'content-type': 'text/event-stream' } })
    };\n`
    writeFileSync(extension, fixture + readFileSync(extension, 'utf8'))
    const child = launchPi({
      dir: scratch.dir, provider: id, model: 'example/chat', extension,
      bridge: registration.address, homeFiles: { 'settings.json': testSettings() }
    })
    try {
      await child.process.client.send({ type: 'get_state' })
      await child.process.client.send({ type: 'prompt', message: 'Hello' })
      await child.next(event => event.type === 'agent_settled')
      const messages = child.events.filter(event => event.type === 'message_end' && (event.message as { role?: string }).role === 'assistant')
      expect(messages).toMatchObject([{ message: { content: [{ text: 'Gateway works' }], usage: { input: 8, cacheRead: 4, output: 2 } } }])
    } finally {
      await child.kill()
    }
  } finally {
    await bridge.stop()
    scratch.cleanup()
  }
})
