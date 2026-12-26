import type { Level, ProjectScope } from '../../src/shared/access'
import type { NodeId } from '../../src/shared/net'
import type { SqliteDeviceAccess } from '../../src/mms/net/store/deviceAccess'

/** What each device may do on a daemon. */
export const modesOf = (mms: { net: { runtime(): { devices: SqliteDeviceAccess } } }): SqliteDeviceAccess => mms.net.runtime().devices

/** From now on `node` has `level`, by `devices`. */
export const allow = (devices: Pick<SqliteDeviceAccess, 'set'>, node: NodeId, level: Level, projects: ProjectScope = null): void =>
  devices.set([node], { level, ...(level === 'read' ? { projects } : {}) })

/** A computer of the tests. */
type On = { mms: Parameters<typeof modesOf>[0] }
/** On `on`, `node` has `level` from now on. */
export const give = (on: On, node: NodeId, level: Level, projects?: ProjectScope): void => allow(modesOf(on.mms), node, level, projects)
export const modeHere = (on: On, node: NodeId) => modesOf(on.mms).of(node)
