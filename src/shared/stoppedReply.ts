/** A reply's text as a transcript shows it: without the "(Stopped)" line a stopped reply ends with. */
export function assistantDisplayText(content: string): string {
  return content.replace(/(?:[ \t]*\r?\n)*[ \t]*\(Stopped\)\s*$/u, '')
}
