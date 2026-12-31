import { describe, expect, it, vi } from 'vitest'
import { MAX_CLEAN_CHARS, maskInPlace, rememberedCleanChars, secretMasker } from '../../src/mms/secrets/secretMasking'

/**
 * Cost of masking a long thread on every save (the service's main thread was held 2-3 s per save). A thread of 4,000
 * messages, a third of them JSON tool results full of backslashes, and six saved secrets (one a private key): the first pass scans it all;
 * a save that follows, with one message changed, must not scan it all again.
 */
const PEM = ['-----BEGIN PRIVATE KEY-----', ...Array.from({ length: 8 }, (_, i) => `MIIEvQIBADANBgkqhkiG9w0BAQEFAASC${i}BKcwggSjAgEAAoIBAQC`), '-----END PRIVATE KEY-----'].join('\n')
const SECRETS = [...Array.from({ length: 5 }, (_, i) => ({ name: `KEY_${i}`, value: `sk-live-${i}-a1b2c3d4e5f6g7h8i9j0` })), { name: 'PEM', value: PEM }]

function thread(): Array<Record<string, unknown>> {
  return Array.from({ length: 4000 }, (_, i) => ({
    id: `m${i}`,
    role: i % 3 === 0 ? 'tool' : 'assistant',
    content: i % 3 === 0 ? JSON.stringify({ stdout: `line\\n${'x'.repeat(400)}\\"quoted\\" path C:\\\\dir\\\\${i} 100%` }) : `Reply ${i} ${'word '.repeat(150)}`,
    parts: [{ type: 'text', text: `part ${i} ${'y'.repeat(200)}` }]
  }))
}

/** How many texts `run` scans for secrets: a scan looks into its text, and one known to be clean is not looked into. */
function scannedIn(run: () => void): number {
  const texts = new Set<string>()
  const { includes } = String.prototype
  const looked = vi.spyOn(String.prototype, 'includes').mockImplementation(function (this: string, search: string, position?: number) {
    texts.add(String(this))
    return includes.call(this, search, position)
  })
  try {
    run()
  } finally {
    looked.mockRestore()
  }
  return texts.size
}

describe('secret masking cost', () => {
  it('a save after the first scans only what changed', () => {
    const messages = thread()
    const build = () => secretMasker(SECRETS)!
    expect(scannedIn(() => maskInPlace(messages, build()))).toBeGreaterThanOrEqual(8000)
    messages[3999]!.content = `new reply with ${SECRETS[2]!.value}`
    // The new text, then what masking made of it.
    expect(scannedIn(() => { for (let n = 0; n < 5; n++) maskInPlace(messages, build()) })).toBe(2)
    expect(messages[3999]!.content).toBe('new reply with [secret KEY_2 hidden]')
  })
})

describe('secret masking stays complete with the cache', () => {
  const value = 'p@ss/w"rd\\9~xyz'
  const secrets = [{ name: 'TOKEN', value }]
  const hidden = '[secret TOKEN hidden]'
  const nest = (text: string, depth: number) => {
    let out = text
    for (let n = 0; n < depth; n++) out = JSON.stringify(out).slice(1, -1)
    return out
  }

  it('masks every form, built fresh or reused, scanned before or not', () => {
    const forms = [
      value,
      ...[1, 2, 3].map((depth) => nest(value, depth)),
      // Escaped character by character, at each depth.
      ...[0, 1, 2, 3].map((depth) => Array.from(value).map((c) => '\\'.repeat(2 ** depth) + 'u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('')),
      encodeURIComponent(value),
      Array.from(Buffer.from(value)).map((b) => '%' + b.toString(16).padStart(2, '0')).join('')
    ]
    for (let round = 0; round < 3; round++) {
      const mask = secretMasker(secrets)!
      expect(mask).toBe(secretMasker(secrets))
      for (const form of forms) {
        expect(mask(`before ${form} after`)).toBe(`before ${hidden} after`)
        expect(mask(`before ${form} after`)).toBe(`before ${hidden} after`)
      }
    }
  })

  it('masks a secret a message gains in a later update, after the message was found clean', () => {
    const mask = secretMasker(secrets)!
    const message = { id: 'm1', content: 'streaming: ', parts: [{ type: 'text', text: 'partial' }] }
    expect(maskInPlace(message, mask)).toBe(false)
    expect(maskInPlace(message, mask)).toBe(false)
    message.content += value.slice(0, 5)
    expect(maskInPlace(message, mask)).toBe(false)
    message.content += value.slice(5)
    message.parts[0]!.text += JSON.stringify({ out: value })
    expect(maskInPlace(message, mask)).toBe(true)
    expect(message.content).toBe(`streaming: ${hidden}`)
    expect(message.parts[0]!.text).toBe(`partial{"out":"${hidden}"}`)
    expect(JSON.stringify(message)).not.toContain('w\\"rd')
  })

  it('masks a native context cloned after its strings were found clean', () => {
    const mask = secretMasker(secrets)!
    const context = { history: [{ role: 'user', content: [{ type: 'tool_result', content: JSON.stringify({ stdout: 'clean' }) }] }] }
    maskInPlace(structuredClone(context), mask)
    context.history.push({ role: 'user', content: [{ type: 'tool_result', content: JSON.stringify(JSON.stringify({ stdout: value })) }] })
    const copy = structuredClone(context)
    expect(maskInPlace(copy, mask)).toBe(true)
    expect(JSON.stringify(copy)).toContain(hidden)
    expect(copy.history[1]!.content[0]!.content).not.toContain('9~xyz')
  })

  it('a changed set of secrets gets a new masker that masks the new value', () => {
    const before = secretMasker(secrets)!
    expect(before('new-secret-value-123')).toBe('new-secret-value-123')
    const after = secretMasker([...secrets, { name: 'NEW', value: 'new-secret-value-123' }])!
    expect(after).not.toBe(before)
    expect(after('new-secret-value-123')).toBe('[secret NEW hidden]')
    expect(after(value)).toBe(hidden)
  })
})

describe('clean-text memory is one budget for every masker', () => {
  it('stays under the cap with many maskers and threads, and frees a dropped masker\'s share', () => {
    // 40 sets of secrets (more than are kept built), each scanning its own thread of ~1 Mi characters.
    for (let set = 0; set < 40; set++) {
      const mask = secretMasker([{ name: 'K', value: `budget-secret-${set}-abcdefgh` }])!
      for (let n = 0; n < 64; n++) mask(`thread ${set} message ${n} ${'z'.repeat(16 * 1024)}`)
      expect(rememberedCleanChars()).toBeLessThanOrEqual(MAX_CLEAN_CHARS)
    }
    expect(rememberedCleanChars()).toBeGreaterThan(0)
    // Every masker built here is dropped once 16 newer ones are built: none of their texts stay counted.
    for (let set = 0; set < 16; set++) secretMasker([{ name: 'K', value: `fresh-secret-${set}-abcdefgh` }])
    expect(rememberedCleanChars()).toBe(0)
  })

  it('a save after the first scans nothing again with many maskers sharing the budget', () => {
    for (let set = 0; set < 12; set++) {
      const mask = secretMasker([{ name: 'K', value: `other-secret-${set}-abcdefgh` }])!
      for (let n = 0; n < 32; n++) mask(`other ${set} ${n} ${'q'.repeat(8 * 1024)}`)
    }
    const messages = thread()
    expect(scannedIn(() => maskInPlace(messages, secretMasker(SECRETS)!))).toBeGreaterThanOrEqual(8000)
    expect(scannedIn(() => maskInPlace(messages, secretMasker(SECRETS)!))).toBe(0)
    expect(rememberedCleanChars()).toBeLessThanOrEqual(MAX_CLEAN_CHARS)
  })
})
