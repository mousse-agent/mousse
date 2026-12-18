import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SkillsRegistry } from '../src/mms/integrations/skills/SkillsRegistry'
import { createLegacySingleProfileContext } from '../src/mms/integrations/profileContext'
import { prepareSkills } from '../src/mms/run/mcp/appTools/assemble'
import { getDefaultSettings } from '../src/shared/settings'

let root: string
let userHome: string
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }

async function writeSkill(dir: string, name: string, body = 'Use it.'): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: The ${name} skill for this test run\n---\n${body}\n`, 'utf-8')
}

function registry(): SkillsRegistry {
  return new SkillsRegistry(createLegacySingleProfileContext({ profileRoot: join(root, 'profile') }))
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'mousse-skills-cache-'))
  userHome = join(root, 'home')
  // Shared (user-wide) Skills come from the home folder.
  process.env.HOME = userHome
  process.env.USERPROFILE = userHome
  for (const name of ['alpha', 'beta', 'gamma']) await writeSkill(join(userHome, '.claude', 'skills', name), name)
})

afterAll(async () => {
  process.env.HOME = savedEnv.HOME
  process.env.USERPROFILE = savedEnv.USERPROFILE
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('Skills discovery cache', () => {
  it('a skill is loaded with the policy and text its file has now: one denied since the scan is refused, one removed is left out', async () => {
    const path = join(root, 'projects', 'policy')
    const folder = (name: string) => join(path, '.claude', 'skills', name)
    for (const name of ['kept', 'denied', 'removed']) await writeSkill(folder(name), name, `Body of ${name}.`)
    const skills = registry()
    const snapshot = await skills.discover({ projectPath: path })
    // After the turn's scan: one skill is denied to the model, another is deleted.
    await writeFile(join(folder('denied'), 'SKILL.md'), '---\nname: denied\ndescription: The denied skill for this test run\ndisable-model-invocation: true\n---\nBody of denied.\n', 'utf-8')
    await rm(folder('removed'), { recursive: true, force: true })
    const id = (name: string) => snapshot.skills.find((skill) => skill.name === name)!.id
    expect((await skills.readSkill(id('denied'), { projectPath: path }, snapshot)).skill['disable-model-invocation']).toBe(true)
    await expect(skills.readSkill(id('removed'), { projectPath: path }, snapshot)).rejects.toThrow()
    // A turn naming both a removed skill and a kept one still loads the kept one.
    const loaded = await prepareSkills({ registry: skills, settings: () => getDefaultSettings().integrations.skills, projectPath: path, mode: 'agent', userContent: '/removed and /kept', actor: { kind: 'main', skillIds: snapshot.skills.map((skill) => skill.installationId ?? skill.id) } })
    expect(loaded.loadedSkills.map((skill) => skill.name)).toEqual(['kept'])
  })
})
