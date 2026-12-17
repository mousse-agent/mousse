import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compareVersions } from '../src/mms/harness/driver'
import { bundledModelCatalog, modelCatalog } from '../src/mms/models/modelCatalog'
import { MODEL_CATALOG_FORMAT, MODEL_CATALOG_ROUTES } from '../src/shared/modelCatalog'

// The one test that reads the real catalog. Every other test uses made-up models.
const root = join(__dirname, '..')
const raw = JSON.parse(readFileSync(join(root, 'src/mms/models/models.json'), 'utf8')) as {
  format: unknown
  revision: unknown
  models: Array<Record<string, unknown>>
  namingProviders?: unknown
}
const packageVersion = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version

describe('bundled model catalog', () => {
  it('is format 1 with a whole-number revision, and every model reads as written', () => {
    expect(raw.format).toBe(MODEL_CATALOG_FORMAT)
    expect(Number.isInteger(raw.revision) && (raw.revision as number) >= 1).toBe(true)
    // Nothing is dropped or changed by the reader: no invalid model, field, route or level.
    expect(bundledModelCatalog().models).toEqual(raw.models)
    expect(modelCatalog().models.length).toBe(raw.models.length)
  })

  it('has unique ids, and unique ids within each route', () => {
    const ids = raw.models.map((model) => model.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const key of MODEL_CATALOG_ROUTES) {
      const routeIds = raw.models.flatMap((model) => {
        const route = (model.routes as Record<string, { id: string }>)[key]
        return route ? [route.id] : []
      })
      expect(new Set(routeIds).size, key).toBe(routeIds.length)
    }
  })

  it('asks for no Mousse version above this one', () => {
    for (const model of raw.models)
      for (const [key, route] of Object.entries(model.routes as Record<string, { minMousse?: string }>))
        if (route.minMousse !== undefined) {
          expect(route.minMousse, `${model.id}: ${key}`).toMatch(/^\d+(?:\.\d+)*$/)
          expect(compareVersions(route.minMousse, packageVersion), `${model.id}: ${key} needs ${route.minMousse}`).toBeLessThanOrEqual(0)
        }
  })
})
