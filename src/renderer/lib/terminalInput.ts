import type { Terminal } from '@xterm/xterm'

/**
 * The keys a terminal keeps for copy and paste, as terminals on each system do; every other key goes to the program as it is.
 * - **Linux and Windows:** Ctrl+Shift+C copies and Ctrl+Shift+V pastes.
 * - **Windows:** also Ctrl+C while text is selected, and Ctrl+V.
 * - **Mac:** Cmd+C and Cmd+V, which the app's menu handles. Option+Left and Option+Right are sent as the keys that move by
 *   a word, which is what its shell knows.
 *
 * So on Linux and Mac Ctrl+V reaches the program: Claude Code reads a copied picture from the clipboard itself then.
 * Returns whether the terminal handles the key; the page pastes on a key it does not, which reaches the terminal as text.
 */
export function handleTerminalKey(event: KeyboardEvent, terminal: Pick<Terminal, 'hasSelection' | 'getSelection' | 'clearSelection' | 'input'>, platform: string): boolean {
  if (platform === 'darwin' && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && /^Arrow(?:Left|Right)$/u.test(event.key)) {
    if (event.type === 'keydown') {
      event.preventDefault()
      terminal.input(event.key === 'ArrowLeft' ? '\x1bb' : '\x1bf')
    }
    return false
  }
  if (platform === 'darwin' || !event.ctrlKey || event.altKey || event.metaKey) return true
  const windows = platform === 'win32'
  // The letter typed, or on a keyboard without Latin letters the one at that place.
  const letter = /^[a-z]$/iu.test(event.key) ? event.key.toLowerCase() : event.code.replace('Key', '').toLowerCase()
  if (letter === 'v') return !(event.shiftKey || windows)
  if (letter !== 'c' || !(event.shiftKey || (windows && terminal.hasSelection()))) return true
  if (event.type === 'keydown') {
    event.preventDefault()
    if (terminal.hasSelection()) void navigator.clipboard.writeText(terminal.getSelection()).catch(() => {})
    // The next Ctrl+C stops the program again.
    if (!event.shiftKey) terminal.clearSelection()
  }
  return false
}

/**
 * Puts on the clipboard the text a program asks to (OSC 52, `c;<base64>`), as terminals do for copying in vim, tmux or
 * over SSH. A request to read the clipboard (`c;?`) is not base64, so it copies nothing and gets no answer.
 */
export function writeClipboard(request: string): void {
  let text: string
  try {
    text = new TextDecoder().decode(Uint8Array.from(atob(request.slice(request.indexOf(';') + 1)), (char) => char.charCodeAt(0)))
  } catch {
    return
  }
  if (text) void navigator.clipboard.writeText(text).catch(() => {})
}

/** A path as one word of the person's shell; undefined for one that holds a control character, which could run something. */
export function shellPath(path: string, platform: string): string | undefined {
  if (!path || /[\u0000-\u001f\u007f]/u.test(path)) return undefined
  if (/^[\w@%+=:,./-]+$/u.test(path)) return path
  return platform === 'win32' ? `'${path.replace(/'/gu, "''")}'` : `'${path.replace(/'/gu, `'\\''`)}'`
}

/** Types the paths of files dropped on the terminal, as other terminals do. */
export function terminalFiles(wrapper: HTMLElement, terminal: Pick<Terminal, 'paste' | 'focus'>, platform: string, takesFiles: () => boolean): void {
  wrapper.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('Files') || !takesFiles()) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  })
  wrapper.addEventListener('drop', (event) => {
    if (!event.dataTransfer?.files.length || !takesFiles()) return
    event.preventDefault()
    const paths = [...event.dataTransfer.files].flatMap((file) => shellPath(window.mousse.fileDrag.pathOf(file), platform) ?? [])
    if (paths.length) terminal.paste(`${paths.join(' ')} `)
    terminal.focus()
  })
}
