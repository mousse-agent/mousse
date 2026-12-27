/**
 * Account identity (S2): the account an instance runs as is the vendor's stable account id (or a
 * hash of the credential it runs with), never a plan or organization, so two accounts on the same
 * plan or in the same organization read apart. The gateway only keeps a salted hash of it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DriverContext } from '../../src/mms/harness/driver'
import { antigravityDriver } from '../../src/mms/harness/drivers/antigravity'
import { codexDriver } from '../../src/mms/harness/drivers/codex'
import { createRpcRuntime } from '../../src/mms/harness/drivers/pi/engines/rpc'
import { piCredentialSubject } from '../../src/mms/harness/drivers/pi/profile'
import { InstanceCounterStore } from '../../src/mms/harness/instances'
import { claudeAccountSubject } from '../../src/mms/harness/vendors/claude/accountSubject'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { PiStubAdapter } from '../support/piStub'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'

const homes: string[] = []
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-account-'))
  homes.push(dir)
  return dir
}

const claudeJson = (accountUuid: string, organizationUuid = 'org-1') =>
  JSON.stringify({ oauthAccount: { accountUuid, organizationUuid, emailAddress: `${accountUuid}@example.com`, organizationName: 'Acme' } })

describe('Claude account subject', () => {
  /** Files Claude Code would read, by path; anything else does not exist. */
  const read = (files: Record<string, string>) => (path: string) => {
    const text = files[path]
    if (text === undefined) throw new Error('ENOENT')
    return text
  }
  const workHome = (text: string, more: Record<string, string> = {}) => read({ [join('/homes/work', '.claude.json')]: text, ...more })
  const subject = (env: NodeJS.ProcessEnv, readText: (path: string) => string) =>
    claudeAccountSubject({ CLAUDE_CONFIG_DIR: '/homes/work', ...env }, { readText, home: '/users/me', platform: 'linux' })

  it('tells two claude.ai users of one organization apart, from the home Claude Code reads', () => {
    const a = subject({}, workHome(claudeJson('user-a')))
    const b = subject({}, workHome(claudeJson('user-b')))
    expect(a).toBeDefined()
    expect(b).toBeDefined()
    expect(a).not.toBe(b)
    // No account recorded in the home: unknown, never a shared placeholder.
    expect(subject({}, read({}))).toBeUndefined()
    expect(subject({}, workHome('{}'))).toBeUndefined()
  })

  it('keys a token or key sign-in by its credential, with the stored sign-in, without exposing it', () => {
    const stored = workHome(claudeJson('user-a'))
    const one = subject({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-one' }, stored)
    const two = subject({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-two' }, stored)
    expect(one).not.toBe(two)
    expect(one).not.toContain('sk-ant')
    expect(one).not.toBe(subject({}, stored))
    // Claude Code may still use the stored sign-in (a key it was told to refuse): it is part of the id.
    expect(subject({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-one' }, workHome(claudeJson('user-b')))).not.toBe(one)
    // A proxy alone is not a credential: the stored account still decides, and the route is part of it.
    const proxied = subject({ ANTHROPIC_BASE_URL: 'https://proxy.example' }, stored)
    expect(proxied).toMatch(/^claude\.ai:user-a:/)
    expect(proxied).not.toBe(subject({}, stored))
    // Nothing Mousse can see: unknown.
    expect(subject({}, read({}))).toBeUndefined()
  })

  it('on Bedrock, reads the AWS access key the calls are signed with; a profile without static keys is unknown', () => {
    const stored = claudeJson('user-a')
    const credentials = (key: string) => `[default]\naws_access_key_id = AKIADEFAULT\n\n[work]\naws_access_key_id = ${key}\naws_secret_access_key = secret\n`
    const files = (key: string) => workHome(stored, { [join('/users/me', '.aws', 'credentials')]: credentials(key) })
    const bedrock = { CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'work' }
    const one = subject(bedrock, files('AKIAONE'))
    expect(one).toMatch(/^bedrock:key:/)
    expect(one).not.toContain('AKIAONE')
    // The same profile name over another key is another account.
    expect(subject(bedrock, files('AKIATWO'))).not.toBe(one)
    expect(subject({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_ACCESS_KEY_ID: 'AKIAENV' }, workHome(stored))).toMatch(/^bedrock:key:/)
    // SSO, roles, the default chain: Mousse cannot tell, so unknown (never the stored claude.ai account).
    expect(subject({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'sso' }, files('AKIAONE'))).toBeUndefined()
    expect(subject({ CLAUDE_CODE_USE_BEDROCK: '1' }, workHome(stored))).toBeUndefined()
  })

  it('an apiKeyHelper or route in Claude Code\'s settings is honoured: the stored sign-in is not taken for the account', () => {
    const settings = (value: unknown) => workHome(claudeJson('user-a'), { [join('/homes/work', 'settings.json')]: JSON.stringify(value) })
    expect(subject({}, settings({ apiKeyHelper: '~/bin/get-key.sh' }))).toBeUndefined()
    expect(subject({}, settings({ env: { CLAUDE_CODE_USE_BEDROCK: '1' } }))).toBeUndefined()
    expect(subject({}, settings({ env: { ANTHROPIC_API_KEY: 'sk-ant-api-one' } }))).toMatch(/env:/)
  })
})

describe('gateway account state', () => {
  it('hashes the subject with a per-profile salt and the home; the snapshot never carries the subject', async () => {
    const first = new InstanceCounterStore(home())
    const second = new InstanceCounterStore(home())
    expect(first.accountIdentity('default', 'user-a')).toBe(first.accountIdentity('default', 'user-a'))
    expect(first.accountIdentity('default', 'user-a')).not.toBe(first.accountIdentity('private:claude:work', 'user-a'))
    expect(first.accountIdentity('default', 'user-a')).not.toBe(second.accountIdentity('default', 'user-a'))

    let subject = 'claude.ai:user-a:org-1'
    const adapter = new PiStubAdapter()
    const claude = adapterDriver({ ...adapter, driver: 'claude', startTurn: adapter.startTurn.bind(adapter), interrupt: adapter.interrupt.bind(adapter) }, {
      runtime: { auth: async () => ({ state: 'signed_in', account: { label: 'Claude Max' }, subject }), forgetConversation: () => {} }
    })
    let stored: unknown = { claude: { driver: 'claude', enabled: true } }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored }), write: (next) => { stored = next.instances } } })
    const profileHome = home()
    const harness = testHarness({ drivers: [claude], instances, profileHome })
    try {
      const before = await harness.instances.recheck('claude')
      // Same plan and organization, another user: the generation moves on.
      subject = 'claude.ai:user-b:org-1'
      const after = await harness.instances.recheck('claude')
      expect(before.auth.account?.label).toBe(after.auth.account?.label)
      expect(before.auth.account?.id).not.toBe(after.auth.account?.id)
      expect(JSON.stringify(after)).not.toContain('user-b')
      expect(new InstanceCounterStore(profileHome).get('claude').accountGeneration).toBe(1)
    } finally {
      harness.stop()
    }
  })
})

describe('an account named by something that may stand for another one (`subjectUnsure`)', () => {
  const context = (over: object = {}) => ({ instanceId: 'x', builtIn: true, config: {}, env: { env: {} }, stateDir: '/nowhere', profileHome: '/nowhere', findBinary: () => undefined, changed: () => {}, ...over }) as unknown as DriverContext

  it('is a Codex email with no workspace, a cloud profile\'s name, and the first Antigravity entry\'s sign-in', () => {
    const codex = codexDriver({ builtIn: () => ({}) as never }).create(context())
    expect(codex.subjectUnsure!('chatgpt:me@example.com')).toBe(true)
    expect(codex.subjectUnsure!(JSON.stringify(['chatgpt:terminal-workspace:ws-1', 'me@example.com']))).toBe(false)
    expect(codex.subjectUnsure!('api_key:0123')).toBe(false)

    const unused = (() => { throw new Error('unused') }) as never
    const pi = createRpcRuntime(context({ instanceId: 'pi:amazon-bedrock' }), 'amazon-bedrock', 'Bedrock', () => undefined, { runtime: unused, catalog: unused })
    expect(pi.subjectUnsure!(piCredentialSubject('amazon-bedrock', undefined, { AWS_PROFILE: 'work' })!)).toBe(true)
    expect(pi.subjectUnsure!(piCredentialSubject('openai', { type: 'api_key', key: 'sk-1' }, {})!)).toBe(false)

    const service = { useAgyFinder: () => {} } as never
    const antigravity = antigravityDriver({ builtIn: () => service, entry: () => service })
    expect(antigravity.create(context()).subjectUnsure!('any')).toBe(true)
    expect(antigravity.create(context({ builtIn: false })).subjectUnsure!('any')).toBe(false)
  })
})
