import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { registerAutomationMethods } from '../../src/mms/automations/registerMethods'
import { registerSecretMethods } from '../../src/mms/secrets/registerMethods'
import { OldMetaReader } from './oldMetaReader'
import { SECRET_SERVICES } from '../../src/shared/secretServices'
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, mkdirSync, renameSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSecretBinding } from '../../src/mms/secrets/secretBinding'
import { SecretVault } from '../../src/mms/secrets/SecretVault'
import { SecretRequests, secretOutcomeText } from '../../src/mms/secrets/SecretRequests'
import { createProfileSecretAdapter, deleteProfileSecret } from '../../src/mms/profiles/secrets'
import { createSecretToolHost } from '../../src/mms/secrets/secretToolHost'

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {...actual, readFileSync: vi.fn(actual.readFileSync)}
})

const homes: string[] = []
afterEach(() => homes.splice(0).forEach(home => rmSync(home, { recursive: true, force: true })))
const fixture = () => {
  const home = mkdtempSync(join(tmpdir(), 'bound-secret-')); homes.push(home)
  const vault = new SecretVault({ profileRoot: home, threadAlive: () => true })
  return { home, vault, requests: new SecretRequests(vault) }
}
const VALUE = 'private-test-value-0123456789'
it.each(['openai', 'anthropic', 'github', 'stripe', 'notion', 'huggingface'])('resolves %s to a fixed service binding', service => {
  const binding = resolveSecretBinding({ service })
  expect(binding.origin).toMatch(/^https:\/\//)
  expect(binding.paths?.length).toBeGreaterThan(0)
  expect(binding.format).toContain('{}')
  if (service === 'notion') expect(binding.headers?.['Notion-Version']).toBeTruthy()
})
it.each(['http://api.example.com', 'https://api.example.com/path', 'https://u@api.example.com', 'https://api.example.com?x', 'https://api.example.com#x', 'https://127.0.0.1', 'https://10.0.0.1', 'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://2130706433'])('refuses invalid origin %s', origin => {
  expect(() => resolveSecretBinding({ origin })).toThrow()
})
it('accepts a public custom origin, and refuses ambiguous or unknown services', () => {
  expect(resolveSecretBinding({ origin: 'https://api.example.com:8443' })).toMatchObject({ origin: 'https://api.example.com:8443', header: 'Authorization', format: 'Bearer {}' })
  expect(() => resolveSecretBinding({ service: 'missing' })).toThrow()
  expect(() => resolveSecretBinding({ service: 'openai', origin: 'https://other.com' })).toThrow()
})
it('keeps the binding across restart, masks the value, and never gives a readable copy or command/settings access', async () => {
  const { home, vault, requests } = fixture()
  const binding = resolveSecretBinding({ service: 'openai' })
  const asked = requests.request('bot', { label: 'OpenAI key', reason: 'Read models', name: 'OPENAI_API_KEY', binding })
  const [card] = requests.list('bot')
  expect(card.binding).toEqual({ service: 'OpenAI', host: 'api.openai.com', readOnly: true })
  requests.answer('bot', card.requestId, VALUE, 'saved')
  const result = await asked
  expect(secretOutcomeText(result).text).toContain('secret_fetch')
  expect(secretOutcomeText(result).text).not.toContain('secret_run')
  vault.allowCopies('bot', true)
  expect(vault.fileFor('OPENAI_API_KEY', 'bot')).toBeUndefined()
  expect(existsSync(join(home, 'secrets/threads/bot/OPENAI_API_KEY'))).toBe(false)
  expect(new OldMetaReader({profileRoot: home, threadAlive: () => true}).readMeta().OPENAI_API_KEY).toMatchObject({ keep: 'saved', threads: ['bot'] })
  const restarted = new SecretVault({ profileRoot: home, threadAlive: () => true })
  expect(restarted.bindingFor('OPENAI_API_KEY')).toEqual(binding)
  expect(restarted.list()[0].binding).toEqual(card.binding)
  expect(restarted.maskerFor('bot')!(VALUE)).not.toContain(VALUE)
  expect(restarted.maskerForStore()!(VALUE)).not.toContain(VALUE)
  expect(JSON.stringify([card, result, restarted.list(), readFileSync(join(home, 'secrets/meta.json'), 'utf8')])).not.toContain(VALUE)
  const host = createSecretToolHost({ vault: restarted, requests, scratchRoot: home })
  await expect(host.run({ threadId: 'bot', cwd: home, command: 'echo should-not-run', secrets: [{ name: 'OPENAI_API_KEY' }], timeoutMs: 1000, signal: new AbortController().signal })).rejects.toThrow('OPENAI_API_KEY is bound to OpenAI; use secret_fetch.')
  const adapter = createProfileSecretAdapter({ profileRoot: home, inheritProcessEnv: true, environment: { OPENAI_API_KEY: 'ambient-fallback' } })
  expect(() => adapter.resolveEnv('${secret:OPENAI_API_KEY}')).toThrow(/bound to OpenAI/)
  // Old-format records still work: absence of binding is unrestricted.
  restarted.store('UNBOUND', VALUE, { threadId: 'bot', keep: 'saved' })
  expect(adapter.resolveEnv('${secret:UNBOUND}')).toBe(VALUE)
  expect(restarted.bindingFor('UNBOUND')).toBeUndefined()
  requests.dispose()
})
it('offers and reuses saved secrets only for matching origin, header, format, paths and fixed headers', async () => {
  const { vault, requests } = fixture()
  const binding = resolveSecretBinding({ service: 'notion' })
  vault.store('KEY', VALUE, { threadId: 'first', keep: 'saved', binding })
  const bindings = [undefined, { ...binding, serviceId: undefined, origin: 'https://other.com' }, { ...binding, serviceId: undefined, header: 'Other' }, { ...binding, serviceId: undefined, format: '{}' }, { ...binding, serviceId: undefined, paths: ['/other'] }, { ...binding, serviceId: undefined, headers: {} }, binding]
  for (const wanted of bindings) {
    const asked = requests.request('second', { name: 'KEY', label: 'Key', reason: 'Read', binding: wanted })
    const [card] = requests.list('second')
    expect(card.savedExists).toBe(wanted === binding)
    if (wanted === binding) { requests.useSaved('second', card.requestId); expect((await asked).kind).toBe('saved_reused') }
    else { expect(() => requests.useSaved('second', card.requestId)).toThrow(/No saved secret/); requests.decline('second', card.requestId); await asked }
  }
  requests.dispose()
})

it('accepts bindings through the bot tool only, while threads keep their original schema and input', async () => {
  const { secretTools } = await import('../../src/mms/run/mcp/appTools/secrets')
  const { home, vault, requests } = fixture()
  const host = createSecretToolHost({ vault, requests, scratchRoot: home })
  const [request] = secretTools({ secrets: () => host } as never)
  expect(request.botInputSchema?.properties).toHaveProperty('for')
  expect(request.inputSchema.properties).not.toHaveProperty('for')
  const context = (bot: boolean) => ({ turn: { threadId: 'bot', ...(bot ? { bot: {} } : {}) }, transport: 'mcp', caller: { threadId: 'bot' }, signal: new AbortController().signal } as never)
  for (const target of [{ service: 'openai' }, { origin: 'https://api.example.com' }]) {
    const result = request.handler({ label: 'Key', reason: 'Read', for: target }, context(true))
    const [card] = requests.list('bot')
    expect(card.binding?.host).toBe('service' in target ? 'api.openai.com' : 'api.example.com')
    requests.answer('bot', card.requestId, VALUE, 'saved')
    expect(JSON.stringify(await result)).not.toContain(VALUE)
  }
  expect((await request.handler({ label: 'Key', reason: 'Read', for: { origin: 'http://host' } }, context(true))).isError).toBe(true)
  expect((await request.handler({ label: 'Key', reason: 'Read', for: { service: 'openai' } }, context(false))).isError).toBe(true)
  requests.dispose()
})

it('offers the request cards to phones and other computers, routes /secform, and keeps values out of the ledger match', async () => {
  const { METHOD_ACCESS } = await import('../../src/shared/net/accessClasses')
  const { ROUTED_METHODS, ROUTED_SECRET_KEYS } = await import('../../src/shared/bridge/routed')
  const { SECRET_METHODS } = await import('../../src/shared/secretRequests')
  const { BRIDGE_REMOTE_METHODS, remoteLedgerMatch } = await import('../../src/mms/bridge/remote/capabilities')
  const secform = ['secrets.share', 'secrets.shares.list', 'secrets.shares.revoke']
  // A phone answers a thread's request cards as its person (`MmsBackend`), and so does another computer's window (routed).
  const cards = ['secrets.requests.list', 'secrets.requests.answer', 'secrets.requests.decline', 'secrets.requests.useSaved']
  for (const method of [...secform, ...cards]) expect(ROUTED_METHODS[method]).toMatchObject({ target: 'thread', via: 'domain' })
  expect(ROUTED_SECRET_KEYS['secrets.share']).toEqual(['values'])
  expect(ROUTED_SECRET_KEYS['secrets.requests.answer']).toEqual(['value'])
  for (const method of cards) expect(Object.hasOwn(BRIDGE_REMOTE_METHODS, method)).toBe(true)
  expect(remoteLedgerMatch('secrets.requests.answer')!({ threadId: 't', requestId: 'r', value: VALUE, keep: 'thread' })).toEqual({ threadId: 't', requestId: 'r', keep: 'thread' })
  // A phone may keep a key pasted into its chat (bridge only); another computer's window never sends it here.
  expect(METHOD_ACCESS['secrets.keepPasted']).toBe('work')
  expect(Object.hasOwn(BRIDGE_REMOTE_METHODS, 'secrets.keepPasted')).toBe(true)
  expect(METHOD_ACCESS['routed.secrets.keepPasted']).toBeUndefined()
  expect(ROUTED_METHODS['secrets.keepPasted']).toBeUndefined()
  // Saved secrets themselves (Settings → Secrets) stay on their computer.
  for (const method of SECRET_METHODS.filter((name) => !secform.includes(name) && !cards.includes(name) && name !== 'secrets.keepPasted')) {
    expect(METHOD_ACCESS[method]).toBeUndefined()
    expect(METHOD_ACCESS[`routed.${method}`]).toBeUndefined()
    expect(ROUTED_METHODS[method]).toBeUndefined()
  }
})
it('returns the binding refusal through the tool before starting a command', async () => {
  const { secretTools } = await import('../../src/mms/run/mcp/appTools/secrets')
  const { home, vault, requests } = fixture()
  vault.store('KEY', VALUE, { keep: 'saved', threadId: 'bot', binding: resolveSecretBinding({service:'github'}) })
  const [,run] = secretTools({ secrets: () => createSecretToolHost({vault, requests, scratchRoot:home}) } as never)
  const output = await run.handler({command:'echo forbidden',secrets:[{name:'KEY'}]}, {turn:{threadId:'bot',projectPath:home},transport:'mcp',caller:{threadId:'bot'},signal:new AbortController().signal} as never)
  expect(output).toEqual({text:'KEY is bound to GitHub; use secret_fetch.',isError:true})
  requests.dispose()
})

// Old writers, restarts, missing/corrupt authority, stale copies, deletion and unbound controls.
it.each(['store', 'grant', 'markUsed', 'delete', 'sweep'] as const)('keeps bindings after the v0.1.3 %s writer rewrites metadata', async operation => {
  const {home, vault, requests} = fixture()
  const binding = resolveSecretBinding({service: 'github'})
  vault.store('BOUND', VALUE, {threadId: 'bot', keep: 'saved', binding})
  let oldNow = Date.now()
  const old = new OldMetaReader({profileRoot: home, threadAlive: () => false, now: () => oldNow})
  old.store('OTHER', 'other-value', {threadId: 'old', keep: 'thread'})
  if (operation === 'store') old.store('NEW', 'new-value', {threadId: 'old', keep: 'saved'})
  if (operation === 'grant') old.grant('BOUND', 'old')
  if (operation === 'markUsed') old.markUsed('BOUND')
  if (operation === 'delete') old.delete('OTHER')
  if (operation === 'sweep') {
    old.store('EXPIRED', 'expiring-value', {threadId: 'old', keep: 'day'})
    oldNow += 24 * 60 * 60 * 1000 + 1
    expect(old.sweep()).toContain('EXPIRED')
  }
  expect(JSON.parse(readFileSync(join(home, 'secrets/meta.json'), 'utf8')).BOUND).not.toHaveProperty('binding')
  const restarted = new SecretVault({profileRoot: home, threadAlive: () => true})
  expect(restarted.bindingFor('BOUND')).toEqual(binding)
  restarted.allowCopies('bot', true)
  expect(restarted.fileFor('BOUND', 'bot')).toBeUndefined()
  expect(existsSync(join(home, 'secrets/threads/bot/BOUND'))).toBe(false)
  const adapter = createProfileSecretAdapter({profileRoot: home, inheritProcessEnv: false})
  expect(() => adapter.resolveEnv('${secret:BOUND}')).toThrow(/bound/)
  const host = createSecretToolHost({vault: restarted, requests, scratchRoot: home})
  await expect(host.run({threadId: 'bot', cwd: home, command: 'echo forbidden', secrets: [{name: 'BOUND'}], timeoutMs: 1000, signal: new AbortController().signal})).rejects.toThrow(/bound/)
  expect(restarted.maskerFor('bot')!(VALUE)).not.toContain(VALUE)
  requests.dispose()
})
it.each(['valid', 'missing', 'unreadable', 'invalid JSON', 'invalid entry', 'unknown service', 'non-object', 'custom header', 'custom format', 'custom extras'] as const)('keeps bound keys closed with %s bindings without breaking an unbound key', async state => {
  const {home, vault, requests} = fixture()
  vault.store('BOUND', VALUE, {threadId: 'bot', keep: 'saved', binding: resolveSecretBinding({service: 'github'})})
  vault.store('PLAIN', 'plain-value', {threadId: 'bot', keep: 'saved'})
  const path = join(home, 'secrets/bindings.json')
  if (state === 'missing') rmSync(path, {force: true})
  else if (state === 'unreadable') { rmSync(path); mkdirSync(path) }
  else if (state !== 'valid') {
    const badEntries = {
      'invalid entry': {origin: 5},
      'unknown service': {service: 'nope'},
      'non-object': 5,
      'custom header': {origin: 'https://api.example.com', header: 'X-Key', format: 'Bearer {}'},
      'custom format': {origin: 'https://api.example.com', header: 'Authorization', format: '{}'},
      'custom extras': {origin: 'https://api.example.com', header: 'Authorization', format: 'Bearer {}', paths: ['/admin']}
    }
    writeFileSync(path, state === 'invalid JSON' ? '{' : JSON.stringify({BOUND: badEntries[state]}))
  }
  const copy = join(home, 'secrets/threads/bot/BOUND')
  mkdirSync(join(home, 'secrets/threads/bot'), {recursive: true}); writeFileSync(copy, VALUE)
  const restarted = new SecretVault({profileRoot: home, threadAlive: () => true})
  // Exercise fileFor itself before syncFiles can remove the stale copy.
  expect(restarted.fileFor('BOUND', 'bot')).toBeUndefined()
  expect(() => restarted.list()).not.toThrow()
  if (state !== 'valid') expect(restarted.list().find(entry=>entry.name==='BOUND')?.binding).toMatchObject({unavailable:true})
  const adapter = createProfileSecretAdapter({profileRoot: home, inheritProcessEnv: false})
  expect(() => adapter.resolveEnv('${secret:BOUND}')).toThrow(/bound/)
  expect(adapter.resolveEnv('${secret:PLAIN}')).toBe('plain-value')
  const host = createSecretToolHost({vault: restarted, requests, scratchRoot: home})
  await expect(host.run({threadId: 'bot', cwd: home, command: 'echo forbidden', secrets: [{name: 'BOUND'}], timeoutMs: 1000, signal: new AbortController().signal})).rejects.toThrow(/bound/)
  writeFileSync(join(home, 'secrets/meta.json'), '{')
  expect(adapter.resolveEnv('${secret:PLAIN}')).toBe('plain-value')
  requests.dispose()
})
it('removes a binding on delete and leaves bound keys out of automation pickers', () => {
  const {home, vault, requests} = fixture()
  vault.store('BOUND', VALUE, {threadId: 'bot', keep: 'saved', binding: resolveSecretBinding({service: 'github'})})
  vault.store('PLAIN', VALUE, {threadId: 'bot', keep: 'saved'})
  expect(vault.savedKeyNames()).toEqual(['PLAIN'])
  vault.delete('BOUND')
  expect(vault.bindingFor('BOUND')).toBeUndefined()
  expect(JSON.parse(readFileSync(join(home, 'secrets/bindings.json'), 'utf8'))).not.toHaveProperty('BOUND')
  vault.store('BOUND', VALUE, {threadId: 'bot', keep: 'saved'})
  expect(createProfileSecretAdapter({profileRoot: home, inheritProcessEnv: false}).resolveEnv('${secret:BOUND}')).toBe(VALUE)
  requests.dispose()
})
it.each(['https://API.github.com:443.', 'https://API.GITHUB.COM.', 'https://api.github.com:443', 'https://API.OPENAI.COM.:443/'])('uses the known service limits for normalised origin %s', origin => {
  const expected = resolveSecretBinding({service: origin.toLowerCase().includes('github') ? 'github' : 'openai'})
  expect(resolveSecretBinding({origin})).toEqual(expected)
})
it.each(['https://localhost', 'https://localhost.', 'https://printer', 'https://api.local', 'https://api.internal', 'https://api.localhost', 'https://api.example.com:0'])('refuses local custom origin %s', origin => {
  expect(() => resolveSecretBinding({origin})).toThrow()
})

it('stores known service ids and uses the current service table for saved reuse', () => {
  const {home, vault, requests} = fixture()
  const original = structuredClone(SECRET_SERVICES.notion)
  try {
    vault.store('KEY', VALUE, {threadId: 'bot', keep: 'saved', binding: resolveSecretBinding({service: 'notion'})})
    expect(JSON.parse(readFileSync(join(home, 'secrets/bindings.json'), 'utf8')).KEY).toEqual({service: 'notion'})
    SECRET_SERVICES.notion.headers = {'Notion-Version': 'future-fixture-version'}
    const binding = resolveSecretBinding({service: 'notion'})
    expect(vault.bindingFor('KEY')?.headers).toEqual(binding.headers)
    expect(vault.isSaved('KEY', binding)).toBe(true)
  } finally { SECRET_SERVICES.notion = original; requests.dispose() }
})
it.each(['valid', 'malformed'] as const)('caches %s binding file reads across references while observing atomic replacements', state => {
  const {home, vault, requests} = fixture()
  vault.store('KEY', VALUE, {threadId: 'bot', keep: 'saved', binding: resolveSecretBinding({service: 'github'})})
  if (state === 'malformed') writeFileSync(join(home, 'secrets/bindings.json'), '{')
  const adapter = createProfileSecretAdapter({profileRoot: home, inheritProcessEnv: false})
  const spy = vi.mocked(readFileSync).mockClear()
  try {
    for (let n = 0; n < 4; n++) expect(() => adapter.resolveEnv('${secret:KEY}')).toThrow(/bound/)
    expect(spy.mock.calls.filter(([path]) => /[\\/]bindings\.json$/.test(String(path)))).toHaveLength(1)
    const path = join(home, 'secrets/bindings.json')
    const replacement = path + '.new'
    writeFileSync(replacement, '{"KEY":{"service":"openai"}}'); renameSync(replacement, path)
    expect(() => adapter.resolveEnv('${secret:KEY}')).toThrow(/OpenAI/)
    expect(spy.mock.calls.filter(([path]) => /[\\/]bindings\.json$/.test(String(path)))).toHaveLength(2)
  } finally { spy.mockClear(); requests.dispose() }
})
it.each(['old delete', 'failed write'] as const)('does not inherit a binding after %s when an unbound value is stored', cause => {
  const {home, vault, requests} = fixture()
  const binding = resolveSecretBinding({service: 'github'})
  if (cause === 'old delete') {
    vault.store('KEY', VALUE, {threadId:'bot', keep:'saved', binding})
    new OldMetaReader({profileRoot:home, threadAlive:()=>true}).delete('KEY')
  } else {
    mkdirSync(join(home,'secrets'), {recursive:true})
    writeFileSync(join(home,'secrets/refs.json'), '{')
    expect(()=>vault.store('KEY',VALUE,{threadId:'bot',keep:'saved',binding})).toThrow()
    writeFileSync(join(home,'secrets/refs.json'), '{}')
  }
  expect(vault.has('KEY')).toBe(true)
  expect(vault.freeName('KEY')).toBe('KEY_2')
  expect(vault.isSaved('KEY',binding)).toBe(false)
  vault.store('KEY', VALUE, {threadId:'bot', keep:'saved'})
  expect(vault.bindingFor('KEY')).toBeUndefined()
  expect(existsSync(join(home,'secrets/bound/KEY'))).toBe(false)
  expect(createProfileSecretAdapter({profileRoot:home,inheritProcessEnv:false}).resolveEnv('${secret:KEY}')).toBe(VALUE)
  requests.dispose()
})
it('does not overwrite unreadable binding data when storing another bound key', () => {
  const {home,vault,requests}=fixture()
  vault.store('FIRST',VALUE,{threadId:'bot',keep:'saved',binding:resolveSecretBinding({service:'github'})})
  const path=join(home,'secrets/bindings.json')
  writeFileSync(path,'{"FIRST":')
  expect(()=>vault.store('SECOND',VALUE,{threadId:'bot',keep:'saved',binding:resolveSecretBinding({service:'openai'})})).toThrow(/binding/i)
  expect(readFileSync(path,'utf8')).toBe('{"FIRST":')
  expect(vault.value('SECOND')).toBeUndefined()
  requests.dispose()
})
it.each(['https://x.home.arpa','https://x.lan','https://127.0.0.1.nip.io','https://10-0-0-1.sslip.io'])('refuses private convention host %s', origin=>{
  expect(()=>resolveSecretBinding({origin})).toThrow()
})
it.each((['store', 'setKey'] as const).flatMap(method => ['{', 'null', '[]'].map(contents => [method, contents] as const)))('keeps existing authority if %s cannot establish absence from %s', (method, contents) => {
  const {home,vault,requests}=fixture()
  const binding=resolveSecretBinding({service:'github'})
  vault.store('KEY',VALUE,{threadId:'bot',keep:'saved',binding})
  const path=join(home,'secrets/refs.json')
  const original=readFileSync(path,'utf8')
  writeFileSync(path,contents)
  expect(()=>method==='store' ? vault.store('KEY','new-value',{threadId:'bot',keep:'saved'}) : vault.setKey('KEY','new-value')).toThrow()
  writeFileSync(path,original)
  expect(vault.bindingFor('KEY')).toEqual(binding)
  expect(existsSync(join(home,'secrets/bound/KEY'))).toBe(true)
  expect(()=>createProfileSecretAdapter({profileRoot:home,inheritProcessEnv:false}).resolveEnv('${secret:KEY}')).toThrow(/bound/)
  requests.dispose()
})

it('keeps a fresh key unbound after an older delete, restart and sweep', () => {
  const {home, vault, requests} = fixture()
  vault.store('BOUND', VALUE, {threadId:'bot', keep:'saved', binding:resolveSecretBinding({service:'github'})})
  new OldMetaReader({profileRoot:home, threadAlive:()=>true}).delete('BOUND')
  const restarted = new SecretVault({profileRoot:home, threadAlive:()=>true})
  restarted.sweep()
  restarted.store('BOUND', 'fresh-unbound-value', {threadId:'bot', keep:'saved'})
  expect(restarted.bindingFor('BOUND')).toBeUndefined()
  expect(restarted.list().find(entry=>entry.name==='BOUND')).not.toHaveProperty('binding')
  expect(createProfileSecretAdapter({profileRoot:home,inheritProcessEnv:false}).resolveEnv('${secret:BOUND}')).toBe('fresh-unbound-value')
  requests.dispose()
})
it('sweeps the binding and guard when this build finds a value gone', () => {
  const {home, vault, requests} = fixture()
  vault.store('BOUND', VALUE, {threadId:'bot', keep:'saved', binding:resolveSecretBinding({service:'github'})})
  deleteProfileSecret(home, 'BOUND')
  const restarted = new SecretVault({profileRoot:home, threadAlive:()=>true})
  expect(restarted.sweep()).toContain('BOUND')
  expect(restarted.bindingFor('BOUND')).toBeUndefined()
  expect(existsSync(join(home,'secrets/bound/BOUND'))).toBe(false)
  expect(JSON.parse(readFileSync(join(home,'secrets/bindings.json'),'utf8'))).not.toHaveProperty('BOUND')
  requests.dispose()
})

it('explains an unreadable binding to the owner without replacing it or saving the new value', async () => {
  const {home, vault, requests} = fixture()
  const binding=resolveSecretBinding({service:'github'})
  vault.store('FIRST', VALUE, {threadId:'bot',keep:'saved',binding})
  const path=join(home,'secrets/bindings.json')
  const broken='{"FIRST":'
  writeFileSync(path,broken)
  void requests.request('bot',{label:'API key',reason:'Read updates',name:'SECOND',binding})
  const request=requests.list('bot')[0]
  const domains=new DomainHandlerRegistry()
  registerSecretMethods(domains,async()=>({requests,list:()=>vault.list(),delete:name=>vault.delete(name)}))
  const gui={connection:{clientType:'gui',binding:{profileId:'p',epoch:1},capabilities:new Set<string>()}} as unknown as HandlerContext
  await expect(domains.dispatch(gui,'secrets.requests.answer',{threadId:'bot',requestId:request.requestId,value:VALUE,keep:'saved'})).rejects.toMatchObject({code:'secret_store_failed',message:expect.stringMatching(/bound, service unavailable/i)})
  expect(readFileSync(path,'utf8')).toBe(broken)
  expect(vault.value('SECOND')).toBeUndefined()
  expect(requests.waiting('bot')).toBe(true)
  requests.dispose()
})

it.each(['malformed', 'directory'] as const)('still expires keys and deletes in Settings with a %s bindings file', async state => {
  const {home,requests} = fixture()
  let now=Date.UTC(2026,10,19)
  const vault=new SecretVault({profileRoot:home,threadAlive:()=>true,now:()=>now})
  for (const name of ['A_KEY','B_KEY']) vault.store(name,VALUE,{threadId:'bot',keep:'day'})
  const binding=resolveSecretBinding({service:'github'})
  vault.store('EXPIRED_BOUND',VALUE,{threadId:'bot',keep:'day',binding})
  for (const name of ['REMOVE_BOUND','KEEP_BOUND']) vault.store(name,VALUE,{threadId:'bot',keep:'saved',binding})
  const path=join(home,'secrets/bindings.json')
  const original=readFileSync(path,'utf8')
  if(state==='malformed') writeFileSync(path,'{not json')
  else {rmSync(path);mkdirSync(path)}
  now+=25*60*60*1000
  expect(vault.sweep()).toEqual(['A_KEY','B_KEY','EXPIRED_BOUND'])
  const adapter=createProfileSecretAdapter({profileRoot:home,inheritProcessEnv:false})
  for(const name of ['A_KEY','B_KEY','EXPIRED_BOUND']) {
    expect(vault.value(name)).toBeUndefined()
    expect(vault.usableIn(name,'bot')).toBe(false)
    expect(adapter.resolveEnv('${secret:'+name+'}')).toBe('')
  }
  const domains=new DomainHandlerRegistry()
  registerSecretMethods(domains,async()=>({requests,list:()=>vault.list(),delete:name=>vault.delete(name)}))
  const gui={connection:{clientType:'gui',binding:{profileId:'p',epoch:1},capabilities:new Set<string>()}} as unknown as HandlerContext
  await expect(domains.dispatch(gui,'secrets.delete',{name:'REMOVE_BOUND'})).resolves.toEqual({deleted:true})
  expect(vault.value('REMOVE_BOUND')).toBeUndefined()
  expect(existsSync(join(home,'secrets/bound/REMOVE_BOUND'))).toBe(false)
  expect(existsSync(join(home,'secrets/bound/KEEP_BOUND'))).toBe(true)
  expect(()=>adapter.resolveEnv('${secret:KEEP_BOUND}')).toThrow(/bound/)
  expect(()=>vault.store('REMOVE_BOUND','fresh-value',{threadId:'bot',keep:'saved'})).toThrow(/unavailable|binding/i)
  if(state==='malformed') expect(readFileSync(path,'utf8')).toBe('{not json')
  else {expect(lstatSync(path).isDirectory()).toBe(true);rmSync(path,{recursive:true})}
  writeFileSync(path,original)
  // An intact entry still denies the name after the unreadable file becomes readable again.
  expect(vault.bindingFor('REMOVE_BOUND')).toEqual(binding)
  requests.dispose()
})
it('keeps a live value guarded when deletion cannot read the value file', () => {
  const {home,vault,requests}=fixture()
  vault.store('KEY',VALUE,{threadId:'bot',keep:'saved',binding:resolveSecretBinding({service:'github'})})
  writeFileSync(join(home,'secrets/bindings.json'),'{not json')
  const refs=join(home,'secrets/refs.json'), original=readFileSync(refs,'utf8')
  writeFileSync(refs,'{')
  expect(()=>vault.delete('KEY')).toThrow()
  expect(existsSync(join(home,'secrets/bound/KEY'))).toBe(true)
  writeFileSync(refs,original)
  expect(()=>createProfileSecretAdapter({profileRoot:home,inheritProcessEnv:false}).resolveEnv('${secret:KEY}')).toThrow(/bound/)
  requests.dispose()
})
it.each([false,true])('keeps parser details out of the owner key-save error with a binding=%s', async bound => {
  const {home,vault,requests}=fixture()
  if(bound) vault.store('KEY',VALUE,{threadId:'bot',keep:'saved',binding:resolveSecretBinding({service:'github'})})
  else {mkdirSync(join(home,'secrets'),{recursive:true})}
  const path=join(home,'secrets/refs.json')
  // An invalid prefix makes V8 quote a file excerpt in its SyntaxError.
  const privatePart='private-file-fragment-abcdef'
  const contents=privatePart+' {"OTHER":"'+VALUE+'"}'
  writeFileSync(path,contents)
  const domains=new DomainHandlerRegistry()
  registerAutomationMethods(domains,async()=>({keys:{list:()=>vault.savedKeyNames(),set:(name,value)=>vault.setKey(name,value)}}))
  const gui={connection:{clientType:'gui',binding:{profileId:'p',epoch:1},capabilities:new Set<string>()}} as unknown as HandlerContext
  let error:unknown
  try {await domains.dispatch(gui,'automations.keys.set',{name:'KEY',value:'new-value'})} catch(failure) {error=failure}
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toBe('The secret store could not be read. Nothing was stored.')
  for(const part of [privatePart,privatePart.slice(0,10),VALUE,VALUE.slice(0,12),'OTHER','Unexpected','JSON','position','SyntaxError']) expect(String(error)).not.toContain(part)
  expect(readFileSync(path,'utf8')).toBe(contents)
  requests.dispose()
})
