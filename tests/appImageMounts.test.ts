import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dropForeignAppImageMounts, forgetForeignAppImage, withoutForeignAppImageMounts } from '../src/cli/appImageMounts'

// The service's environment on 2026-11-13, started by a window (mount DYEa68) that had inherited
// another app's search paths. The window had quit, so `git` failed with `spawn ENOTCONN`.
const started = () => ({
  APPDIR: '/tmp/.mount_MoussenGM5FX',
  HOME: '/home/u',
  PATH: '/tmp/.mount_MoussenGM5FX:/tmp/.mount_MoussenGM5FX/usr/sbin:/tmp/.mount_MousseDYEa68:/tmp/.mount_MousseDYEa68/usr/sbin:/home/u/.local/bin:/tmp/.mount_EditorLDjNnp:/usr/local/bin:/usr/bin:/bin',
  LD_LIBRARY_PATH: '/tmp/.mount_MousseDYEa68/usr/lib:/tmp/.mount_EditorLDjNnp/usr/lib',
  XDG_DATA_DIRS: '/tmp/.mount_MousseDYEa68/usr/share/:/usr/local/share:/usr/share',
  GSETTINGS_SCHEMA_DIR: '/tmp/.mount_MousseDYEa68/usr/share/glib-2.0/schemas'
})

describe('the search paths the background service starts programs with', () => {
  it('drop the mounts of apps that may quit before it, and keep its own', () => {
    const env: NodeJS.ProcessEnv = started()
    dropForeignAppImageMounts(env, 'linux')
    expect(env).toEqual({
      APPDIR: '/tmp/.mount_MoussenGM5FX',
      HOME: '/home/u',
      PATH: '/tmp/.mount_MoussenGM5FX:/tmp/.mount_MoussenGM5FX/usr/sbin:/home/u/.local/bin:/usr/local/bin:/usr/bin:/bin',
      XDG_DATA_DIRS: '/usr/local/share:/usr/share'
    })
  })

  it('drop every mount when the service does not run from an AppImage', () => {
    const { APPDIR: _own, ...env } = started()
    expect(withoutForeignAppImageMounts(env).PATH).toBe('/home/u/.local/bin:/usr/local/bin:/usr/bin:/bin')
  })

  it('leave a clean environment, and other systems, alone', () => {
    expect(withoutForeignAppImageMounts({ PATH: '/usr/bin:/bin', LD_LIBRARY_PATH: '/opt/lib' })).toEqual({})
    const env: NodeJS.ProcessEnv = started()
    dropForeignAppImageMounts(env, 'darwin')
    expect(env).toEqual(started())
  })

  it('do not mistake a directory that only shares the prefix for the own mount', () => {
    expect(withoutForeignAppImageMounts({ APPDIR: '/tmp/.mount_Mousse', PATH: '/tmp/.mount_MousseX:/tmp/.mount_Mousse/usr/bin:/usr/bin' }).PATH)
      .toBe('/tmp/.mount_Mousse/usr/bin:/usr/bin')
  })
})

describe('the AppImage variables a Mousse starts with', () => {
  const inherited = () => ({ APPIMAGE: '/home/u/Apps/Editor.AppImage', APPDIR: '/tmp/.mount_EditorAbc', ARGV0: 'Editor', OWD: '/home/u', HOME: '/home/u' })
  const after = (execPath: string, platform: NodeJS.Platform = 'linux', env: NodeJS.ProcessEnv = inherited()) => {
    forgetForeignAppImage(env, platform, execPath)
    return env
  }

  it('are forgotten when they are those of the app it was started from', () => {
    expect(after('/home/u/mousse/node_modules/electron/dist/electron')).toEqual({ HOME: '/home/u' })
    expect(after('/tmp/.mount_EditorAbcX/mousse')).toEqual({ HOME: '/home/u' })
    // Another app's file with no mount beside it says nothing about this program.
    expect(after('/opt/Mousse/mousse', 'linux', { APPIMAGE: '/home/u/Apps/Editor.AppImage', HOME: '/home/u' })).toEqual({ HOME: '/home/u' })
  })

  it('stay when it runs from that AppImage, and on other systems', () => {
    expect(after('/tmp/.mount_EditorAbc/mousse')).toEqual(inherited())
    expect(after('/Applications/Mousse.app/Contents/MacOS/Mousse', 'darwin')).toEqual(inherited())
  })

  it.skipIf(process.platform === 'win32')('stay when the mount is named through a link', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-appdir-')))
    try {
      mkdirSync(join(root, 'real', '.mount_Mousse1'), { recursive: true })
      symlinkSync(join(root, 'real'), join(root, 'link'))
      const env = { APPIMAGE: '/home/u/Mousse.AppImage', APPDIR: join(root, 'link', '.mount_Mousse1') }
      expect(after(join(root, 'real', '.mount_Mousse1', 'mousse'), 'linux', { ...env })).toEqual(env)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
