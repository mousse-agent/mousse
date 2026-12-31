import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { piInstanceId, piProviderIdOf } from '../../shared/providerInstances'
import { instanceStateDir } from '../harness/instances'
import { openReadOnly } from '../run/db/ProfileDatabase'

/** Object fields as they are, or none when `value` is no object. */
export function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** A JSON file's fields; none when it is missing or cannot be read. */
export function readFields(path: string): Record<string, unknown> {
  try {
    return fields(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return {}
  }
}

/** Every provider a model choice somewhere in `value` names. */
function chosen(value: unknown, found: (instanceId: string) => void): void {
  if (Array.isArray(value)) for (const entry of value) chosen(entry, found)
  else if (value && typeof value === 'object') {
    const { instanceId, llmProvider } = value as Record<string, unknown>
    if (typeof instanceId === 'string' && instanceId) found(instanceId)
    else if (typeof llmProvider === 'string' && llmProvider) found(piInstanceId(llmProvider))
    for (const entry of Object.values(value)) chosen(entry, found)
  }
}

function jsonFilesUnder(folder: string): string[] {
  if (!existsSync(folder)) return []
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => join(entry.parentPath, entry.name))
}

/** The rows of a query on one of the profile's databases; none when it is missing, unreadable or of another shape. */
function rows(path: string, sql: string): Record<string, unknown>[] {
  if (!existsSync(path)) return []
  try {
    const database = openReadOnly(path)
    try {
      return database.prepare(sql).all()
    } finally {
      database.close()
    }
  } catch (error) {
    console.warn(`Could not read which providers ${path} used`, error instanceof Error ? error.message : String(error))
    return []
  }
}

const milliseconds = (value: unknown): number => (typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) || 0 : 0)

/**
 * Which model APIs a profile used or chose, by provider id, and when it last ran each (0: only chosen, or not known).
 * What Mousse fills in by itself is left out: the provider entries, which every profile had for every saved key, and
 * the composer's, a project's and a thread's last model, which Mousse moves to a provider that is signed in.
 */
export function providersUsedBy(profileRoot: string, providerIds: Iterable<string>): Map<string, number> {
  const used = new Map<string, number>()
  const note = (instanceId: unknown, when = 0): void => {
    const providerId = typeof instanceId === 'string' ? piProviderIdOf(instanceId) : undefined
    if (providerId) used.set(providerId, Math.max(used.get(providerId) ?? 0, when))
  }

  const conf = readFields(join(profileRoot, 'mousse.conf'))
  const settings = fields(conf.settings)
  chosen([settings.title, settings.botModel, fields(conf.scheduled).jobs], note)
  for (const providerId of Object.values(fields(fields(conf.agents).llmProvider))) if (typeof providerId === 'string' && providerId) note(piInstanceId(providerId))
  for (const project of Object.values(fields(readFields(join(profileRoot, 'harness', 'scopes.json')).projects))) chosen(fields(project).defaultSelection, note)
  try {
    const projects: unknown = JSON.parse(readFileSync(join(profileRoot, 'projects.json'), 'utf8'))
    for (const project of Array.isArray(projects) ? projects : Object.values(fields(fields(projects).projects))) chosen(fields(project).threadDefaults, note)
  } catch {
    // No projects yet, or none that can be read.
  }
  for (const folder of ['agents', join('bots', 'definitions')]) for (const file of jsonFilesUnder(join(profileRoot, folder))) chosen(readFields(file), note)

  // An account is noted, and the entry's folder made, when a turn starts on it or a person adds it.
  for (const [instanceId, state] of Object.entries(fields(readFields(join(profileRoot, 'harness', 'state.json')).instances))) if (fields(state).accountId) note(instanceId)
  for (const providerId of providerIds) if (statSync(instanceStateDir(profileRoot, piInstanceId(providerId)), { throwIfNoEntry: false })?.isDirectory()) note(piInstanceId(providerId))

  const runs = rows(
    join(profileRoot, 'run', 'run.db'),
    `SELECT CASE WHEN json_valid(execution_binding) THEN json_extract(execution_binding, '$.instanceId') END AS instance,
            CASE WHEN json_valid(provider_ref) THEN json_extract(provider_ref, '$.provider') END AS provider,
            MAX(started_at) AS last
       FROM run_attempts GROUP BY 1, 2`
  )
  for (const { instance, provider, last } of runs) note(instance ?? piInstanceId(String(provider ?? '')), milliseconds(last))
  const bots = join(profileRoot, 'bots', 'bots.db')
  for (const { instance, last } of rows(bots, 'SELECT instance_id AS instance, MAX(started_at) AS last FROM bot_turn_usage GROUP BY 1')) note(instance, milliseconds(last))
  for (const { model } of rows(bots, 'SELECT model_json AS model FROM bot_registry WHERE model_json IS NOT NULL')) {
    try {
      const { selection, rows: each } = fields(JSON.parse(String(model)))
      chosen([selection, each], note)
    } catch {
      // A state that cannot be read names no provider.
    }
  }
  return used
}
