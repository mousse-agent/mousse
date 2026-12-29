import { describe, expect, it } from 'vitest'
import { evaluateSameMemberLink, type LinkingDecisionInput } from '../../../../src/mms/groups/accountDevices'

const verified: LinkingDecisionInput = {
  listIsVerifiedOnline: true,
  listAccountMatches: true,
  listLinkMatches: true,
  verifiedListNamesDevice: true,
  ticketRedeemed: true
}

describe('evaluateSameMemberLink', () => {
  it('links devices ONLY with verified online Mousse ID linkage and a redeemed ticket', () => {
    expect(evaluateSameMemberLink(verified)).toEqual({ sameMember: true, basis: 'verified_mousse_id_link' })
  })

  it('keeps standalone and non-verified devices as separate users even when names, addresses, or cached lists match', () => {
    const cases: Array<{ name: string; input: LinkingDecisionInput; reason: string }> = [
      {
        name: 'standalone device with matching display name, device name, server address, IP, and platform',
        input: {
          listIsVerifiedOnline: false,
          listAccountMatches: false,
          listLinkMatches: false,
          verifiedListNamesDevice: false,
          ticketRedeemed: false,
          displayNameMatch: true,
          deviceNameMatch: true,
          serverAddressMatch: true,
          ipAddressMatch: true,
          platformMatch: true,
          cachedListNamesDevice: true
        },
        reason: 'list_not_verified_online'
      },
      {
        name: 'cached list plus redeemed ticket without online verification',
        input: { ...verified, listIsVerifiedOnline: false, cachedListNamesDevice: true },
        reason: 'list_not_verified_online'
      },
      {
        name: 'verified list without redeemed ticket',
        input: { ...verified, ticketRedeemed: false },
        reason: 'ticket_not_redeemed'
      },
      {
        name: 'redeemed ticket without verified list naming the device',
        input: { ...verified, verifiedListNamesDevice: false, displayNameMatch: true, serverAddressMatch: true },
        reason: 'not_on_verified_list'
      },
      {
        name: 'stale account',
        input: { ...verified, listAccountMatches: false },
        reason: 'stale_account'
      },
      {
        name: 'stale helper link',
        input: { ...verified, listLinkMatches: false },
        reason: 'stale_link'
      },
      {
        name: 'unlinked or removed device',
        input: { ...verified, deviceUnlinkedOrRemoved: true },
        reason: 'unlinked_or_removed'
      }
    ]

    for (const row of cases) {
      expect(evaluateSameMemberLink(row.input), row.name).toEqual({
        sameMember: false,
        basis: 'separate_user',
        reason: row.reason
      })
    }
  })
})
