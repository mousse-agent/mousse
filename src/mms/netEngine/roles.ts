import { accessPresetOf, type AccessPresetFields } from '../../shared/net/accessPresets'
import { helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'

/**
 * The role a grant is made with, for the access the device gets here (Work on threads when none is named). It is only
 * a note of that access, for a grant whose row was lost: what a device may do is its access in the app alone
 * (`net_node_policy`), checked on every call. So the role never changes afterwards, which would close the device's
 * connections. Never `owner`: the helper gives a caller with that role this computer's device list and lets it remove
 * other devices here.
 */
export function grantRole(access?: Pick<AccessPresetFields, 'work'>): 'work' | 'view' {
  return access?.work === false ? 'view' : 'work'
}

/** The role that names an access to the account's other computers in an Allow they share (`presetOfRole`). */
export function sharedRole(access?: AccessPresetFields): 'owner' | 'work' | 'view' {
  return access && accessPresetOf(access) === 'full' ? 'owner' : grantRole(access)
}

/**
 * Takes the role `owner` from the grants `ours` names: one made by an earlier version, or brought by a shared Allow
 * (whose row has saved the access it names by then). One that fails is taken after the helper's next hello.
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
          role: grantRole()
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
