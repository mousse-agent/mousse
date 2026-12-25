import { helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'

/**
 * The role every grant is made with. It says nothing about what the device may do: that comes from whose it is here
 * (`PersonAccess`), on every call. Never `owner`: the helper gives a caller with that role this computer's device list
 * and lets it remove other devices here.
 */
export const GRANT_ROLE = 'work'

/**
 * Takes the role `owner` from the grants `ours` names: one made by an earlier version, or brought by a shared Allow. One that fails is taken after the helper's next hello.
 */
export async function dropOwnerRoles(helper: EngineHelper, ours: (identity: string, grant: string) => boolean): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const listed = await helper.request('grants.list')
    let changedMeanwhile = false
    for (const { grant, identity, role, revision } of (Array.isArray(listed.grants) ? listed.grants : []) as Array<Record<string, unknown>>) {
      if (role !== 'owner' || !ours(String(identity), String(grant))) continue
      try {
        await helper.request('grant.set_role', {
          grant,
          expected_revision: typeof revision === 'number' ? revision : 1,
          role: GRANT_ROLE
        })
      } catch (error) {
        const code = helperCode(error)
        if (code === 'no_grant') continue
        if (code !== 'revision_conflict') throw error
        changedMeanwhile = true
      }
    }
    if (!changedMeanwhile || attempt >= engineLimits().roleEditTries) return
  }
}
