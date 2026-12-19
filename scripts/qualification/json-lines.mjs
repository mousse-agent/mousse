export function parseJsonLines(text) {
  const objects = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    try {
      objects.push(JSON.parse(line))
    } catch {
      // CLI diagnostics can share the stream with JSON records.
    }
  }
  return objects
}

export function lastJson(text) {
  return parseJsonLines(text).at(-1) ?? null
}
