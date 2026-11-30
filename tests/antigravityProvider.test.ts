import { once } from 'node:events'
import { createServer } from 'node:http'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { AntigravityProviderService, terminalLoginFailure } from '../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { antigravityStdout, forwardAntigravityCallback, terminalLoginAnswer, terminalLoginState } from '../src/mms/harness/acp/presets/antigravity'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'

const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=owned-state&redirect_uri=http%3A%2F%2F127.0.0.1%3A41414%2F'

describe('Antigravity ACP auth transport', () => {
  it('removes the official auth line from ACP stdout without altering JSON-RPC', async () => {
    const onAuth = vi.fn()
    const output: Buffer[] = []
    const transform = antigravityStdout(onAuth)
    transform.on('data', (chunk: Buffer) => output.push(chunk))
    Readable.from([`{"jsonrpc":"2.0","id":1}\nOpen the following link to authenticate the ACP server: ${authUrl}\n`, '{"jsonrpc":"2.0","id":2}\n']).pipe(transform)
    await once(transform, 'end')
    expect(onAuth).toHaveBeenCalledWith(authUrl)
    expect(Buffer.concat(output).toString()).toBe('{"jsonrpc":"2.0","id":1}\n{"jsonrpc":"2.0","id":2}\n')
  })

  // `agy acp --login` (agy 1.5.20): Google's page `https://antigravity.google/oauth-callback` shows the code. The link's
  // other parameters as that agy printed them; the ids here are made up.
  const oob = 'https://accounts.google.com/o/oauth2/auth?client_id=c&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s1'
  it.each([
    ['the terminal sign-in link', oob, 's1'],
    ['the same on the v2 path', oob.replace('/o/oauth2/auth', '/o/oauth2/v2/auth'), 's1'],
    ["the browser sign-in's loopback link (agy 1.5.20)", oob.replace('https%3A%2F%2Fantigravity.google%2Foauth-callback', 'http%3A%2F%2Flocalhost%3A43123%2Fauth%2Fcallback'), undefined],
    ['another page to return to', oob.replace('antigravity.google', 'attacker.example'), undefined],
    ['a page that is not Google', oob.replace('accounts.google.com', 'accounts.google.com.example'), undefined],
    ['two states', `${oob}&state=s2`, undefined]
  ])('takes the state of %s only when it is that sign-in', (_name, link, state) => {
    expect(terminalLoginState(link)).toBe(state)
  })

  it.each([
    ['a code', '4/0Acode-xyz_1', '4/0Acode-xyz_1'],
    ['the page Google ended on, of this sign-in', 'https://antigravity.google/oauth-callback?state=s1&code=4%2F0A', 'https://antigravity.google/oauth-callback?state=s1&code=4%2F0A'],
    ['that page of another sign-in', 'https://antigravity.google/oauth-callback?state=s2&code=c', undefined],
    ['another page with this state', 'https://attacker.example/oauth-callback?state=s1&code=c', undefined],
    ['a second line', '4/0Acode\nsecond', undefined],
    ['spaces inside a code', 'four zero code', undefined]
  ])('types in %s, and nothing else', (_name, pasted, typed) => {
    if (typed) expect(terminalLoginAnswer(pasted, 's1')).toBe(typed)
    else expect(() => terminalLoginAnswer(pasted, 's1')).toThrow()
  })

  // What a failed `agy acp --login` printed, as agy words it, with a code or address in it: Mousse's own words come back.
  it.each([
    ['couldn\'t log in: token exchange failed: oauth2: "invalid_grant" "Malformed auth code." code=4/0Asecret', 'Google did not accept that code'],
    ['Error: Invalid state parameter in https://antigravity.google/oauth-callback?state=s&code=4%2F0Asecret', 'belongs to another sign-in'],
    ['couldn\'t log in: Google sign-in was canceled or access was denied', 'cancelled or access was denied'],
    ['couldn\'t log in: something new 4/0Asecret', 'could not finish the sign-in']
  ])('names why agy did not sign in, without its text: %s', (line, says) => {
    const failure = terminalLoginFailure(line)
    expect(failure).toContain(says)
    expect(failure).not.toMatch(/0Asecret|antigravity\.google|state=/)
  })

  it('rejects a callback for a different sign-in state before making a request', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    await expect(forwardAntigravityCallback(authUrl, 'http://127.0.0.1:41414/?state=other&code=abc')).rejects.toThrow(/does not match/)
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockRestore()
  })

  it('forwards only the pending Google callback to its loopback listener', async () => {
    let received = ''
    const server = createServer((request, response) => { received = request.url ?? ''; response.end('ok') })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing loopback port')
      const redirect = `http://127.0.0.1:${address.port}/`
      const ownedAuthUrl = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=owned-state&redirect_uri=${encodeURIComponent(redirect)}`
      await forwardAntigravityCallback(ownedAuthUrl, `${redirect}?state=owned-state&code=one-time-code`)
      expect(received).toBe('/?state=owned-state&code=one-time-code')
    } finally { server.close() }
  })

  it.skipIf(process.platform === 'win32')('runs a selected model through an ACP session and streams its reply', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-acp-test-'))
    const binaryDir = join(home, 'official-pair')
    mkdirSync(binaryDir)
    const binary = join(binaryDir, process.platform === 'win32' ? 'agy_acp_server.exe' : 'agy_acp_server.par')
    const helper = join(binaryDir, process.platform === 'win32' ? 'localharness_external.exe' : 'localharness_external')
    const sdk = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '../node_modules/@agentclientprotocol/sdk/dist/acp.js')).href
    const script = `import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from '${sdk}';\nimport { Readable, Writable } from 'node:stream';\nagent({name:'fixture'}).onRequest(methods.agent.initialize, () => ({protocolVersion:PROTOCOL_VERSION,authMethods:[],agentCapabilities:{}})).onRequest(methods.agent.session.new, () => ({sessionId:'fixture-session',configOptions:[{id:'model',name:'Model',type:'select',currentValue:'account-model',options:[{value:'account-model',name:'Account Model'}]}]})).onRequest(methods.agent.session.setConfigOption, () => ({configOptions:[]})).onRequest(methods.agent.session.prompt, async (c) => {await c.client.notify(methods.client.session.update,{sessionId:c.params.sessionId,update:{sessionUpdate:'tool_call',toolCallId:'tool-1',title:'Research',name:'start_subagent'}});await c.client.notify(methods.client.session.update,{sessionId:c.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ACP says hello'}}});await c.client.notify(methods.client.session.update,{sessionId:c.params.sessionId,update:{sessionUpdate:'tool_call_update',toolCallId:'tool-1',status:'completed'}});return {stopReason:'end_turn'};}).onNotification(methods.agent.session.cancel,()=>{}).connect(ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin)));\n`
    const fixture = join(binaryDir, 'fixture.mjs')
    writeFileSync(fixture, script)
    writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${fixture.replaceAll("'", "'\\''")}' "$@"\n`)
    writeFileSync(helper, '')
    chmodSync(binary, 0o755)
    const profile = join(home, 'profile')
    mkdirSync(join(profile, 'providers', 'antigravity'), { recursive: true })
    writeFileSync(join(profile, 'providers', 'antigravity', 'settings.json'), JSON.stringify({ signedIn: true, models: [{ id: 'older-model', label: 'Older Model' }] }))
    // The manual agent path is the instance config's, handed over by the gateway.
    const service = new AntigravityProviderService(profile, home, new UserQuestionService(), undefined, { launch: () => ({ binaryPath: binary }) })
    try {
      let streamed = ''
      const tools: Array<{ phase: string; title: string }> = []
      const result = await service.chat({ threadId: 'thread-1', cwd: home, model: 'account-model', prompt: 'Hello', onText: (value) => { streamed = value }, onTool: (event) => tools.push(event) })
      expect(result).toBe('ACP says hello')
      expect(streamed).toBe(result)
      expect(service.llmProvider()?.models).toEqual([{ id: 'account-model', label: 'Account Model' }])
      expect(tools).toEqual([
        expect.objectContaining({ phase: 'start', title: 'Antigravity subagent: Research' }),
        expect.objectContaining({ phase: 'complete', title: 'Antigravity subagent: Research' })
      ])
    } finally {
      service.stop()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('maps saved Antigravity session ids back to their Mousse threads', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-agy-sessions-'))
    const profile = join(home, 'profile')
    mkdirSync(join(profile, 'providers', 'antigravity'), { recursive: true })
    writeFileSync(join(profile, 'providers', 'antigravity', 'settings.json'), JSON.stringify({
      nativeSignedIn: true,
      sessions: {
        thr_a: { sessionId: 'ses-a', cwd: home, instanceId: 'antigravity' },
        thr_b: { sessionId: 'ses-b', cwd: home, instanceId: 'antigravity' }
      }
    }))
    const service = new AntigravityProviderService(profile, home, new UserQuestionService())
    try {
      expect(service.threadsForSessions(['ses-a', 'ses-missing'])).toEqual(new Map([['ses-a', 'thr_a']]))
      expect(service.threadsForSessions([])).toEqual(new Map())
    } finally {
      service.stop()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
