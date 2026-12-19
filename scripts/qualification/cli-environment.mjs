import { join } from 'node:path'

/** Give the candidate its own home and let it report its own version. */
export function qualificationCliEnv(home, userData = join(home, 'electron-user-data')) {
  return {
    MOUSSE_HOME: home,
    MOUSSE_ELECTRON_USER_DATA: userData,
    MOUSSE_VERSION: undefined,
    MOUSSE_DAEMON_OWNER_TOKEN: undefined,
    ELECTRON_RUN_AS_NODE: undefined
  }
}
