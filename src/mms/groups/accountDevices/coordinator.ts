import {
  evaluateFirstLinkGate,
  mapServerAccountDeviceError,
  type AccountDeviceErrorDisposition,
  type GateRefusalState,
  type TicketChallengeStore
} from './firstLinkGate'
import { type ClearReason, type OutboxScope, type PendingTicketOutbox } from './pendingOutbox'
import {
  isAccountDevicesEnabled,
  type AccountDevicesClientPort,
  type AccountDevicesHelperPort
} from './ports'

export type FirstLinkAttemptResult =
  | { readonly outcome: 'redeemed'; readonly deviceId: string; readonly mode: 'session' | 'identity_only'; readonly freshUntil: number | null }
  | { readonly outcome: 'cancelled_stale_scope' }
  | { readonly outcome: 'missing_ticket' }
  | { readonly outcome: 'missing_binding' }
  | { readonly outcome: 'gate_refused'; readonly state: GateRefusalState; readonly reason: string; readonly requestNewChallengeOnNextTrigger: boolean }
  | { readonly outcome: 'server_error'; readonly disposition: AccountDeviceErrorDisposition; readonly error: string }

/**
 * Coordinates a single event-triggered first-link redemption attempt:
 *   1. Request single-use `TicketChallenge` for `(memberId, ticketId)`.
 *   2. Call `account.groups.list{fresh: challenge}` right away.
 *   3. Re-check scope/epoch BEFORE redeeming (an unlink or account switch mid-flight cancels the
 *      pending ticket and refuses the redemption without calling the server).
 *   4. Evaluate the first-link gate.
 *   5. Redeem with `fresh_envelope`; consume the challenge ONLY on success.
 *   6. On `fresh_proof_invalid`, request a new challenge on the next trigger only (no immediate retry).
 */
export class AccountDeviceJoinCoordinator {
  private readonly desktopEnabled: boolean

  constructor(
    private readonly outbox: PendingTicketOutbox,
    private readonly challenges: TicketChallengeStore,
    private readonly helper: AccountDevicesHelperPort,
    private readonly client: AccountDevicesClientPort,
    private readonly now: () => number = Date.now,
    options?: { readonly desktopEnabled?: boolean }
  ) {
    this.desktopEnabled = options?.desktopEnabled ?? isAccountDevicesEnabled()
  }

  /** Cancels all pending tickets and challenges immediately (e.g. sign-out, unlink, account switch). */
  cancel(reason: ClearReason): void {
    this.outbox.clear(reason)
    this.challenges.clear()
  }

  /** Switches active scope, cancelling all prior tickets and challenges. */
  switchScope(nextScope: OutboxScope, reason: ClearReason): void {
    this.outbox.switchScope(nextScope, reason)
    this.challenges.clear()
  }

  async attemptFirstLink(groupId: string, memberId: string): Promise<FirstLinkAttemptResult> {
    if (!this.desktopEnabled) {
      return {
        outcome: 'gate_refused',
        state: 'disabled',
        reason: 'account-devices capability is disabled',
        requestNewChallengeOnNextTrigger: false
      }
    }

    const ticket = this.outbox.readForRedeem(groupId, memberId)
    if (!ticket) return { outcome: 'missing_ticket' }
    if (ticket.status === 'needs_new_challenge') {
      return {
        outcome: 'gate_refused',
        state: 'fresh_proof_invalid',
        reason: 'awaiting_next_trigger',
        requestNewChallengeOnNextTrigger: true
      }
    }
    if (ticket.status === 'held_client_error') {
      return {
        outcome: 'gate_refused',
        state: ticket.lastError === 'bad_request' ? 'bad_request' : 'invalid_challenge',
        reason: 'held_client_error',
        requestNewChallengeOnNextTrigger: false
      }
    }
    if (!ticket.binding) return { outcome: 'missing_binding' }

    const startScope = this.outbox.currentScope()
    const startEpoch = ticket.epoch

    const challengeReply = await this.client.requestTicketChallenge({
      groupId,
      memberId,
      ticketId: ticket.ticketId
    })
    if (!this.outbox.isCurrentReply(startScope, startEpoch)) {
      return { outcome: 'cancelled_stale_scope' }
    }

    const issued = this.challenges.issue({
      memberId,
      ticketId: ticket.ticketId,
      challenge: challengeReply.challenge,
      expiresAt: challengeReply.expiresAt,
      scope: { account: startScope.account, link: startScope.link }
    })
    if (!issued.ok) {
      this.outbox.markNeedsNewChallenge(groupId, memberId, issued.reason, startScope, startEpoch)
      return {
        outcome: 'gate_refused',
        state: 'fresh_proof_invalid',
        reason: issued.reason,
        requestNewChallengeOnNextTrigger: true
      }
    }

    const listReply = await this.helper.listFresh({ fresh: issued.record.challenge })
    // Re-check BEFORE redeeming: an unlink, account switch, or link change mid-flight cancels redemption.
    if (!this.outbox.isCurrentReply(startScope, startEpoch)) {
      return { outcome: 'cancelled_stale_scope' }
    }

    const gate = evaluateFirstLinkGate({
      memberId,
      ticketId: ticket.ticketId,
      requestedChallenge: issued.record.challenge,
      helperReply: listReply,
      currentScope: { account: startScope.account, link: startScope.link },
      challenges: this.challenges,
      now: this.now(),
      desktopEnabled: this.desktopEnabled
    })

    if (!gate.allowed) {
      if (gate.state === 'key_changed') {
        this.cancel('key_changed')
      } else if (gate.state === 'stale_scope') {
        // Reply belongs to an older account or link: grant nothing and do not mutate the outbox.
      } else if (gate.state === 'invalid_challenge' || gate.state === 'bad_request') {
        // Client bug: hold the valid offer (no automatic retry, nothing granted, no unlink) until next start or scope change.
        this.outbox.markHeldClientError(groupId, memberId, gate.state, startScope, startEpoch)
      } else if (gate.requestNewChallengeOnNextTrigger) {
        this.outbox.markNeedsNewChallenge(groupId, memberId, gate.state, startScope, startEpoch)
      } else {
        this.outbox.markRetryableError(groupId, memberId, gate.state, startScope, startEpoch)
      }
      return {
        outcome: 'gate_refused',
        state: gate.state,
        reason: gate.reason,
        requestNewChallengeOnNextTrigger: gate.requestNewChallengeOnNextTrigger
      }
    }

    this.outbox.markAttempt(groupId, memberId, startScope, startEpoch)

    const redeemReply = await this.client.redeemDeviceTicket({
      groupId,
      memberId,
      ticketId: ticket.ticketId,
      secret: ticket.secret,
      list: gate.list,
      chain: gate.chain,
      binding: ticket.binding,
      envelope: gate.freshEnvelope
    })

    if (!this.outbox.isCurrentReply(startScope, startEpoch)) {
      return { outcome: 'cancelled_stale_scope' }
    }

    if (redeemReply.ok) {
      // Challenge is consumed ONLY on a successful redemption.
      this.challenges.consume(gate.challenge)
      this.outbox.markTerminal(groupId, memberId, 'redeemed', null, startScope, startEpoch)
      return {
        outcome: 'redeemed',
        deviceId: redeemReply.deviceId,
        mode: redeemReply.mode,
        freshUntil: redeemReply.freshUntil
      }
    }

    const disposition = mapServerAccountDeviceError(redeemReply.error)
    // Never unlink on a Groups server answer; only helper key_changed / unlinked events unlink.
    if (disposition.requestNewChallengeOnNextTrigger) {
      this.outbox.markNeedsNewChallenge(groupId, memberId, disposition.state, startScope, startEpoch)
    } else if (disposition.state === 'revoked' || disposition.state === 'denied' || disposition.state === 'access_denied') {
      this.outbox.markTerminal(
        groupId,
        memberId,
        disposition.state === 'revoked' ? 'revoked' : 'denied',
        disposition.state,
        startScope,
        startEpoch
      )
    } else {
      this.outbox.markRetryableError(groupId, memberId, disposition.state, startScope, startEpoch)
    }

    return { outcome: 'server_error', disposition, error: redeemReply.error }
  }
}
