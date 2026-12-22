/**
 * What Claude Code sends Mousse about a call it asks about although the turn bypasses permissions, and whether the
 * call still asks under Full access. The shapes were recorded from Claude Code 2.1.354 in `bypassPermissions`
 * (2.1.351 sends the same); `decisionReasonType` and `requiresUserInteraction` are not in the SDK's types.
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { claudeAskSources, type ClaudeAskSources } from '../src/mms/harness/vendors/claude/accountSubject'
import { fullAccessAsker, type ClaudeAskFacts, type FullAccessAsker } from '../src/mms/harness/vendors/claude/fullAccessAsk'

const NONE: ClaudeAskSources = { rules: false, hooks: false }
const RULES: ClaudeAskSources = { rules: true, hooks: false }
const HOOKS: ClaudeAskSources = { rules: false, hooks: true }
const CHECK = 'Dangerous rm operation on critical path: /home/me'
const matchedAskRule = { source: 'userSettings', toolName: 'Bash' }

describe('a call Claude Code asks about under Full access', () => {
  type Row = [recorded: string, facts: ClaudeAskFacts, asker: Record<'none' | 'rules' | 'hooks', FullAccessAsker | undefined>]
  const always = (asker: FullAccessAsker | undefined) => ({ none: asker, rules: asker, hooks: asker })
  const recorded: Row[] = [
    ['its own check (rm -rf on the home folder)', { decisionReason: CHECK, decisionReasonType: 'safetyCheck' }, always(undefined)],
    ['its own check, on a variable that may be empty', { decisionReason: 'Dangerous rm operation on possibly-empty variable path: $S/*.png', decisionReasonType: 'safetyCheck' }, always(undefined)],
    ['an ask rule on some commands or files, or on one MCP tool', { decisionReasonType: 'rule' }, always('rule')],
    ['an ask rule on a whole tool', { matchedAskRule: { source: 'userSettings', toolName: 'Write' } }, always('rule')],
    ['two ask rules in one compound command', { decisionReasonType: 'subcommandResults' }, always('rule')],
    ['an ask rule and its own check', { decisionReason: CHECK, decisionReasonType: 'safetyCheck', matchedAskRule }, always('rule')],
    ['a hook that says ask, with a reason', { decisionReason: 'look first', decisionReasonType: 'hook' }, always('hook')],
    ['a hook that says ask, without one', { decisionReason: '', decisionReasonType: 'hook' }, always('hook')],
    // The same shape with and without a rule: only the user's settings can tell.
    ['its own check in a long command', { decisionReason: CHECK, decisionReasonType: 'subcommandResults' }, { none: undefined, rules: 'maybe', hooks: undefined }],
    // A rule on this tool is named, so another rule changes nothing; a hook is not named.
    ['an MCP tool that needs a person', { requiresUserInteraction: true }, { none: undefined, rules: undefined, hooks: 'maybe' }],
    ['an MCP tool that needs a person, and an ask rule', { requiresUserInteraction: true, matchedAskRule: { source: 'userSettings', toolName: 'mcp__probe__t' } }, always('rule')]
  ]
  it.each(recorded)('%s', (_name, facts, asker) => {
    expect(fullAccessAsker(facts, () => NONE)).toBe(asker.none)
    expect(fullAccessAsker(facts, () => RULES)).toBe(asker.rules)
    expect(fullAccessAsker(facts, () => HOOKS)).toBe(asker.hooks)
  })

  it('asks when the kind is missing or unknown and a rule or a hook of the user could be why, else runs', () => {
    for (const facts of [{}, { decisionReason: CHECK }, { decisionReasonType: 'somethingNew' }, { decisionReasonType: 7, decisionReason: CHECK }, { decisionReasonType: null }]) {
      expect(fullAccessAsker(facts, () => NONE), JSON.stringify(facts)).toBeUndefined()
      expect(fullAccessAsker(facts, () => RULES), JSON.stringify(facts)).toBe('maybe')
      expect(fullAccessAsker(facts, () => HOOKS), JSON.stringify(facts)).toBe('maybe')
    }
  })

  it('reads the settings only when the call does not say who asks', () => {
    const read = () => { throw new Error('settings read') }
    expect(fullAccessAsker({ decisionReasonType: 'safetyCheck', decisionReason: CHECK }, read)).toBeUndefined()
    expect(fullAccessAsker({ decisionReasonType: 'rule' }, read)).toBe('rule')
    expect(() => fullAccessAsker({ decisionReasonType: 'subcommandResults', decisionReason: CHECK }, read)).toThrow('settings read')
  })
})

describe('the ask rules and hooks in the user\'s Claude settings', () => {
  const user = join('/users/me', '.claude', 'settings.json')
  const fail = (code: string) => Object.assign(new Error(code), { code })
  const check = (files: Record<string, string | Error>, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
    claudeAskSources(options.env ?? {}, {
      readText: (path) => {
        const text = files[path]
        if (text === undefined) throw fail('ENOENT')
        if (typeof text !== 'string') throw text
        return text
      },
      home: '/users/me',
      platform: 'linux',
      ...(options.cwd ? { cwd: options.cwd } : {})
    })
  const ask = JSON.stringify({ permissions: { ask: ['Bash(git push:*)'] } })
  const hook = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'check' }] }] } })

  it('are none without a file, in an empty file, and in one that holds only other settings', () => {
    expect(check({})).toEqual(NONE)
    expect(check({ [user]: ' \n' })).toEqual(NONE)
    expect(check({ [user]: JSON.stringify({ permissions: { allow: ['Bash'], ask: [] }, hooks: { Stop: [{}], PreToolUse: [] } }) })).toEqual(NONE)
  })

  it('are found in every file Claude Code reads for the turn\'s folder, and in no other', () => {
    expect(check({ [user]: ask })).toEqual(RULES)
    expect(check({ [user]: hook })).toEqual(HOOKS)
    expect(check({ '/etc/claude-code/managed-settings.json': ask, [user]: hook })).toEqual({ rules: true, hooks: true })
    const env = { CLAUDE_CONFIG_DIR: '/homes/work' }
    expect(check({ [user]: ask }, { env })).toEqual(NONE)
    expect(check({ [join('/homes/work', 'settings.json')]: ask }, { env })).toEqual(RULES)
    for (const name of ['settings.json', 'settings.local.json']) {
      const project = { [join('/work/app', '.claude', name)]: ask }
      expect(check(project, { cwd: '/work/app' })).toEqual(RULES)
      expect(check(project, { cwd: '/work/app/sub' })).toEqual(NONE)
      expect(check(project)).toEqual(NONE)
    }
  })

  it('may be there when a file cannot be read or is not settings', () => {
    const both = { rules: true, hooks: true }
    for (const broken of [fail('EACCES'), fail('EISDIR'), new Error('no code'), 'not json', '[]', '"text"']) expect(check({ [user]: broken }), String(broken)).toEqual(both)
    // Nothing is there: the folder of the file is itself a file.
    expect(check({ [user]: fail('ENOTDIR') })).toEqual(NONE)
    // A shape Mousse does not know counts as something.
    expect(check({ [user]: JSON.stringify({ permissions: { ask: { Bash: true } } }) })).toEqual(RULES)
    expect(check({ [user]: JSON.stringify({ hooks: 'elsewhere' }) })).toEqual(HOOKS)
  })
})
