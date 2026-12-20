import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Tool } from '@earendil-works/pi-ai'
import type { LineEditStatsStore } from '../../stats/LineEditStatsStore'
import { countLineEdits } from '../../../shared/lineEditStats'
import { readFile } from 'fs/promises'
import { isPathInsideCwd, resolveToolPath, sanitizeToolArgs } from '../../orchestrator/toolPathSafety'
import { PI_PATH_ARGUMENTS, piResolvePath, piResolveReadPath } from '../../agents/piToolPaths'

/**
 * Pi coding-agent built-in tools (read, bash, edit, write, grep, find, ls).
 * Loaded from @earendil-works/pi-coding-agent at runtime so we avoid bundling
 * the full package (which is shimmed in electron-vite for unrelated imports).
 */

const PI_TOOL_NAMES = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'] as const
type PiToolName = typeof PI_TOOL_NAMES[number]

type AgentToolLike = Tool & {
  label?: string
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<{
    content: Array<{ type: string; text?: string }>
    details?: unknown
    isError?: boolean
  }>
}

type PiToolsModule = {
  createAllTools: (cwd: string) => Record<PiToolName, AgentToolLike>
}

let toolsModulePromise: Promise<PiToolsModule> | null = null

function resolvePiToolsEntryUrl(): string {
  // Package exports only "."; walk node_modules for the tools entry (works in
  // Electron, vitest, and when import.meta.resolve is unavailable).
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 12; i += 1) {
    const candidate = join(
      dir,
      'node_modules',
      '@earendil-works',
      'pi-coding-agent',
      'dist',
      'core',
      'tools',
      'index.js'
    )
    if (existsSync(candidate)) {
      return pathToFileURL(candidate).href
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(
    'Could not locate @earendil-works/pi-coding-agent tools. Is the package installed?'
  )
}

function loadPiToolsModule(): Promise<PiToolsModule> {
  if (!toolsModulePromise) {
    toolsModulePromise = (async () => {
      const toolsEntry = resolvePiToolsEntryUrl()
      const mod = (await import(toolsEntry)) as PiToolsModule
      if (typeof mod.createAllTools !== 'function') {
        throw new Error('pi-coding-agent tools module missing createAllTools')
      }
      return mod
    })()
  }
  return toolsModulePromise
}

function contentToText(content: Array<{ type: string; text?: string }>): string {
  return content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n')
}

export class ProjectFileTools {
  private toolsByCwd = new Map<string, Record<PiToolName, AgentToolLike>>()

  constructor(private lineEditStats?: LineEditStatsStore) {}

  /**
   * The call's arguments with its path as Pi's tool opens it (`harness/pi/paths`: a leading `@`
   * dropped, `~` expanded, `file://` and shell drive forms read, made absolute). A caller's gate
   * checks this path, and `execute` hands the tool exactly it, so the checked path is the opened one.
   */
  private piArgs(name: PiToolName, args: Record<string, unknown>, cwd: string): Record<string, unknown> {
    if (!PI_PATH_ARGUMENTS[name]) return args
    const raw = args.path
    if (typeof raw !== 'string' || !raw) return args
    return { ...args, path: name === 'read' ? piResolveReadPath(raw, cwd) : piResolvePath(raw, cwd) }
  }

  async execute(
    toolName: string,
    args: Record<string, unknown>,
    cwd: string,
    toolCallId = 'mousse',
    signal?: AbortSignal
  ): Promise<{ text: string; isError: boolean }> {
    const name = PI_TOOL_NAMES.find((name) => name === toolName)
    if (!name) return { text: `Unknown Pi coding tool: ${toolName}`, isError: true }
    try {
      const tools = await this.getToolsForCwd(cwd)
      // The path as Pi opens it, absolute: checked below (a write outside the project is refused,
      // `~/…` included) and handed to the tool as it is, never re-read by Pi as `@…` or `~…`.
      const piPathArgs = this.piArgs(name, args, cwd)
      const sanitized = sanitizeToolArgs(name, piPathArgs, cwd)
      if (sanitized.error) return { text: sanitized.error, isError: true }
      const toolArgs = sanitized.args
      if (piPathArgs !== args) {
        // Hand Pi a path it resolves again to exactly the checked one. Inside the cwd: `./` and the
        // relative path, so the cwd is never re-normalized (a Unicode space in the project folder)
        // and a leading `@` or `~` in the rest stays literal. Outside (reads): the absolute path,
        // only when Pi reads it back unchanged.
        const checked = String(piPathArgs.path)
        const handed = isPathInsideCwd(checked, cwd)
          ? `.${sep}${relative(resolve(cwd), checked) || '.'}`
          : checked
        if (piResolvePath(handed, cwd) !== resolve(checked)) return { text: `Path cannot be passed to the tool unchanged: ${String(args.path)}`, isError: true }
        toolArgs.path = handed
      }

      const tool = tools[name]
      if (!tool) {
        return { text: `Pi tool not available: ${name}`, isError: true }
      }

      let beforeContent: string | undefined
      if (name === 'write' || name === 'edit') {
        const path = typeof toolArgs.path === 'string' ? toolArgs.path : ''
        if (path) {
          try {
            beforeContent = await readFile(resolveToolPath(path, cwd), 'utf8')
          } catch {
            beforeContent = ''
          }
        }
      }

      // Forward turn cancellation into the SDK tool. In particular, the bash tool uses
      // this signal to terminate the entire spawned process tree instead of allowing a
      // command to keep modifying the repository after the user presses Stop.
      // sanitizeToolArgs also injects a default bash timeout so commands cannot hang forever.
      const result = await tool.execute(toolCallId, toolArgs, signal)
      const text = contentToText(result.content) || '(empty tool result)'

      if ((name === 'write' || name === 'edit') && beforeContent !== undefined) {
        const path = typeof toolArgs.path === 'string' ? toolArgs.path : ''
        if (path) {
          try {
            const absolutePath = resolveToolPath(path, cwd)
            const after = await readFile(absolutePath, 'utf8')
            this.lineEditStats?.record('orchestrator', countLineEdits(beforeContent, after))
            // Guard against silent mis-writes (e.g. path normalization bugs).
            if (!existsSync(absolutePath)) {
              return {
                text: `Write reported success but file is missing at ${absolutePath}`,
                isError: true
              }
            }
          } catch (err) {
            if (name === 'write') {
              return {
                text: `Write could not be verified: ${err instanceof Error ? err.message : String(err)}`,
                isError: true
              }
            }
          }
        }
      }

      return { text, isError: result.isError === true }
    } catch (err) {
      return { text: err instanceof Error ? err.message : String(err), isError: true }
    }
  }

  private async getToolsForCwd(cwd: string): Promise<Record<PiToolName, AgentToolLike>> {
    const existing = this.toolsByCwd.get(cwd)
    if (existing) return existing

    const mod = await loadPiToolsModule()
    const tools = mod.createAllTools(cwd)
    this.toolsByCwd.set(cwd, tools)
    return tools
  }
}
