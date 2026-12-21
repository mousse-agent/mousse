import { createHash } from 'node:crypto'
import { BOT_BROWSER_TOOLS } from '../../../../shared/bots/personal/manifest'
import type { MousseIntegrationsSettings, SkillDescriptor, SkillsRegistrySnapshot } from '../../../../shared/integrations'
import type { IntegrationActor } from '../../../../shared/integrations/actor'
import type { EffectiveAgentGrants } from '../../../../shared/agents/types'
import { getSkillIdFromMode, normalizeChatMode } from '../../../../shared/chatMode'
import type { ChatMode } from '../../../../shared/types'
import { canonicalizeBuiltinToolName } from '../../../agentDefinitions/runtimePolicy'
import { resolveEffectiveSkills } from '../../../integrations/catalog/EffectiveIntegrationResolver'
import { withoutWebhookData } from '../../../scheduled/promptPlaceholders'
import type { SkillsRegistry } from '../../../integrations/skills/SkillsRegistry'
import type { ModeRegistry } from '../../../modes/ModeRegistry'
import { mousseOrchestrationInstructions } from '../instructions'
import { threadCatalogueInstructions } from './threadCatalogue'
import { normalizeSkillName } from './skills'
import { truncateForModel, type ModeFacts } from './types'

/**
 * Turn assembly shared by every runtime (PR 2 §2 "Assembly" and "Instructions"): skills, what a
 * mode allows, the Settings gate, the in-process tool selection, and the two instruction texts a
 * runtime with its own loop is given.
 */

/**
 * Whether a turn may use a Mousse tool by the profile's settings: a bot its owner allowed the browser uses the browser
 * tools whatever the profile's tool list says (the owner allowing the bot the browser is its setting); everything else
 * follows Settings → Skills & MCP.
 */
export function turnToolEnabled(tools: MousseIntegrationsSettings['tools'] | undefined, toolName: string, bot?: { appTools: ReadonlySet<string> }): boolean {
  return (BOT_BROWSER_TOOLS.includes(toolName) && bot?.appTools.has(toolName) === true) || settingsToolEnabled(tools, toolName)
}

/** Settings → Skills & MCP: whether a Mousse tool is turned on (missing settings: all on). */
export function settingsToolEnabled(tools: MousseIntegrationsSettings['tools'] | undefined, toolName: string): boolean {
  if (!tools || tools.enabled === false) {
    // Missing settings (pre-migration configs) default to all enabled.
    if (!tools) return true
    return false
  }
  const enabled = tools.enabledTools
  if (!Array.isArray(enabled)) return true
  // Empty explicit list means nothing selected; default list means all.
  if (enabled.length === 0) return false
  // Either list may name a tool by an old name (`BUILTIN_TOOL_ALIASES`).
  const canonical = canonicalizeBuiltinToolName(toolName)
  return enabled.some((id) => id === toolName || canonicalizeBuiltinToolName(id) === canonical)
}

/** What `mode` allows, from its descriptor when the registry has one. */
export function modeFactsFor(modeRegistry: ModeRegistry, mode: ChatMode, projectPath: string | undefined): ModeFacts {
  const descriptor = typeof mode === 'string' ? modeRegistry.getModeSync(mode, { projectPath }) : undefined
  return {
    readOnly: descriptor ? (descriptor.permission?.['edit'] === 'deny' || descriptor.permission?.['bash'] === 'deny') : false,
    agent: descriptor ? descriptor.id === 'agent' : mode === 'agent',
    build: descriptor ? descriptor.id === 'build' : mode === 'build'
  }
}

export interface SkillsContext {
  snapshot?: SkillsRegistrySnapshot
  enabledSkills: SkillDescriptor[]
  loadedSkills: Array<{ name: string; content: string; revision?: string }>
}

/**
 * The skills a turn may use and the ones loaded into it: the mode's own skill, the ones the user
 * invoked explicitly (`/name`), or, for a trusted definition, exactly its grants.
 */
export async function prepareSkills(input: {
  registry: SkillsRegistry | undefined
  /** Read only when there is a registry. */
  settings: () => MousseIntegrationsSettings['skills']
  projectPath: string | undefined
  mode: ChatMode
  userContent: string
  actor: IntegrationActor
  grants?: EffectiveAgentGrants
  /**
   * The last scan of the Skills folders may answer, while they are scanned again in the background (`SkillsDiscoveryOptions.stale`):
   * a bot's turn starts without walking them. A message that names a skill that scan doesn't have waits for a new scan of the folders.
   */
  stale?: boolean
}): Promise<SkillsContext> {
  const { registry, projectPath, mode } = input
  if (!registry) return { enabledSkills: [], loadedSkills: [] }
  let snapshot = await registry.discover({ projectPath, ...(input.stale && !input.grants ? { stale: true } : {}) })
  let enabledSkills = filterEnabledSkills(snapshot, mode, input.settings(), input.actor)
  if (input.stale && !input.grants && explicitSkillNames(input.userContent).some((name) => !enabledSkills.some((skill) => normalizeSkillName(skill.name) === name))) {
    // A scan, not the cache: the skill may have been added since a scan that is still within its time.
    snapshot = await registry.discover({ projectPath, refresh: true })
    enabledSkills = filterEnabledSkills(snapshot, mode, input.settings(), input.actor)
  }
  const grants = input.grants
  if (grants) {
    const resolved = await Promise.all(enabledSkills.map(async (skill) => {
      const grant = grants.skills.find((entry) => entry.id === skill.id || entry.id === skill.installationId)
      if (!grant) return undefined
      try {
        const result = await registry.readSkillForModel(skill, grant)
        const current = resolveEffectiveSkills({
          snapshot: { ...snapshot, skills: [result.skill] },
          settings: input.settings(),
          actor: input.actor,
          grantSource: grant.source
        })
        if (!current.length) return undefined
        return { skill: result.skill, loaded: { name: result.skill.name, content: truncateForModel(result.content) } }
      } catch (error) {
        console.warn('a granted skill could not be read for the turn', { skill: grant.id, error: error instanceof Error ? error.message : String(error) })
        return undefined
      }
    }))
    const available = resolved.filter((entry) => entry !== undefined)
    return { snapshot, enabledSkills: available.map((entry) => entry.skill), loadedSkills: available.map((entry) => entry.loaded) }
  }
  const modeSkills = await loadSkillForMode(registry, mode, projectPath, snapshot)
  const explicitSkills = await loadExplicitSkills(registry, input.userContent, enabledSkills, projectPath, snapshot)
  const loadedSkills = [
    ...modeSkills,
    ...explicitSkills.filter((skill) => !modeSkills.some((loaded) => loaded.name === skill.name))
  ]
  return { snapshot, enabledSkills, loadedSkills }
}

function filterEnabledSkills(
  snapshot: SkillsRegistrySnapshot,
  mode: ChatMode | undefined,
  settings: MousseIntegrationsSettings['skills'],
  actor: IntegrationActor
): SkillDescriptor[] {
  const skillId = getSkillIdFromMode(normalizeChatMode(mode))
  if (skillId) return snapshot.skills.filter((skill) => skill.id === skillId || skill.installationId === skillId)
  return resolveEffectiveSkills({ snapshot, settings, actor })
}

/**
 * A skill's file as it is now, or undefined when it cannot be read (removed since the scan): that skill is left out of
 * the turn, and the others still load.
 */
async function readOrSkip(registry: SkillsRegistry, skillId: string, projectPath: string | undefined, snapshot: SkillsRegistrySnapshot | undefined) {
  try {
    return await registry.readSkill(skillId, { projectPath }, snapshot)
  } catch (error) {
    console.warn('a skill could not be read for the turn; it is left out', { skill: skillId, error: error instanceof Error ? error.message : String(error) })
    return undefined
  }
}

async function loadSkillForMode(
  registry: SkillsRegistry,
  mode: ChatMode,
  projectPath?: string,
  snapshot?: SkillsRegistrySnapshot
): Promise<Array<{ name: string; content: string }>> {
  const skillId = getSkillIdFromMode(mode)
  if (!skillId) return []
  const result = await readOrSkip(registry, skillId, projectPath, snapshot)
  return result ? [{ name: result.skill.name, content: truncateForModel(result.content) }] : []
}

/**
 * The skill names a message asks for with `/name` (at its start or after any whitespace), lower-cased. Text a
 * webhook supplied to a scheduled run (inside `<webhook-data-ID>` tags) never counts: only the person's own
 * words can load a skill.
 */
export function explicitSkillNames(userContent: string): string[] {
  return Array.from(withoutWebhookData(userContent).matchAll(/(?:^|\s)\/([A-Za-z0-9_-]+)/g)).map((match) => match[1].toLowerCase())
}

async function loadExplicitSkills(
  registry: SkillsRegistry,
  userContent: string,
  availableSkills: SkillDescriptor[],
  projectPath?: string,
  snapshot?: SkillsRegistrySnapshot
): Promise<Array<{ name: string; content: string }>> {
  const requestedNames = explicitSkillNames(userContent)
  if (requestedNames.length === 0) return []
  const loaded: Array<{ name: string; content: string }> = []
  for (const name of requestedNames) {
    const skill = availableSkills.find((candidate) => normalizeSkillName(candidate.name) === name)
    if (!skill) continue
    const result = await readOrSkip(registry, skill.id, projectPath, snapshot)
    if (!result) continue
    loaded.push({ name: result.skill.name, content: truncateForModel(result.content) })
  }
  return loaded
}

/** The session sentence of a turn that attaches the MCP relay. */
export const RELAY_SESSION_INSTRUCTION = 'The user\'s MCP servers set up in Mousse are also available through the Mousse relay MCP server listed in this session (named "mousse-relay" or a suffixed name such as "mousse-relay_<id>") as <server>__<tool>.'

/**
 * The session sentence every thread agent gets, with or without Mousse's tools. A finished turn shows only its last
 * reply; the earlier ones fold behind its "Worked for" line, so an answer given before more work or a trailing tool
 * call is easily missed.
 */
export const LAST_REPLY_SESSION_INSTRUCTION = 'Your last reply of a turn is the only one the person sees; earlier replies fold away. Do not write your answer before a trailing tool call (such as thread_send, wake, or task_update) and then close with only a status note. Either run those tool calls first and write the full answer last, or repeat the full answer in your final reply.'

/**
 * Stable session text for a thread agent's runtime with its own loop, delivered where the runtime applies session
 * text: the last-reply sentence, Mousse's tool guidance when its MCP server is attached, and the applet guidance
 * when applets are on (omitted for subagents). Never includes volatile relay availability so transient relay
 * failures cannot mutate the cached prefix.
 */
export function sessionInstructions(input: { mcp: boolean; appletGuidance?: string; threadCatalogue?: boolean; subagent?: boolean }): string {
  const role = input.subagent ? { subagent: true } : undefined
  // A catalogue turn (`threadCatalogue.ts`): the catalogue's base text, whose groups carry the rest, the applet guide
  // included. The relay is never attached on Pi, which proxies the person's MCP servers itself.
  if (input.mcp && input.threadCatalogue) return [LAST_REPLY_SESSION_INSTRUCTION, threadCatalogueInstructions(role)].join('\n\n')
  return [
    LAST_REPLY_SESSION_INSTRUCTION,
    ...(input.mcp ? [mousseOrchestrationInstructions(role)] : []),
    ...(!input.subagent && input.appletGuidance?.trim() ? [input.appletGuidance.trim()] : [])
  ].join('\n\n')
}

export function instructionsHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32)
}

/**
 * What a runtime with its own loop is told at the start of each prompt (PR 2 §2 "Instructions"):
 * skills loaded for the turn (an explicit `/skill` included), the mode's own instructions, the
 * conversation's applet catalogue, what already runs for the turn's folder, and which Mousse tools are usable now.
 * Empty when there is none.
 */
export function turnPreamble(input: {
  loadedSkills: Array<{ name: string; content: string }>
  modePrompt?: string
  appletCatalogue?: string
  usableTools?: string[]
  /**
   * A catalogue turn: the groups with a tool usable now, named after the core tools of `usableTools`
   * (`threadCatalogueUsable`). Absent: every usable tool is in `usableTools`.
   */
  usableGroups?: string[]
  /** What already runs for the turn's folder (`runningNote`); empty or absent: nothing runs, and no section. */
  running?: string
  /** Whether the `mousse-relay` server is attached for this turn (kept out of sessionInstructions so prefix stays stable). */
  relay?: boolean
}): string {
  const sections: string[] = []
  if (input.loadedSkills.length)
    sections.push(`## Loaded Skill Instructions\n${input.loadedSkills.map((skill) => `### ${skill.name}\n${skill.content}`).join('\n\n')}`)
  if (input.modePrompt?.trim()) sections.push(`## Mode\n${input.modePrompt.trim()}`)
  if (input.appletCatalogue?.trim()) sections.push(`## Applets${input.appletCatalogue}`)
  if (input.running?.trim()) sections.push(`## Running now\n${input.running.trim()}`)
  if (input.relay) sections.push(`## MCP Relay\n${RELAY_SESSION_INSTRUCTION}`)
  if (input.usableTools && input.usableGroups) {
    const groups = input.usableGroups.length ? ` Groups with tools usable now: ${input.usableGroups.join(', ')}.` : ''
    sections.push(`## Mousse tools this turn\n${input.usableTools.length ? `Usable now: ${input.usableTools.join(', ')}.` : 'None of the tools you see are usable this turn.'}${groups}`)
  } else if (input.usableTools) sections.push(`## Mousse tools this turn\n${input.usableTools.length ? `Usable now: ${input.usableTools.join(', ')}.` : 'None of Mousse\'s tools are usable this turn.'}`)
  return sections.join('\n\n')
}
