import { join } from 'path'
import { assertFlavourHome, defaultMousseHome } from '../shared/appFlavour'

/** The home this process uses: `--home`, else MOUSSE_HOME, else the app flavour's own (`~/.mousse` for Mousse). */
export function resolveMousseHome(homeFlag?: string): string {
  const home = homeFlag || process.env.MOUSSE_HOME || defaultMousseHome()
  assertFlavourHome(home)
  if (homeFlag) process.env.MOUSSE_HOME = homeFlag
  return home
}

export function getMousseConfPath(homeDir: string): string {
  return join(homeDir, 'mousse.conf')
}

/** @deprecated Prefer structured runtime via mmsRuntime.ts */
export function getMmsPidPath(homeDir: string): string {
  return join(homeDir, 'mms.pid')
}

export function getMmsRuntimePath(homeDir: string): string {
  return join(homeDir, 'mms.runtime.json')
}

export function getMmsStopRequestPath(homeDir: string): string {
  return join(homeDir, 'mms.stop.request.json')
}

export function getAuthPath(homeDir: string): string {
  return join(homeDir, 'auth.json')
}
