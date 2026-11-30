/**
 * The one rule from what the service knows of a computer's lists to the state every picker shows (`projectListOf`).
 * Each row is a combination of the facts; a missing combination is a missing row.
 */
import { describe, expect, it } from 'vitest'
import { projectListOf, type ProjectListFacts, type ProjectListState } from '../../../src/shared/bridge/computerProjects'

const none: ProjectListFacts = { hidden: false, refused: false, listed: false, matched: false, live: false, reading: false }

describe('projectListOf', () => {
  const rows: Array<[string, Partial<ProjectListFacts>, ProjectListState]> = [
    ['nothing known yet', {}, { kind: 'loading' }],
    ['its stream is open, the answer on the way', { reading: true }, { kind: 'loading' }],
    ['listed, its projects not matched yet', { listed: true, live: true }, { kind: 'loading' }],
    ['listed and matched, live', { listed: true, matched: true, live: true }, { kind: 'ready', live: true }],
    ['listed and matched, the copy kept on disk', { listed: true, matched: true }, { kind: 'ready', live: false }],
    ['a copy held while reading fails: the copy is shown', { listed: true, matched: true, error: 'peer_offline' }, { kind: 'ready', live: false }],
    ['reading failed with nothing held', { error: 'deadline_exceeded' }, { kind: 'failed', failure: 'error', code: 'deadline_exceeded' }],
    ['reading failed, the list held but not matched', { listed: true, error: 'deadline_exceeded' }, { kind: 'failed', failure: 'error', code: 'deadline_exceeded' }],
    ['reading failed, then the stream opened again', { error: 'deadline_exceeded', reading: true }, { kind: 'loading' }],
    ['it refused this computer, even with a list held', { refused: true, listed: true, matched: true, error: 'forbidden' }, { kind: 'failed', failure: 'denied', code: 'forbidden' }],
    ['cut off for its version, whatever else', { hidden: true, refused: true, listed: true, matched: true, live: true }, { kind: 'failed', failure: 'update' }]
  ]
  for (const [label, facts, state] of rows)
    it(label, () => {
      expect(projectListOf({ ...none, ...facts })).toEqual(state)
    })
})
