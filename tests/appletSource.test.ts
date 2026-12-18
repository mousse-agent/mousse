/**
 * Revising an applet with edits and reading its stored source in bounded pages (`src/mms/applets/appletSource.ts`), so
 * an agent never needs the source in its context. The tools' path through a turn is in tests/run/appToolApplets.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { appletRevisionFromEdits } from '../src/mms/applets/appletSource'
import { type AppletSubmission } from '../src/shared/applets'

const base: AppletSubmission = {
  schemaVersion: 1,
  title: 'Costs',
  description: 'Monthly costs',
  html: '<h1>Costs</h1>\n<p>a</p>\n<p>a</p>',
  css: 'h1 { color: teal; }',
  js: 'void 0',
  data: { rows: 3 },
  stateVersion: 2
}

describe('appletRevisionFromEdits', () => {
  const revise = { schemaVersion: 1, appletId: 'applet_a', expectedRevision: 'rev_a', edits: [{ part: 'css', old_str: 'teal', new_str: 'red' }] }

  it('keeps every field the call leaves out, and takes the ones it gives', () => {
    expect(appletRevisionFromEdits(revise, base)).toEqual({ ...base, css: 'h1 { color: red; }', appletId: 'applet_a', expectedRevision: 'rev_a' })
    expect(appletRevisionFromEdits({ ...revise, title: 'Spend', data: { rows: 4 }, stateVersion: 3 }, base)).toMatchObject({ title: 'Spend', description: 'Monthly costs', data: { rows: 4 }, stateVersion: 3 })
  })
})
