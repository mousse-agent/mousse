/**
 * Normative linking rule for standalone (self-hosted) Groups, in one pure function.
 *
 * A device is the same member ONLY through explicit verified Mousse ID linkage:
 *   (a) an online-verified Plus account list under the pinned key chain naming the device,
 *       matching the current account and helper link generation, AND
 *   (b) a device ticket issued by an active device of that member and redeemed by this device.
 *
 * Display names, device names, server addresses, IP addresses, platforms, and cached lists
 * are NEVER considered. Otherwise the device stays a separate user.
 */

export interface LinkingDecisionInput {
  readonly listIsVerifiedOnline: boolean
  readonly listAccountMatches: boolean
  readonly listLinkMatches: boolean
  readonly verifiedListNamesDevice: boolean
  readonly ticketRedeemed: boolean
  readonly deviceUnlinkedOrRemoved?: boolean
  // Non-authoritative attributes intentionally accepted so callers can prove they are ignored.
  readonly displayNameMatch?: boolean
  readonly deviceNameMatch?: boolean
  readonly serverAddressMatch?: boolean
  readonly ipAddressMatch?: boolean
  readonly platformMatch?: boolean
  readonly cachedListNamesDevice?: boolean
}

export type SeparateUserReason =
  | 'unlinked_or_removed'
  | 'list_not_verified_online'
  | 'stale_account'
  | 'stale_link'
  | 'not_on_verified_list'
  | 'ticket_not_redeemed'

export type LinkingDecision =
  | { readonly sameMember: true; readonly basis: 'verified_mousse_id_link' }
  | { readonly sameMember: false; readonly basis: 'separate_user'; readonly reason: SeparateUserReason }

export function evaluateSameMemberLink(input: LinkingDecisionInput): LinkingDecision {
  if (input.deviceUnlinkedOrRemoved) {
    return { sameMember: false, basis: 'separate_user', reason: 'unlinked_or_removed' }
  }
  if (!input.listIsVerifiedOnline) {
    return { sameMember: false, basis: 'separate_user', reason: 'list_not_verified_online' }
  }
  if (!input.listAccountMatches) {
    return { sameMember: false, basis: 'separate_user', reason: 'stale_account' }
  }
  if (!input.listLinkMatches) {
    return { sameMember: false, basis: 'separate_user', reason: 'stale_link' }
  }
  if (!input.verifiedListNamesDevice) {
    return { sameMember: false, basis: 'separate_user', reason: 'not_on_verified_list' }
  }
  if (!input.ticketRedeemed) {
    return { sameMember: false, basis: 'separate_user', reason: 'ticket_not_redeemed' }
  }
  return { sameMember: true, basis: 'verified_mousse_id_link' }
}
