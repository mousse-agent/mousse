import { type Dirent, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { MOUSSE_MCP_SERVER_NAME, MOUSSE_RELAY_SERVER_NAME } from '../../../../shared/harness/mcpNames'
import type { CodexConnection } from './CodexAppServerClient'
import { CODEX_BOT_FEATURES_KEPT, CODEX_BOT_FEATURES_OFF } from './childPolicy'

/**
 * What the user's own Codex setup has switched on, as Codex itself resolves it. Nothing is ever
 * written to the user's config.
 */
export interface CodexUserSetup {
  /** Names of every enabled MCP server in the effective config; null when it cannot be read. */
  mcpServers: string[] | null
  /** Reserved names defined in any active layer, including disabled entries whose keys still merge. */
  reservedMcpServers?: string[]
  /** Files to rename a reserved server in, as named by active config layers. */
  reservedMcpFiles?: Record<string, string[]>
  /** The features of the effective config (`config.features`); null when it cannot be read. */
  features: Record<string, unknown> | null
  /**
   * The folders of the active layers Codex loads exec-policy rules from (`<folder>/rules/*.rules`, Codex 0.162.1
   * `load_exec_policy`): the system and user configs' folders and each trusted project's `.codex` folder.
   */
  ruleFolders?: string[]
  /** Those of `ruleFolders` that are the system and user configs' folders: the same whatever folder is read. */
  sharedRuleFolders?: string[]
  /** The effective `shell_environment_policy` table, when the config has one. */
  shellEnvironmentPolicy?: Record<string, unknown>
}

type ServerEntry = { enabled?: boolean | null } | null | undefined

function enabledServers(servers: Record<string, ServerEntry> | null | undefined): string[] {
  return Object.entries(servers ?? {}).filter(([, server]) => server?.enabled !== false).map(([name]) => name)
}

/**
 * Reads the user's effective Codex setup through the app-server, which resolves the layers itself:
 * the home config under the `codexHome` its `initialize` answer names, the system config, the
 * project's `.codex/config.toml` for `cwd` (only when the user trusts the project, as for Codex),
 * and the active profile. MCP servers are the union of the effective config and every layer that
 * applies. Every enabled server counts as external, a Mousse-managed one included: the only
 * Mousse server a child gets is the one Mousse adds to its own thread. Profiles declare no MCP
 * servers of their own in Codex's config schema, so nothing more is scanned.
 */
export async function readCodexUserSetup(conn: CodexConnection, cwd: string | null): Promise<CodexUserSetup> {
  try {
    const response = await conn.request('config/read', { ...(cwd ? { cwd } : {}), includeLayers: true }, { timeoutMs: 15_000 })
    const names = new Set(enabledServers(response.config.mcp_servers))
    const reserved = new Set<string>()
    const reservedFiles: Record<string, string[]> = {}
    const collectReserved = (servers: Record<string, ServerEntry> | null | undefined, file?: string): void => {
      for (const name of Object.keys(servers ?? {}))
        if (name === MOUSSE_MCP_SERVER_NAME || name === MOUSSE_RELAY_SERVER_NAME) {
          reserved.add(name)
          if (file) reservedFiles[name] = [...new Set([...(reservedFiles[name] ?? []), file])]
        }
    }
    collectReserved(response.config.mcp_servers)
    const ruleFolders: string[] = []
    const sharedRuleFolders: string[] = []
    for (const layer of response.layers ?? []) {
      if (layer.disabledReason) continue
      // Codex 0.162.1 `ConfigLayerEntry::config_folder`: a system or user layer's file's folder, a project's `.codex`.
      const kind = layer.name?.type
      const ruleFolder = kind === 'project' ? layer.name?.dotCodexFolder : (kind === 'system' || kind === 'user') && layer.name?.file ? dirname(layer.name.file) : undefined
      if (ruleFolder) ruleFolders.push(ruleFolder)
      if (ruleFolder && kind !== 'project') sharedRuleFolders.push(ruleFolder)
      for (const name of enabledServers(layer.config?.mcp_servers)) names.add(name)
      // Codex 0.162.1 ConfigLayerSource: project sources carry dotCodexFolder, user sources a file.
      const folder = layer.name?.type === 'project' ? layer.name.dotCodexFolder : undefined
      const file = folder
        ? `the project's ${relative(cwd ?? dirname(folder), join(folder, 'config.toml')).split(sep).join('/')}`
        : "Codex's config.toml"
      collectReserved(layer.config?.mcp_servers, file)
    }
    const features = response.config.features
    const shell = response.config.shell_environment_policy
    return {
      mcpServers: [...names], reservedMcpServers: [...reserved], reservedMcpFiles: reservedFiles,
      features: features && typeof features === 'object' ? features as Record<string, unknown> : {},
      ruleFolders,
      sharedRuleFolders,
      ...(shell && typeof shell === 'object' && !Array.isArray(shell) ? { shellEnvironmentPolicy: shell as Record<string, unknown> } : {})
    }
  } catch {
    return { mcpServers: null, features: null }
  }
}

/**
 * The thread config that keeps every skill of Codex's own from one thread: none is named to the model, and `$name` in a
 * message (the thread's or its subagents') adds no skill's text. Codex has no single switch for that, so each skill it
 * lists for `cwd` is switched off by its path; a skill added later is in the next turn's list. Null when Codex can't
 * list them.
 */
export async function codexSkillsOff(conn: CodexConnection, cwd: string): Promise<Record<string, unknown> | null> {
  try {
    const { data } = await conn.request('skills/list', { cwds: [cwd], forceReload: true }, { timeoutMs: 15_000 })
    const paths = [...new Set(data.flatMap((entry) => entry.skills.map((skill) => skill.path)))].sort()
    return {
      'skills.include_instructions': false,
      'skills.bundled.enabled': false,
      'skills.config': paths.map((path) => ({ path, enabled: false }))
    }
  } catch {
    return null
  }
}

/**
 * The thread config that switches off, for a bot, the optional features the owner has on (`features`, from their config):
 * those Codex itself has off by default. One that is on by default stays (Codex's own workings are among them), as does
 * one of `CODEX_BOT_FEATURES_KEPT`. Codex is asked only when the config has one Mousse doesn't know. Null when it can't say.
 */
export async function codexOptionalFeaturesOff(conn: CodexConnection, features: Record<string, unknown>): Promise<Record<string, false> | null> {
  const on = Object.keys(features).filter((name) => features[name] !== false && !CODEX_BOT_FEATURES_OFF.includes(name) && !CODEX_BOT_FEATURES_KEPT.includes(name))
  if (!on.length) return {}
  try {
    const { data } = await conn.request('experimentalFeature/list', { limit: 1000 }, { timeoutMs: 15_000 })
    const optional = new Set(data.filter((feature) => !feature.defaultEnabled).map((feature) => feature.name))
    return Object.fromEntries(on.filter((name) => optional.has(name)).map((name) => [`features.${name}`, false as const]))
  } catch {
    return null
  }
}

/**
 * The exec-policy rules files Codex would load from `folders` (each layer's `rules` folder, as Codex 0.162.1
 * `collect_policy_files` reads it: the regular files named `*.rules` directly in it) that hold anything but blank lines
 * and comments. A folder or file that can't be read counts too: Codex would refuse to load the thread, or load rules
 * Mousse can't see. A rule there decides before any approval: an `allow` rule (the default decision, and what Codex's
 * own "don't ask again" writes) runs a matching command without asking, and outside its sandbox. Codex's app-server
 * has no switch that leaves these out of one thread (`ignore_user_and_project_exec_policy_rules` is set only by
 * `codex exec --ignore-rules`), so a bot's commands don't run on Codex while there is one (`codexBotSandbox`).
 */
export function codexRulesFiles(folders: readonly string[]): string[] {
  const found = new Set<string>()
  for (const folder of new Set(folders)) {
    const dir = join(folder, 'rules')
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') found.add(dir)
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.rules')) continue
      const file = join(dir, entry.name)
      try {
        // A `#` ends a line's code (Starlark comments); one inside a string only hides that string's rest, never a rule.
        if (readFileSync(file, 'utf8').split(/\r?\n/).some((line) => line.replace(/#.*/, '').trim() !== '')) found.add(file)
      } catch {
        found.add(file)
      }
    }
  }
  return [...found].sort()
}