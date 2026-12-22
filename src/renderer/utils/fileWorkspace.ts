/**
 * What a read of an open file means for the editor. `sent` went out to be saved and got no answer: the disk says that it
 * `arrived` or, still as it was known, that it never did (`unchanged`). Edits are never dropped for the disk.
 */
export function reconcileWithDisk(
  file: { content: string; savedContent: string; revision: string; sent?: string },
  disk: { content: string; revision: string; notUtf8?: true }
): 'unchanged' | 'arrived' | 'replace' | 'conflict' {
  if (file.sent !== undefined && file.sent === disk.content && !disk.notUtf8) return 'arrived'
  return disk.revision === file.revision ? 'unchanged' : file.sent === undefined && file.content === file.savedContent ? 'replace' : 'conflict'
}

export function normalizeWorkspacePath(filePath: string, workspaceRoot = ''): string {
  const slash = (value: string) => value.replace(/\\/g, '/')
  const normalizeSegments = (value: string): string => {
    const prefix = /^(?:[A-Za-z]:\/|\/\/[^/]+\/[^/]+(?:\/|$))/.exec(value)?.[0] ?? (value.startsWith('/') ? '/' : '')
    const rest = prefix ? value.slice(prefix.length) : value
    const segments: string[] = []
    for (const segment of rest.split('/')) {
      if (!segment || segment === '.') continue
      if (segment === '..' && segments.length && segments.at(-1) !== '..') segments.pop()
      else if (segment !== '..' || !prefix) segments.push(segment)
    }
    return `${prefix}${segments.join('/')}` || (prefix ? prefix : '.')
  }

  const path = normalizeSegments(slash(filePath.trim()))
  const root = workspaceRoot ? normalizeSegments(slash(workspaceRoot.trim())).replace(/\/$/, '') : ''
  if (!root) return path.replace(/^\.\//, '')
  const caseInsensitive = /^(?:[A-Za-z]:\/|\/\/)/.test(root)
  const comparablePath = caseInsensitive ? path.toLowerCase() : path
  const comparableRoot = caseInsensitive ? root.toLowerCase() : root
  if (comparablePath === comparableRoot) return '.'
  if (comparablePath.startsWith(`${comparableRoot}/`)) return path.slice(root.length + 1)
  return path.replace(/^\.\//, '')
}

interface SerializedAutosaveOptions {
  /** Writes the content, or fails when the file is no longer the one that was opened; answers the file's new revision. */
  save: (content: string) => Promise<string>
  onSaved: (content: string, revision: string) => void
  /** The content stays pending. */
  onError: (error: unknown) => void | Promise<void>
  delay?: number
}

/** A trailing debounce with one writer. */
export class SerializedAutosave {
  private timer: ReturnType<typeof setTimeout> | undefined
  private pending: string | undefined
  private running: Promise<void> | undefined
  private disposed = false

  constructor(private readonly options: SerializedAutosaveOptions) {}

  schedule(content: string): void {
    if (this.disposed) return
    this.pending = content
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.drain()
    }, this.options.delay ?? 650)
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    await this.drain()
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.pending = undefined
  }

  dispose(): void {
    this.disposed = true
    this.cancel()
  }

  isBusy(): boolean {
    return this.running !== undefined
  }

  private async drain(): Promise<void> {
    if (this.running) {
      await this.running
      return
    }
    if (this.pending === undefined || this.disposed) return
    this.running = this.runLoop()
    try {
      await this.running
    } finally {
      this.running = undefined
    }
  }

  private async runLoop(): Promise<void> {
    while (this.pending !== undefined && !this.disposed) {
      const content = this.pending
      this.pending = undefined
      try {
        const revision = await this.options.save(content)
        if (this.disposed) return
        this.options.onSaved(content, revision)
      } catch (error) {
        if (this.disposed) return
        this.pending ??= content
        await this.options.onError(error)
        return
      }
    }
  }
}
