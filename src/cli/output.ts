import type { OutputMode } from './parseArgs'

export function writeOutput(
  mode: OutputMode,
  data: unknown,
  textFormatter?: (data: unknown) => string
): void {
  if (mode === 'json') {
    const lines = Array.isArray(data) ? data : [data]
    for (const line of lines) {
      process.stdout.write(`${JSON.stringify(line)}\n`)
    }
    return
  }

  const text = textFormatter ? textFormatter(data) : formatDefaultText(data)
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
}

export function writeError(message: string, mode: OutputMode): void {
  if (mode === 'json') {
    process.stderr.write(`${JSON.stringify({ error: message })}\n`)
  } else {
    process.stderr.write(`Error: ${message}\n`)
  }
}

/**
 * A failed command's line as `--json` prints it: its code and words, and the error's own `details` when it carried a
 * plain object of them (a busy refusal names the limit that refused, its value and which computer refused).
 */
export function failureJson(failure: { code: string; error: string }, error: unknown): string {
  const details = error && typeof error === 'object' ? (error as { details?: unknown }).details : undefined
  const plain = details !== null && typeof details === 'object' && !Array.isArray(details) && Object.keys(details).length > 0
  try {
    if (plain) return JSON.stringify({ code: failure.code, error: failure.error, details })
  } catch {
    // Details that cannot be written as JSON are left out; the failure itself is still printed.
  }
  return JSON.stringify({ code: failure.code, error: failure.error })
}

export function exitWithError(message: string, mode: OutputMode, code = 1): never {
  writeError(message, mode)
  process.exit(code)
}

function formatDefaultText(data: unknown): string {
  if (data === null || data === undefined) return ''
  if (typeof data === 'string') return data
  if (typeof data === 'number' || typeof data === 'boolean') return String(data)
  return JSON.stringify(data, null, 2)
}

export function formatTable(rows: string[][]): string {
  if (rows.length === 0) return ''
  const widths = rows[0].map((_, col) =>
    Math.max(...rows.map((row) => (row[col] ?? '').length))
  )
  return rows
    .map((row) => row.map((cell, i) => (cell ?? '').padEnd(widths[i])).join('  '))
    .join('\n')
}
