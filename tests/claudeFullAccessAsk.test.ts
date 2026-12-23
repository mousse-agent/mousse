/**
 * What Claude Code sends Mousse about a call it asks about although the turn bypasses permissions, and whether the
 * call still asks under Full access. The shapes were recorded from Claude Code 2.1.354 in `bypassPermissions`
 * (2.1.351 to 2.1.355 send the same); `decisionReasonType`, `decisionReasonCode` and `requiresUserInteraction` are not in the
 * SDK's types. `tests/live/claudeFullAccessAsks.test.ts` runs the main ones against the real Claude Code.
 */
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { claudeAskSources, type ClaudeAskSources } from '../src/mms/harness/vendors/claude/accountSubject'
import { claudeReportedMode, describeFullAccessAsker, fullAccessAsker, type ClaudeAskFacts, type FullAccessAsker } from '../src/mms/harness/vendors/claude/fullAccessAsk'

const NONE: ClaudeAskSources = { rules: false, hooks: false, blockedReads: false, deniedFiles: false }
const RULES: ClaudeAskSources = { ...NONE, rules: true }
const HOOKS: ClaudeAskSources = { ...NONE, hooks: true }
const READS: ClaudeAskSources = { ...NONE, blockedReads: true }
const FILES: ClaudeAskSources = { ...NONE, deniedFiles: true }
const CHECK = 'Dangerous rm operation on critical path: /home/me'
const UNREAD = "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal. Read the command, and don't go ahead if you can't tell what it does."
const matchedAskRule = { source: 'userSettings', toolName: 'Bash' }

describe('a call Claude Code asks about under Full access', () => {
  type Askers = Record<'none' | 'rules' | 'hooks' | 'reads' | 'files', FullAccessAsker | undefined>
  type Row = [recorded: string, facts: ClaudeAskFacts, asker: Askers]
  const always = (asker: FullAccessAsker | undefined): Askers => ({ none: asker, rules: asker, hooks: asker, reads: asker, files: asker })
  /** Claude Code's own check: it runs, unless the user's settings hold something the check may be hiding. */
  const own: Askers = { none: undefined, rules: undefined, hooks: 'maybe', reads: 'maybe', files: 'maybe' }
  const recorded: Row[] = [
    ['its own check: rm -rf ~', { decisionReason: CHECK, decisionReasonType: 'safetyCheck', decisionReasonCode: 'wide_removal' }, own],
    ['its own check: rm -f $S/*.png', { decisionReason: 'Dangerous rm operation on possibly-empty variable path: $S/*.png in `rm -f $S/*.png` (rewrite it as "${S:?}"/*.png or use a literal path)', decisionReasonType: 'safetyCheck', decisionReasonCode: 'wide_removal' }, own],
    ['its own check: rmdir ~', { decisionReason: 'Dangerous rmdir operation on critical path: /home/me', decisionReasonType: 'safetyCheck', decisionReasonCode: 'wide_removal' }, own],
    // A target it cannot follow: the same check, sent without a code.
    ['its own check: rm -rf $(…)', { decisionReason: 'Dangerous rm operation on statically-unresolvable target: command substitution output', decisionReasonType: 'safetyCheck' }, own],
    ['its own check: for d in $S/a $S/b; do rm -rf $d/*; done', { decisionReason: 'Dangerous rm operation on possibly-empty variable path: $d/* in `rm -rf $d/*` (rewrite it as "${d:?}"/* or use a literal path)', decisionReasonType: 'safetyCheck' }, own],
    ['its own check: cd $S && rm -rf *', { decisionReason: "Dangerous rm operation on '*': Claude Code can't follow the directory changes in this command, so it can't tell what that would remove", decisionReasonType: 'safetyCheck' }, own],
    // A command that removes nothing, in words bash and zsh do not both read: f=(${(u)f}), or ${(f)L} as an argument.
    ['its own check: a command it cannot be sure it read', { decisionReason: UNREAD, decisionReasonType: 'safetyCheck' }, own],
    ['its own check: a command it cannot be sure it read, and an ask rule', { decisionReason: UNREAD, decisionReasonType: 'safetyCheck', matchedAskRule }, always('rule')],
    ['its own check on a removal in a command it cannot be sure it read', { decisionReason: 'Dangerous rm operation not ruled out — the shell may read this command differently than it was parsed', decisionReasonType: 'safetyCheck' }, own],
    // A protected file. Recorded in `acceptEdits`: while it bypasses permissions, these versions do not ask about one.
    ['its own check: a write to .git/hooks', { decisionReason: 'Claude requested permissions to edit /work/app/.git/hooks/x which is a sensitive file.', decisionReasonType: 'safetyCheck', blockedPath: '/work/app/.git/hooks/x' }, own],
    ['its own check: a write to .claude in a long command', { decisionReason: "Claude requested permissions to write to /work/app/.claude/commands, but you haven't granted it yet.", decisionReasonType: 'subcommandResults' }, { ...own, rules: 'maybe' }],
    // The same shape with and without a rule: only the user's settings can tell.
    ['its own check in a long command', { decisionReason: CHECK, decisionReasonType: 'subcommandResults', decisionReasonCode: 'wide_removal' }, { ...own, rules: 'maybe' }],
    // Reads outside the working folder are blocked by a setting. Its own check hides that read, but leaves its reason out.
    ['a blocked read: cat ../secret.txt > made.txt', { blockedPath: '/work/secret.txt', decisionReasonType: 'safetyCheck', decisionReasonCode: 'outside_reads_blocked' }, always('setting')],
    ['a blocked read and its own check: cat ../secret.txt && rm -f $S/*.png', { decisionReasonType: 'safetyCheck', decisionReasonCode: 'wide_removal' }, { ...always('unknown'), reads: 'maybe' }],
    ['a blocked read and its own check without a code: cat ../secret.txt && rm -rf $(…)', { decisionReasonType: 'safetyCheck' }, { ...always('unknown'), reads: 'maybe' }],
    // While reads outside are blocked, a command that only might read there, or that it cannot be sure it read, asks without a word.
    ['a command that might read outside: python3 -c …', { decisionReasonType: 'safetyCheck' }, { ...always('unknown'), reads: 'maybe' }],
    ['an ask rule on some commands or files, or on one MCP tool', { decisionReasonType: 'rule', serverPolicyAskOnly: false }, always('rule')],
    ['an ask rule on a whole tool', { matchedAskRule: { source: 'userSettings', toolName: 'Write' } }, always('rule')],
    ['two ask rules in one compound command', { decisionReasonType: 'subcommandResults' }, { ...always('rule'), reads: 'maybe' }],
    ['an ask rule and its own check', { decisionReason: CHECK, decisionReasonType: 'safetyCheck', decisionReasonCode: 'wide_removal', matchedAskRule }, always('rule')],
    ['a hook that says ask, with a reason', { decisionReason: 'look first', decisionReasonType: 'hook' }, always('hook')],
    ['a hook that says ask, without one', { decisionReason: '', decisionReasonType: 'hook' }, always('hook')],
    // A rule on this tool is named, so another rule changes nothing; a hook is not named.
    ['an MCP tool that needs a person', { requiresUserInteraction: true }, { ...always(undefined), hooks: 'maybe' }],
    ['an MCP tool that needs a person, and an ask rule', { requiresUserInteraction: true, matchedAskRule: { source: 'userSettings', toolName: 'mcp__probe__t' } }, always('rule')],
    // What an ordinary command looks like when Claude Code does not bypass permissions after all.
    ['touch made.txt in its default mode', { blockedPath: '/work/app/made.txt' }, always('unknown')]
  ]
  it.each(recorded)('%s', (_name, facts, asker) => {
    expect(fullAccessAsker(facts, () => NONE)).toBe(asker.none)
    expect(fullAccessAsker(facts, () => RULES)).toBe(asker.rules)
    expect(fullAccessAsker(facts, () => HOOKS)).toBe(asker.hooks)
    expect(fullAccessAsker(facts, () => READS)).toBe(asker.reads)
    expect(fullAccessAsker(facts, () => FILES)).toBe(asker.files)
  })

  it('asks for every reason the user or their organization chose, whatever kind it comes with', () => {
    for (const decisionReasonCode of ['outside_reads_blocked', 'memory_paused', 'org_ask_ceiling'])
      for (const decisionReasonType of ['safetyCheck', 'other', undefined])
        expect(fullAccessAsker({ decisionReasonCode, decisionReasonType, decisionReason: CHECK, requiresUserInteraction: true }, () => NONE), `${decisionReasonCode} ${decisionReasonType}`).toBe('setting')
    expect(fullAccessAsker({ serverPolicyAskOnly: true, requiresUserInteraction: true }, () => NONE)).toBe('setting')
  })

  it('asks when the kind or the code is missing or unknown, whatever the settings hold', () => {
    const unknown: ClaudeAskFacts[] = [
      {}, { decisionReason: CHECK }, { decisionReasonType: 'somethingNew' }, { decisionReasonType: 7, decisionReason: CHECK }, { decisionReasonType: null },
      { decisionReasonType: 'other', decisionReason: CHECK }, { decisionReasonType: 'classifier', decisionReasonCode: 'save_held_by_check' },
      // Its own kind of check with a new code: the codes of a choice of the user's come with that kind too. Or without words.
      { decisionReasonType: 'safetyCheck', decisionReasonCode: 'something_new', decisionReason: CHECK },
      { decisionReasonType: 'safetyCheck', decisionReasonCode: null, decisionReason: CHECK },
      { decisionReasonType: 'subcommandResults', decisionReasonCode: 'something_new', decisionReason: UNREAD },
      { decisionReasonType: 'safetyCheck', decisionReason: '' }, { decisionReasonType: 'safetyCheck', decisionReason: 7 }, { decisionReasonType: 'safetyCheck', blockedPath: '/etc' },
      // An MCP tool that needs a person, for a reason that is not only that.
      { requiresUserInteraction: true, decisionReasonCode: 'denial_limit_host_reset' }, { requiresUserInteraction: true, decisionReasonType: 'other' }
    ]
    for (const facts of unknown) for (const held of [NONE, RULES, HOOKS, FILES]) expect(fullAccessAsker(facts, () => held), JSON.stringify(facts)).toBe('unknown')
  })

  it('reads the settings only when they can change the answer', () => {
    const read = () => { throw new Error('settings read') }
    for (const facts of [{ decisionReasonType: 'rule' }, { decisionReasonType: 'hook' }, { decisionReasonCode: 'outside_reads_blocked' }, {}]) expect(fullAccessAsker(facts, read)).toBeTruthy()
    expect(() => fullAccessAsker({ decisionReasonType: 'safetyCheck', decisionReasonCode: 'wide_removal', decisionReason: CHECK }, read)).toThrow('settings read')
  })

  it('says on the card why it asks in Full access', () => {
    for (const asker of ['rule', 'hook', 'setting', 'maybe', 'unknown'] as const) expect(describeFullAccessAsker(asker)).toMatch(/so it asks in Full access too\.$/)
  })
})

describe('the permission mode Claude Code says it runs in', () => {
  it('is read from its first message of a turn and from a change it reports, and from nothing else', () => {
    expect(claudeReportedMode({ type: 'system', subtype: 'init', permissionMode: 'default' } as never)).toBe('default')
    expect(claudeReportedMode({ type: 'system', subtype: 'status', status: null, permissionMode: 'bypassPermissions' } as never)).toBe('bypassPermissions')
    for (const other of [{ type: 'system', subtype: 'status', status: 'compacting' }, { type: 'system', permissionMode: 3 }, { type: 'system', permissionMode: '' }, { type: 'result', permissionMode: 'default' }])
      expect(claudeReportedMode(other as never), JSON.stringify(other)).toBeUndefined()
  })
})

describe('what the user\'s Claude settings hold that can ask', () => {
  const user = join('/users/me', '.claude', 'settings.json')
  const fail = (code: string) => Object.assign(new Error(code), { code })
  const check = (files: Record<string, string | Error>, options: { cwd?: string; env?: NodeJS.ProcessEnv; launchSettings?: string; launchDenied?: string } = {}) =>
    claudeAskSources(options.env ?? {}, {
      readText: (path) => {
        const text = files[path]
        if (text === undefined) throw fail('ENOENT')
        if (typeof text !== 'string') throw text
        return text
      },
      home: '/users/me',
      platform: 'linux',
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.launchSettings ? { launchSettings: options.launchSettings } : {}),
      ...(options.launchDenied ? { launchDenied: options.launchDenied } : {})
    })
  const ask = JSON.stringify({ permissions: { ask: ['Bash(git push:*)'] } })
  const hook = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'check' }] }] } })

  const reads = JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: true } })

  it('is nothing without a file, in an empty file, and in one that holds only other settings', () => {
    expect(check({})).toEqual(NONE)
    expect(check({ [user]: ' \n' })).toEqual(NONE)
    expect(check({ [user]: JSON.stringify({ permissions: { allow: ['Bash'], ask: [] }, hooks: { Stop: [{}], PreToolUse: [] } }) })).toEqual(NONE)
    expect(check({ [user]: JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: false } }) })).toEqual(NONE)
  })

  it('holds a rule that refuses files, and not one that refuses commands, a whole tool or another tool', () => {
    // As recorded from Claude Code 2.1.355: only these two reach a shell command, and only they are hidden by its own check.
    const deny = (...rules: unknown[]) => check({ [user]: JSON.stringify({ permissions: { deny: rules } }) })
    expect(deny('Bash(git push:*)', 'Read(./.env)')).toEqual(FILES)
    expect(deny('Edit(//etc/**)')).toEqual(FILES)
    expect(deny('Bash(git push:*)', 'Read', 'Edit', 'WebFetch(domain:example.com)', 'mcp__srv__Read')).toEqual(NONE)
    expect(deny()).toEqual(NONE)
    // A shape Mousse does not know counts as one.
    expect(deny({ tool: 'Read' })).toEqual(FILES)
    // The launch argument --disallowedTools holds the same rules in one text.
    for (const launchDenied of ['Read(./.env)', 'WebSearch,Read(./.env)', 'WebSearch Edit(./.env)']) expect(check({}, { launchDenied }), launchDenied).toEqual(FILES)
    expect(check({}, { launchDenied: 'WebSearch,Bash(git push:*)' })).toEqual(NONE)
  })

  it('is found in every file Claude Code reads for the turn\'s folder, and in no other', () => {
    expect(check({ [user]: ask })).toEqual(RULES)
    expect(check({ [user]: reads })).toEqual(READS)
    expect(check({ [user]: hook })).toEqual(HOOKS)
    expect(check({ '/etc/claude-code/managed-settings.json': ask, [user]: hook })).toEqual({ ...NONE, rules: true, hooks: true })
    const env = { CLAUDE_CONFIG_DIR: '/homes/work' }
    expect(check({ [user]: ask }, { env })).toEqual(NONE)
    expect(check({ [join('/homes/work', 'settings.json')]: ask }, { env })).toEqual(RULES)
    for (const name of ['settings.json', 'settings.local.json']) {
      const project = { [join('/work/app', '.claude', name)]: ask }
      expect(check(project, { cwd: '/work/app' })).toEqual(RULES)
      // Outside a repository a subfolder has neither.
      expect(check(project, { cwd: '/work/app/sub' })).toEqual(NONE)
      expect(check(project)).toEqual(NONE)
    }
  })

  it('is found in the copy Claude Code keeps of the settings an organization\'s server sent', () => {
    const deny = JSON.stringify({ permissions: { deny: ['Read(./.env)'] } })
    expect(check({ [join('/users/me', '.claude', 'remote-settings.json')]: deny })).toEqual(FILES)
    expect(check({ [join('/homes/work', 'remote-settings.json')]: hook }, { env: { CLAUDE_CONFIG_DIR: '/homes/work' } })).toEqual(HOOKS)
  })

  it('is found in the launch argument --settings, given as JSON or as a file', () => {
    expect(check({}, { launchSettings: ask })).toEqual(RULES)
    expect(check({ [resolve('/work/app', 'extra.json')]: hook }, { cwd: '/work/app', launchSettings: 'extra.json' })).toEqual(HOOKS)
  })

  it('is found in the local settings at the top of the main checkout, from its subfolders and its worktrees, and not in the shared ones there', () => {
    // As recorded from Claude Code 2.1.354.
    const at = (folder: string, name: string) => join(resolve(folder), '.claude', name)
    const repository: Record<string, string | Error> = {
      [join(resolve('/work/app'), '.git')]: fail('EISDIR'),
      [join(resolve('/work/tree'), '.git')]: `gitdir: ${resolve('/work/app/.git/worktrees/tree')}\n`,
      [join(resolve('/work/app/.git/worktrees/tree'), 'commondir')]: '../..\n'
    }
    for (const cwd of ['/work/app/sub/deep', '/work/tree', '/work/tree/sub'].map((folder) => resolve(folder))) {
      expect(check({ ...repository, [at('/work/app', 'settings.local.json')]: ask }, { cwd }), cwd).toEqual(RULES)
      expect(check({ ...repository, [at('/work/app', 'settings.json')]: ask }, { cwd }), cwd).toEqual(NONE)
      expect(check({ ...repository, [join(cwd, '.claude', 'settings.local.json')]: ask }, { cwd }), cwd).toEqual(RULES)
    }
    // A worktree's own local settings hold at its top, not in its subfolders.
    expect(check({ ...repository, [at('/work/tree', 'settings.local.json')]: ask }, { cwd: resolve('/work/tree/sub') })).toEqual(NONE)
    // A submodule is a repository of its own; a worktree of a repository without a checkout has no main one.
    const submodule = { [join(resolve('/work/app/lib'), '.git')]: 'gitdir: ../.git/modules/lib\n' }
    expect(check({ ...repository, ...submodule, [at('/work/app', 'settings.local.json')]: ask }, { cwd: resolve('/work/app/lib/src') })).toEqual(NONE)
    expect(check({ ...repository, ...submodule, [at('/work/app/lib', 'settings.local.json')]: ask }, { cwd: resolve('/work/app/lib/src') })).toEqual(RULES)
    const bare = { [join(resolve('/work/tree'), '.git')]: `gitdir: ${resolve('/work/store.git/worktrees/tree')}`, [join(resolve('/work/store.git/worktrees/tree'), 'commondir')]: '../..' }
    expect(check({ ...bare, [at('/work', 'settings.local.json')]: ask }, { cwd: resolve('/work/tree') })).toEqual(NONE)
  })

  it('may be anything when a file cannot be read or is not settings', () => {
    const all = { rules: true, hooks: true, blockedReads: true, deniedFiles: true }
    for (const broken of [fail('EACCES'), fail('EISDIR'), new Error('no code'), 'not json', '[]', '"text"']) expect(check({ [user]: broken }), String(broken)).toEqual(all)
    // Nothing is there: the folder of the file is itself a file.
    expect(check({ [user]: fail('ENOTDIR') })).toEqual(NONE)
    // A shape Mousse does not know counts as something.
    expect(check({ [user]: JSON.stringify({ permissions: { ask: { Bash: true } } }) })).toEqual(RULES)
    expect(check({ [user]: JSON.stringify({ hooks: 'elsewhere' }) })).toEqual(HOOKS)
  })
})
