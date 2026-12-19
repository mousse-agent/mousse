/**
 * Thread titles: the title model sees a small cleaned summary of the thread, never code, logs or tool
 * output, and its answer becomes the name the sidebar shows, cut only when it runs on.
 */
import { describe, expect, it } from 'vitest'
import { formatChatReferences } from '../../src/shared/chatReferences'
import { cleanTitleText } from '../../src/shared/threadTitleText'

const stackTrace = [
  'TypeError: Cannot read properties of undefined (reading \'id\')',
  '    at reconnect (src/mms/bridge/link.ts:120:14)',
  '    at Timeout._onTimeout (src/mms/bridge/link.ts:88:5)',
  '    at listOnTimeout (node:internal/timers:573:17)',
  '    at process.processTimers (node:internal/timers:514:7)'
].join('\n')

describe('cleaning what the title model sees', () => {
  it('removes reference data, attached-file and voice markers and browser HTML, and keeps file names as hints', () => {
    const references = formatChatReferences([{ kind: 'file', title: 'ThreadsSidebar.tsx', path: 'src/renderer/components/ThreadsSidebar.tsx' }])
    const content = [
      references,
      '[Attached files: notes.pdf (/tmp/notes.pdf), shot.png (C:\\Users\\me\\Desktop\\shot.png)]',
      '[Voice message (0:12)]',
      '[Selected browser element]\nURL: http://localhost:5173/\nHTML: <div class="row">' + 'x'.repeat(4000) + '</div>\n[/Selected browser element]',
      'make the row title shorter'
    ].join('\n')
    const { text, hints } = cleanTitleText(content)
    expect(text).toBe('make the row title shorter')
    expect(hints.files).toEqual(['ThreadsSidebar.tsx', 'notes.pdf', 'shot.png'])
    expect(hints.browserElement).toBe(true)
    expect(text).not.toContain('data=')
  })
})
