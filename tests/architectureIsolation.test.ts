/**
 * Architecture regression: production paths must not embed MMS or legacy IPC.
 */

import { readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')

function walkTs(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'out' || name === 'dist') continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walkTs(p, acc)
    else if (/\.(ts|tsx)$/.test(name)) acc.push(p)
  }
  return acc
}

describe('architecture isolation', () => {
  it('src/main never constructs MousseMainService', () => {
    const files = walkTs(join(ROOT, 'src/main'))
    for (const f of files) {
      const src = readFileSync(f, 'utf-8')
      expect(src, f).not.toMatch(/MousseMainService\.create/)
      expect(src, f).not.toMatch(/from ['\"].*registerIpc['\"]/)
      expect(src, f).not.toMatch(/ThreadContext/)
      expect(src, f).not.toMatch(/NotificationService/)
    }
  })
})
