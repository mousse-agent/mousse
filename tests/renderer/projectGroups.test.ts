import { describe, expect, it } from 'vitest'
import { groupProjects } from '../../src/renderer/lib/projectGroups'
import type { Project } from '../../src/shared/types'

let sequence = 0
function project(id: string, over: Partial<Project> = {}): Project {
  sequence += 1
  return { id, name: id, path: `/p/${id}`, createdAt: '', order: sequence, ...over }
}

const B = 'nod_b'
const C = 'nod_c'

describe('groupProjects', () => {
  it('does not take another computer’s project for this computer’s because their ids look alike', () => {
    // `sameAs` can only name a project without a node.
    const other = project(`${B}:b1`, { node: B })
    const { groups } = groupProjects([other, project(`${C}:c1`, { node: C, sameAs: `${B}:b1` })])
    expect(groups.map((group) => group.id)).toEqual([`${B}:b1`, `${C}:c1`])
  })
})
