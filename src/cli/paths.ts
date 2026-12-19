import { homedir } from 'os'
import { join } from 'path'

export function resolveMousseHome(homeFlag?: string): string {
  if (homeFlag) {
    process.env.MOUSSE_HOME = homeFlag
    return homeFlag
  }
  return process.env.MOUSSE_HOME ?? join(homedir(), '.mousse')
}
