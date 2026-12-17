import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { piShellPath, preparePiHome } from '../../src/mms/harness/pi/settings'

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Pi’s private agent dir', () => {
  it('holds only Mousse-written files: settings.json is written, anything else removed', () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-pi-home-'))
    scratch.push(home)
    writeFileSync(join(home, 'models.json'), '{}')
    mkdirSync(join(home, 'extensions'))
    writeFileSync(join(home, 'auth.json'), '{}')
    preparePiHome(home, { shellPath: 'C:\\Git\\bin\\bash.exe' })
    expect(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))).toMatchObject({ defaultProjectTrust: 'never', shellPath: 'C:\\Git\\bin\\bash.exe' })
    expect(() => readFileSync(join(home, 'models.json'))).toThrow()
    expect(() => readFileSync(join(home, 'extensions'))).toThrow()
    expect(readFileSync(join(home, 'auth.json'), 'utf8')).toBe('{}')
  })

  it('points Pi at Git Bash on Windows, never WSL’s bash', () => {
    const files = new Set(['C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe', 'C:\\Windows\\System32\\bash.exe', 'D:\\Tools\\Git\\cmd\\git.exe', 'D:\\Tools\\Git\\bin\\bash.exe'])
    const exists = (path: string) => files.has(path)
    expect(piShellPath({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', PATH: 'C:\\Windows\\System32' }, exists }))
      .toBe('C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe')
    expect(piShellPath({ platform: 'win32', env: { PATH: 'C:\\Windows\\System32;D:\\Tools\\Git\\cmd' }, exists })).toBe('D:\\Tools\\Git\\bin\\bash.exe')
    expect(piShellPath({ platform: 'win32', env: { PATH: 'C:\\Windows\\System32' }, exists })).toBeUndefined()
    expect(piShellPath({ platform: 'linux', env: {}, exists })).toBeUndefined()
  })
})
