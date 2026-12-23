import { realpathSync } from 'fs'
import { mkdir, rm, symlink } from 'fs/promises'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { SkillsRegistry } from '../src/mms/integrations/skills/SkillsRegistry'
import { SkillLifecycleService } from '../src/mms/integrations/skills/SkillLifecycleService'
import { testProfileContext } from './fixtures/agent-platform/integrations/helpers'
import { makeTempProfile } from './fixtures/agent-platform/integrations/helpers'

describe('I01 native discovery alignment', () => {
  it('lists the skills folder of a project opened through a symlink before the folder exists', async () => {
    const { root, project, context } = await makeTempProfile()
    try {
      const alias = join(root, 'project-alias')
      try {
        await symlink(project, alias, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        return
      }

      const { sources } = await new SkillsRegistry(context).discover({ projectPath: alias })
      expect(sources).toContainEqual(expect.objectContaining({
        source: 'mousse-project',
        scope: 'project',
        managed: false,
        exists: false,
        path: join(realpathSync.native(project), '.mousse', 'skills')
      }))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not crawl another profile’s managed skills', async () => {
    const a = await makeTempProfile()
    const b = await makeTempProfile()
    try {
      const other = new SkillLifecycleService(new SkillsRegistry(b.context))
      await other.create({
        name: 'secret-other-profile',
        description: 'Must stay isolated to profile B.',
        scope: 'global'
      })

      const snapshot = await new SkillsRegistry(a.context).discover({ projectPath: a.project })
      expect(snapshot.skills.some((skill) => skill.name === 'secret-other-profile')).toBe(false)
      expect(snapshot.sources.every((source) => !source.path.startsWith(b.root))).toBe(true)
    } finally {
      await rm(a.root, { recursive: true, force: true })
      await rm(b.root, { recursive: true, force: true })
    }
  })
})
