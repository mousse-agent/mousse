import { describe, expect, it } from 'vitest'
import { fileLocation, joinFolder, pathInside, pathPlatform, samePath } from '../src/renderer/utils/filesBrowse'

describe('paths between the thread’s folder and the folder shown', () => {
  it('compares Windows paths without case or separator style', () => {
    expect(samePath('C:\\Users\\Me\\', 'c:/users/me')).toBe(true)
    expect(samePath('\\\\NAS\\media\\Films', '//nas/MEDIA/films')).toBe(true)
    expect(samePath('/home/Me', '/home/me')).toBe(false)
  })

  it('names a path inside a folder relative to it, and none outside', () => {
    expect(pathInside('C:/Users/me/src/a.ts', 'C:\\Users\\me')).toBe('src/a.ts')
    expect(pathInside('C:\\Users\\me', 'C:\\Users\\me')).toBe('')
    expect(pathInside('C:\\Users\\meta\\a.ts', 'C:\\Users\\me')).toBeNull()
    expect(pathInside('a.ts', 'C:\\Users\\me')).toBeNull()
    expect(pathInside('//NAS/media/Films/a.ts', '\\\\nas\\MEDIA\\films')).toBe('a.ts')
    expect(pathInside('//nas/other/Films/a.ts', '\\\\nas\\media\\films')).toBeNull()
  })

  it('joins a tree entry to the folder in that folder’s spelling', () => {
    expect(joinFolder('C:\\Users\\me', 'src/a.ts')).toBe('C:\\Users\\me\\src\\a.ts')
    expect(joinFolder('/', 'etc')).toBe('/etc')
    expect(joinFolder('/', 'etc/hosts')).toBe('/etc/hosts')
    expect(joinFolder('//nas/media', 'films/a.ts')).toBe('\\\\nas\\media\\films\\a.ts')
  })

  it('reads a file outside the thread’s folder from its own folder, and a relative one as it is', () => {
    expect(fileLocation('D:/notes/todo.md')).toEqual({ path: 'todo.md', root: 'D:\\notes' })
    expect(fileLocation('/etc/hosts')).toEqual({ path: 'hosts', root: '/etc' })
    expect(fileLocation('src/a.ts')).toEqual({ path: 'src/a.ts' })
  })
})

describe('whose rule for the case of file names a thread’s files follow', () => {
  const rows: Array<[string, string | null, string, boolean, 'win32' | 'posix' | 'darwin' | 'linux']> = [
    // [thread, its folder or a file it wrote, this computer, the thread is on another computer, the rule]
    ['this computer, Windows', 'C:\\Work\\Proj', 'win32', false, 'win32'],
    ['this computer, a Mac', '/Users/me/proj', 'darwin', false, 'darwin'],
    ['this computer, a Mac, whatever the path says', 'C:\\Work\\Proj', 'darwin', false, 'darwin'],
    ['a Windows computer, seen from a Mac', 'C:\\Work\\Proj', 'darwin', true, 'win32'],
    ['a Windows computer, `/` spelled, seen from a Mac', 'C:/Work/Proj', 'darwin', true, 'win32'],
    ['a Windows share, seen from a Mac', '\\\\server\\share\\proj', 'darwin', true, 'win32'],
    ['a Mac, seen from Windows', '/Users/me/proj', 'win32', true, 'posix'],
    ['a Linux computer, seen from Windows', '/home/me/proj', 'win32', true, 'posix'],
    ['another computer whose folder is not known yet', null, 'win32', true, 'win32']
  ]
  it.each(rows)('%s', (_name, path, here, remote, rule) => {
    expect(pathPlatform(path, here, remote)).toBe(rule)
  })
})
