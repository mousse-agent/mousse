const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  bat: 'bat', c: 'c', cc: 'cpp', cpp: 'cpp', cs: 'csharp', css: 'css',
  cxx: 'cpp', dart: 'dart', dockerfile: 'dockerfile', go: 'go', gql: 'graphql', graphql: 'graphql',
  h: 'cpp', hpp: 'cpp', htm: 'html', html: 'html', ini: 'ini', java: 'java', js: 'javascript',
  json: 'json', jsonc: 'json', jsx: 'javascript', kt: 'kotlin', kts: 'kotlin', less: 'less', lua: 'lua',
  md: 'markdown', markdown: 'markdown', mjs: 'javascript', cjs: 'javascript', php: 'php',
  ps1: 'powershell', py: 'python', rb: 'ruby', rs: 'rust', scss: 'scss', sh: 'shell',
  sql: 'sql', svelte: 'html', svg: 'xml', toml: 'ini', ts: 'typescript', tsx: 'typescript',
  vue: 'html', xml: 'xml', yaml: 'yaml', yml: 'yaml', zsh: 'shell'
}

const LANGUAGE_BY_FILENAME: Record<string, string> = {
  dockerfile: 'dockerfile', makefile: 'plaintext', '.gitignore': 'plaintext',
  '.env': 'ini', '.editorconfig': 'ini'
}

export function languageForPath(filePath: string, availableLanguageIds?: Iterable<string>): string {
  const filename = filePath.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? ''
  const extension = filename.includes('.') ? filename.split('.').pop() ?? '' : ''
  const candidate = LANGUAGE_BY_FILENAME[filename] ?? LANGUAGE_BY_EXTENSION[extension] ?? 'plaintext'
  if (!availableLanguageIds) return candidate
  const available = availableLanguageIds instanceof Set
    ? availableLanguageIds
    : new Set(availableLanguageIds)
  return available.has(candidate) ? candidate : 'plaintext'
}

/** IPC returns UTF-8 text; embedded NULs reliably identify files that must not be edited as text. */
export function isBinaryContent(content: string): boolean {
  return content.includes('\0')
}

export type DocumentViewKind = 'pdf' | 'docx' | 'xlsx' | 'pptx'
export type FileViewKind = 'text' | 'markdown' | 'html' | DocumentViewKind | 'image' | 'video'

export function viewKindForPath(filePath: string): FileViewKind {
  const filename = filePath.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? ''
  const extension = filename.includes('.') ? filename.split('.').pop() ?? '' : ''
  if (extension === 'md' || extension === 'markdown') return 'markdown'
  if (extension === 'html' || extension === 'htm') return 'html'
  if (extension === 'pdf') return 'pdf'
  if (extension === 'docx') return 'docx'
  if (extension === 'xlsx') return 'xlsx'
  if (extension === 'pptx') return 'pptx'
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif'].includes(extension)) return 'image'
  if (['mp4', 'webm', 'ogv', 'mov', 'm4v'].includes(extension)) return 'video'
  return 'text'
}

export function isDocumentView(kind: FileViewKind): kind is DocumentViewKind {
  return kind === 'pdf' || kind === 'docx' || kind === 'xlsx' || kind === 'pptx'
}

export function isAssetView(kind: FileViewKind): boolean {
  return isDocumentView(kind) || kind === 'image' || kind === 'video'
}
