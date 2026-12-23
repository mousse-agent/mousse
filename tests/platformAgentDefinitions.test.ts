import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentDefinitionError } from '../src/shared/agents/errors'
import { AGENT_PROMPT_MAX_BYTES, defaultAgentSettings } from '../src/shared/agents/defaults'
import { assertSafeBundlePath } from '../src/shared/agents/pathSafety'
import { resolveEffectiveGrants } from '../src/shared/agents/grants'
import {
  AgentDefinitionRegistry,
  AgentResolver,
  StaticAgentIntegrationLookup,
  StaticAgentModelLookup
} from '../src/mms/agentDefinitions'
import type { AgentDefinitionSettings } from '../src/shared/agents/types'
import { assertRuntimeSettingsSupported } from '../src/mms/agentDefinitions/runtimePolicy'

const tempRoots: string[] = []

function tempProfileRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `mousse-agent-def-${label}-`))
  tempRoots.push(root)
  return root
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

const grokModel = {
  ref: { instanceId: 'pi:xai', providerId: 'xai', modelId: 'grok-4' },
  available: true,
  label: 'Grok 4',
  efforts: ['low', 'high'],
  speeds: ['fast'],
  contexts: ['128k'],
  capabilities: ['reasoning', 'tools', 'json_schema'],
  unavailableReasons: []
}

function nativeSettings(slug: string, extra: Partial<AgentDefinitionSettings> = {}): AgentDefinitionSettings {
  return {
    ...defaultAgentSettings({ name: slug, slug, purpose: 'test agent' }),
    primaryModel: {
      ref: { instanceId: 'pi:xai', providerId: 'xai', modelId: 'grok-4', effort: 'high' },
      capabilityOverrides: {}
    },
    ...extra
  }
}

function createServices(profileId: string, profileRoot: string, integration?: StaticAgentIntegrationLookup) {
  const registry = new AgentDefinitionRegistry({ profileId, profileRoot })
  const resolver = new AgentResolver({
    registry,
    modelLookup: new StaticAgentModelLookup([grokModel]),
    integrationLookup:
      integration ??
      new StaticAgentIntegrationLookup({
        skills: [
          { id: 'review', available: true, revision: 'skill-rev-1', hash: 'skillhash1' },
          { id: 'search', available: true, revision: 'skill-rev-2', hash: 'skillhash2' }
        ],
        mcpTools: [
          {
            serverId: 'docs',
            toolName: 'lookup',
            available: true,
            revision: 'mcp-rev-1',
            hash: 'mcphash1'
          }
        ],
        builtinToolIds: ['read', 'grep', 'question_ask']
      })
  })
  return { registry, resolver }
}

describe('profile-root isolation', () => {
  it('keeps A/B registries isolated and ignores MOUSSE_HOME', () => {
    const originalHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = join(tmpdir(), 'should-not-be-used-mousse-home')
    try {
      const rootA = tempProfileRoot('a')
      const rootB = tempProfileRoot('b')
      const a = createServices('profile-a', rootA)
      const b = createServices('profile-b', rootB)
      const created = a.registry.createDraft({
        settings: { identity: { name: 'Reviewer', slug: 'reviewer', purpose: '', tags: [] } },
        systemPrompt: 'Review the diff.'
      })
      expect(a.registry.list()).toHaveLength(1)
      expect(b.registry.list()).toHaveLength(0)
      expect(() => b.registry.get(created.id)).toThrow(AgentDefinitionError)
      expect(created.profileId).toBe('profile-a')
    } finally {
      if (originalHome === undefined) delete process.env.MOUSSE_HOME
      else process.env.MOUSSE_HOME = originalHome
    }
  })

  it('rejects an agents junction that escapes the injected profile root', () => {
    const profileRoot = tempProfileRoot('junction-profile')
    const outside = tempProfileRoot('junction-outside')
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, join(profileRoot, 'agents'), 'junction')
    expect(() => new AgentDefinitionRegistry({ profileId: 'profile-a', profileRoot })).toThrow(/link outside/)
  })
})

describe('draft publish pin and edit', () => {
  it('pins the published revision while later draft edits change only the draft', () => {
    const { registry, resolver } = createServices('profile-a', tempProfileRoot('pin'))
    const created = registry.createDraft({
      settings: nativeSettings('pinned-bot'),
      systemPrompt: 'You are revision one.'
    })
    const published = registry.publish(created.id, created.draftHash)
    const edited = registry.saveDraft(created.id, {
      expectedDraftHash: registry.get(created.id).draftHash,
      systemPrompt: 'You are a later unpublished draft.'
    })
    expect(edited.systemPrompt).toBe('You are a later unpublished draft.')
    expect(edited.semanticHash).not.toBe(published.revision)
    expect(edited.published?.revision).toBe(published.revision)

    const pinned = registry.getRevision(created.id, published.revision)
    expect(pinned.systemPrompt).toBe('You are revision one.')

    const resolved = resolver.resolve({ definitionId: created.id })
    expect(resolved.revision).toBe(published.revision)
    expect(resolved.instructions.definitionInstructions).toBe('You are revision one.')
    expect(resolved.instructions.compiled).toContain('You are revision one.')
    expect(resolved.instructions.compiled).not.toContain('later unpublished')
  })

  it('rejects stale draft writes', () => {
    const { registry } = createServices('profile-a', tempProfileRoot('conflict'))
    const created = registry.createDraft({
      settings: nativeSettings('conflict-bot'),
      systemPrompt: 'v1'
    })
    registry.saveDraft(created.id, { expectedDraftHash: created.draftHash, systemPrompt: 'v2' })
    expect(() =>
      registry.saveDraft(created.id, { expectedDraftHash: created.draftHash, systemPrompt: 'v3' })
    ).toThrow(/Draft changed/)
    try {
      registry.saveDraft(created.id, { expectedDraftHash: created.draftHash, systemPrompt: 'v3' })
    } catch (error) {
      expect(error).toBeInstanceOf(AgentDefinitionError)
      expect((error as AgentDefinitionError).code).toBe('REVISION_CONFLICT')
    }
  })
})

describe('archive duplicate import export', () => {
  it('Undo of Archive puts the definition back, enabled as it was, and editable again', () => {
    const { registry } = createServices('profile-a', tempProfileRoot('unarchive'))
    const created = registry.createDraft({ settings: nativeSettings('unarchive-bot'), systemPrompt: 'Keep me.' })
    expect(created.flags.enabled).toBe(true)
    registry.archive(created.id)
    const back = registry.unarchive(created.id, true)
    expect(back.flags).toMatchObject({ archived: false, enabled: true })
    expect(registry.list().map((item) => item.id)).toEqual([created.id])
    expect(registry.saveDraft(created.id, { expectedDraftHash: back.draftHash, systemPrompt: 'Edited.' }).systemPrompt).toBe('Edited.')
  })

  it('exports and imports a bundle without executing hooks', () => {
    const { registry } = createServices('profile-a', tempProfileRoot('io'))
    const created = registry.createDraft({
      settings: nativeSettings('portable-bot'),
      systemPrompt: 'Portable prompt'
    })
    const bundle = registry.exportBundle(created.id)
    expect(bundle.format).toBe('mousse-agent')
    expect(bundle.files['system.md']).toBe('Portable prompt')
    const imported = registry.importBundle(bundle, { conflict: 'rename' })
    expect(imported.id).not.toBe(created.id)
    expect(imported.settings.identity.slug).toBe('portable-bot-imported')
    expect(imported.systemPrompt).toBe('Portable prompt')
  })

  it('retains an exported id only when explicitly requested and rejects collisions', () => {
    const source = createServices('profile-a', tempProfileRoot('retain-source')).registry
    const created = source.createDraft({ settings: nativeSettings('retain-id'), systemPrompt: 'Portable' })
    const bundle = source.exportBundle(created.id)
    const target = createServices('profile-b', tempProfileRoot('retain-target')).registry
    const imported = target.importBundle(bundle, { retainId: true })
    expect(imported.id).toBe(created.id)
    expect(() => target.importBundle(bundle, { retainId: true, conflict: 'rename' })).toThrow(/already exists/)
  })
})

describe('prompt bytes and path safety', () => {
  it('rejects traversal, absolute paths, and oversized prompts', () => {
    expect(() => assertSafeBundlePath('../secret.md')).toThrow(AgentDefinitionError)
    expect(() => assertSafeBundlePath('/etc/passwd')).toThrow(AgentDefinitionError)
    expect(() => assertSafeBundlePath('C:\\Windows\\system32')).toThrow(AgentDefinitionError)
    expect(() => assertSafeBundlePath('foo\\..\\bar')).toThrow(AgentDefinitionError)
    const { registry } = createServices('profile-a', tempProfileRoot('prompt'))
    expect(() =>
      registry.createDraft({
        settings: nativeSettings('huge-bot'),
        systemPrompt: 'x'.repeat(AGENT_PROMPT_MAX_BYTES + 1)
      })
    ).toThrow(/System prompt is/)
    expect(() =>
      registry.createDraft({
        settings: {
          ...nativeSettings('escape-bot'),
          context: {
            ...nativeSettings('escape-bot').context,
            selectedFiles: ['../outside.txt']
          }
        }
      })
    ).toThrow(AgentDefinitionError)
  })
})

describe('visual vs semantic hashes', () => {
  it('rejects modified bytes in an immutable published revision', () => {
    const root = tempProfileRoot('revision-integrity')
    const { registry } = createServices('profile-a', root)
    const created = registry.createDraft({
      settings: nativeSettings('revision-integrity'),
      systemPrompt: 'Original bytes'
    })
    const published = registry.publish(created.id, created.draftHash)
    writeFileSync(join(root, 'agents', created.id, 'revisions', published.revision, 'system.md'), 'Modified bytes')
    expect(() => registry.getRevision(created.id, published.revision)).toThrow(/integrity check/)
  })
})

describe('model capability and stored runtime kinds', () => {
  it('refuses saving browser allowed domains, which nothing enforces yet; empty means no restriction', () => {
    const { registry } = createServices('profile-a', tempProfileRoot('domains'))
    const browser = { mode: 'structured' as const, allowedDomains: ['example.com'], traceRetention: 'none' as const }
    const refused = /Allowed domains aren't enforced yet, so a list can't be saved/
    expect(() => registry.createDraft({ settings: { ...nativeSettings('domains-new'), browser }, systemPrompt: 'Hi' })).toThrow(refused)
    const draft = registry.createDraft({ settings: { ...nativeSettings('domains'), browser: { ...browser, allowedDomains: [] } }, systemPrompt: 'Hi' })
    expect(() => registry.saveDraft(draft.id, { expectedDraftHash: draft.draftHash, settings: { browser } })).toThrow(refused)
    // A list stored before this refused it is refused at run time too, never run as if it held.
    // …with the reason in the message every run surface shows (a workflow, a schedule, an agent chat).
    expect(() => assertRuntimeSettingsSupported({ settings: { ...draft.settings, browser } } as never, undefined)).toThrow(refused)
  })
})

describe('integrations and grants', () => {
  it('distinguishes inherited and explicit grants', () => {
    const lookup = new StaticAgentIntegrationLookup({
      skills: [
        { id: 'review', available: true, hash: 'h-review' },
        { id: 'search', available: true, hash: 'h-search' }
      ],
      mcpTools: [{ serverId: 'docs', toolName: 'lookup', available: true, hash: 'h-mcp' }],
      builtinToolIds: ['read', 'grep', 'question_ask']
    })
    const inherited = resolveEffectiveGrants(nativeSettings('g'), lookup)
    expect(inherited.skills.map((item) => item.id).sort()).toEqual(['review', 'search'])
    expect(inherited.skills.every((item) => item.source === 'inherited')).toBe(true)
    expect(inherited.mcpTools).toEqual([
      expect.objectContaining({ serverId: 'docs', toolName: 'lookup', source: 'inherited' })
    ])

    const explicit = resolveEffectiveGrants(
      {
        ...nativeSettings('g'),
        skills: {
          mode: 'inherit',
          selections: [
            { skillId: 'review', enabled: false },
            { skillId: 'search', enabled: true }
          ]
        },
        mcp: {
          mode: 'explicit',
          servers: [{ serverId: 'docs', enabled: true, tools: [{ toolName: 'lookup', enabled: true }] }]
        },
        tools: { mode: 'explicit', allowlist: ['read'] }
      },
      lookup
    )
    expect(explicit.skills.map((item) => item.id)).toEqual(['search'])
    expect(explicit.skills[0]?.source).toBe('explicit')
    expect(explicit.denied.some((item) => item.id === 'review')).toBe(true)
    expect(explicit.mcpTools[0]?.source).toBe('explicit')
    expect(explicit.builtinTools.map((item) => item.id)).toEqual(['read'])
    expect(explicit.denied.some((item) => item.kind === 'tool' && item.id === 'grep')).toBe(false)
  })

  it('does not silently substitute the current skill for an unavailable pinned revision', () => {
    const lookup = new StaticAgentIntegrationLookup({
      skills: [{ id: 'review', available: true, revision: 'skill-rev-2', hash: 'h-review-2' }]
    })
    const effective = resolveEffectiveGrants(
      {
        ...nativeSettings('pinned-skill'),
        skills: {
          mode: 'explicit',
          selections: [{ skillId: 'review', enabled: true, pinRevision: 'skill-rev-1' }]
        }
      },
      lookup
    )
    expect(effective.skills).toEqual([])
    expect(effective.denied).toContainEqual(expect.objectContaining({ kind: 'skill', id: 'review' }))
  })
})
