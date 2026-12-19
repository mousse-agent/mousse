import { existsSync, readdirSync, readFileSync } from 'fs'
import { basename, dirname, join } from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'node:url'
import { logDebug } from '../log/diag'
import { splitSkillMarkdown } from '../integrations/skills/yamlFrontmatter'
import type { ModeDescriptor } from '../../shared/modes'

const moduleDirectory = dirname(typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url))

export interface ModeDiscoveryOptions {
  projectPath?: string
}

export interface ModeRegistryOptions {
  profileRoot?: string
  /** When false, skip ~/.cursor ~/.claude ~/.agents and similar foreign CLI roots. */
  includeExternalCliConfigs?: boolean
}

function stringValue(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

export function getModeRootPaths(projectPath?: string, options: ModeRegistryOptions = {}): string[] {
  const roots: string[] = []
  const includeExternal = options.includeExternalCliConfigs !== false
  if (options.profileRoot) {
    roots.push(join(options.profileRoot, 'modes'))
  }
  if (includeExternal) {
    const home = homedir()
    roots.push(join(home, '.mousse', 'modes'))
    roots.push(join(home, '.config', 'opencode', 'agents'))
    roots.push(join(home, '.agents', 'agents'))
  }
  if (projectPath) {
    roots.push(join(projectPath, '.mousse', 'modes'))
    if (includeExternal) {
      roots.push(join(projectPath, 'agents'))
      roots.push(join(projectPath, '.opencode', 'agents'))
      roots.push(join(projectPath, '.agents', 'agents'))
    }
  }
  if (includeExternal) {
    const repoAgents = findRepoAgentsRoot(projectPath)
    if (repoAgents && !roots.includes(repoAgents)) roots.push(repoAgents)
  }
  return roots
}

function findRepoAgentsRoot(projectPath?: string): string | undefined {
  let dir = projectPath ? dirname(projectPath) : moduleDirectory
  for (let i = 0; i < 12; i += 1) {
    const candidate = join(dir, 'agents')
    if (existsSync(candidate)) {
      try {
        const stat = readdirSync(candidate)
        if (stat.some((f) => f.endsWith('.md'))) return candidate
      } catch (error) {
        logDebug('ModeRegistry', 'unreadable agents directory candidate', error, { candidate })
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

function resolveBuiltinAgentsDir(): string | undefined {
  let dir = dirname(moduleDirectory)
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, '..', '..', 'agents')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

const builtinDir = resolveBuiltinAgentsDir()

function readModeFile(filePath: string, source: string, scope: string): ModeDescriptor | undefined {
  try {
    const content = readFileSync(filePath, 'utf-8')
    const parsed = splitSkillMarkdown(content)
    const id = basename(filePath, '.md').toLowerCase()
    const name = stringValue(parsed.attributes.name) ?? id
    const description = stringValue(parsed.attributes.description) ?? ''
    const mode = (stringValue(parsed.attributes.mode as unknown as string) as ModeDescriptor['mode']) ?? 'primary'
    const color = stringValue(parsed.attributes.color as unknown as string)
    const hidden = parsed.attributes.hidden === true
    // Invalid YAML may contain a permission rule the parser could not read.
    const permission = parsed.rawFrontmatter !== undefined && parsed.error
      ? { '*': 'deny', edit: 'deny', bash: 'deny', task: 'deny' }
      : parsed.attributes.permission as ModeDescriptor['permission'] | undefined
    const tools = parsed.attributes.tools as ModeDescriptor['tools'] | undefined
    const model = stringValue(parsed.attributes.model as unknown as string)
    return {
      id,
      name,
      description,
      mode: mode as ModeDescriptor['mode'],
      prompt: parsed.rawFrontmatter === undefined ? parsed.body : parsed.body.trimStart(),
      permission: permission as Record<string, string | Record<string, string>> | undefined,
      tools: tools as Record<string, boolean> | undefined,
      model,
      color,
      hidden,
      scope,
      source,
      path: filePath,
    }
  } catch {
    return undefined
  }
}

export class ModeRegistry {
  private cache = new Map<string, { modes: ModeDescriptor[]; at: number }>()
  private static TTL_MS = 30_000
  private readonly options: ModeRegistryOptions

  constructor(options: ModeRegistryOptions = {}) {
    this.options = options
  }

  discoverSync(options: ModeDiscoveryOptions = {}): ModeDescriptor[] {
    const key = options.projectPath ?? ''
    const cached = this.cache.get(key)
    if (cached && Date.now() - cached.at < ModeRegistry.TTL_MS) return cached.modes
    const modes = this.discoverUncachedSync(options)
    this.cache.set(key, { modes, at: Date.now() })
    return modes
  }

  private discoverUncachedSync(options: ModeDiscoveryOptions): ModeDescriptor[] {
    const roots = getModeRootPaths(options.projectPath, this.options)
    const seen = new Map<string, ModeDescriptor>()
    for (const root of roots) {
      if (!existsSync(root)) continue
      let entries: string[] = []
      try { entries = readdirSync(root) } catch { continue }
      for (const entry of entries) {
        if (!entry.endsWith('.md')) continue
        const full = join(root, entry)
        const source = root.includes('.config') ? 'opencode-global' : root.includes('.mousse') ? 'mousse' : 'project'
        const scope = root.includes(homedir()) ? 'global' : 'project'
        const desc = readModeFile(full, source, scope)
        if (!desc) continue
        const norm = desc.id.toLowerCase()
        if (!seen.has(norm)) seen.set(norm, desc)
      }
    }
    if (seen.size === 0 && builtinDir && existsSync(builtinDir)) {
      try {
        const entries = readdirSync(builtinDir)
        for (const entry of entries) {
          if (!entry.endsWith('.md')) continue
          const full = join(builtinDir, entry)
          const desc = readModeFile(full, 'builtin', 'global')
          if (!desc) continue
          if (!seen.has(desc.id)) seen.set(desc.id, desc)
        }
      } catch (error) {
        logDebug('ModeRegistry', 'unreadable builtin mode directory', error, { builtinDir })
      }
    }
    const builtins = this.getBuiltinFallbacks()
    for (const fb of builtins) {
      if (!seen.has(fb.id)) seen.set(fb.id, fb)
    }
    return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  getModeSync(id: string, options: ModeDiscoveryOptions = {}): ModeDescriptor | undefined {
    const modes = this.discoverSync(options)
    return modes.find((m) => m.id.toLowerCase() === id.toLowerCase())
  }

  listModeIdsSync(options: ModeDiscoveryOptions = {}): string[] {
    return this.discoverSync(options).map((m) => m.id)
  }

  private getBuiltinFallbacks(): ModeDescriptor[] {
    return [
      {
        id: 'agent',
        name: 'Agent',
        description: 'Delegating orchestrator',
        mode: 'primary',
        prompt: '',
        permission: { read: 'allow', edit: 'allow', bash: 'allow', task: 'allow', question: 'allow' },
        scope: 'global',
        source: 'builtin',
        path: 'builtin:agent',
      },
      {
        id: 'build',
        name: 'Build',
        description: 'Direct implementation',
        mode: 'primary',
        prompt: '',
        permission: { read: 'allow', edit: 'allow', bash: 'allow' },
        scope: 'global',
        source: 'builtin',
        path: 'builtin:build',
      },
    ]
  }

  invalidate(): void {
    this.cache.clear()
  }
}

export const modeRegistry = new ModeRegistry()
