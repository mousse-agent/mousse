import { EventEmitter } from 'events'
import type { AuthEvent, AuthPrompt, ProviderAuthInteraction } from '@earendil-works/pi-ai'
import type { ProviderLoginEvent, ProviderLoginResponse } from '../../shared/providerAuth'

type PendingRequest =
  | {
      kind: 'prompt' | 'select'
      resolve: (value: string | undefined) => void
      reject: (error: Error) => void
    }
  | {
      kind: 'manual_code'
      resolve: (value: string) => void
      reject: (error: Error) => void
    }

export interface LoginSessionOptions {
  /**
   * The person and their browser may be elsewhere: the sign-in was started from another of the user's computers (a
   * routed call) or from a terminal (`mousse-cli`, maybe over SSH). Read from the connection, never a value the caller
   * sends. A flow shows its link or code to them and opens no browser here where it can.
   */
  remote?: boolean
}

export class LoginSession extends EventEmitter {
  private pending?: PendingRequest
  private manualCodePending?: PendingRequest & { kind: 'manual_code' }
  readonly abort = new AbortController()
  /** {@link LoginSessionOptions.remote}. */
  readonly remote: boolean

  constructor(readonly sessionId: string, options: LoginSessionOptions = {}) {
    super()
    this.remote = options.remote === true
    // Auth flows (e.g. OpenAI Codex) await pending prompts before closing their
    // callback servers; leaving them unsettled leaks the server and its port.
    this.abort.signal.addEventListener('abort', () => this.rejectPending(), { once: true })
  }

  private rejectPending(): void {
    const error = new Error('Login cancelled')
    this.pending?.reject(error)
    this.pending = undefined
    this.manualCodePending?.reject(error)
    this.manualCodePending = undefined
  }

  emitEvent(event: ProviderLoginEvent): void {
    this.emit('event', event)
  }

  respond(response: ProviderLoginResponse): void {
    if (response.sessionId !== this.sessionId) return

    if (response.kind === 'cancel') {
      this.abort.abort()
      return
    }

    if (response.kind === 'manual_code') {
      if (!this.manualCodePending) return
      if (!response.value?.trim()) {
        this.manualCodePending.reject(new Error('Login cancelled'))
        return
      }
      this.manualCodePending.resolve(response.value.trim())
      this.manualCodePending = undefined
      return
    }

    if (!this.pending) return
    if (response.kind === 'select' && !response.value) {
      this.pending.reject(new Error('Login cancelled'))
      this.pending = undefined
      return
    }
    if (response.kind === 'prompt' && !response.value?.trim()) {
      this.pending.reject(new Error('Login cancelled'))
      this.pending = undefined
      return
    }
    this.pending.resolve(response.value!)
    this.pending = undefined
  }

  /**
   * `usesCallbackServer`: the flow listens for the browser's redirect itself, so the sign-in link
   * finishes on its own; a pasted redirect URL is the fallback.
   */
  createAuthCallbacks(options: { usesCallbackServer?: boolean } = {}): ProviderAuthInteraction {
    return {
      signal: this.abort.signal,
      prompt: (prompt: AuthPrompt) => {
        if (prompt.type === 'select') {
          return this.waitForSelect({
            message: prompt.message,
            options: prompt.options.map((option) => ({
              id: option.id,
              label: option.label,
              description: option.description
            }))
          }).then((value) => {
            if (!value) throw new Error('Login cancelled')
            return value
          })
        }

        if (prompt.type === 'manual_code') {
          return this.waitForManualCode(prompt.message, prompt.signal)
        }

        return this.waitForPrompt(
          prompt.type === 'secret' ? 'secret' : 'text',
          prompt.message,
          prompt.placeholder
        )
      },
      notify: (event: AuthEvent) => {
        if (event.type === 'auth_url') {
          this.emitEvent({
            sessionId: this.sessionId,
            type: 'auth_url',
            url: event.url,
            instructions: event.instructions,
            usesCallbackServer: options.usesCallbackServer ?? false
          })
          return
        }
        if (event.type === 'device_code') {
          this.emitEvent({
            sessionId: this.sessionId,
            type: 'device_code',
            userCode: event.userCode,
            verificationUri: event.verificationUri,
            intervalSeconds: event.intervalSeconds,
            expiresInSeconds: event.expiresInSeconds
          })
          return
        }
        if (event.type === 'progress') {
          this.emitEvent({ sessionId: this.sessionId, type: 'progress', message: event.message })
        }
      }
    }
  }

  private waitForPrompt(
    promptType: 'text' | 'secret',
    message: string,
    placeholder?: string
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      this.pending = {
        kind: 'prompt',
        resolve: (value) => {
          if (!value?.trim()) {
            reject(new Error('Login cancelled'))
            return
          }
          resolve(value.trim())
        },
        reject
      }
      this.emitEvent({
        sessionId: this.sessionId,
        type: 'prompt',
        promptType,
        message,
        placeholder
      })
    })
  }

  /** `signal` withdraws the paste field when the flow ends some other way. */
  waitForCallbackUrl(signal?: AbortSignal): Promise<string> {
    return this.waitForManualCode('Paste the Google redirect URL', signal)
  }

  private waitForManualCode(message: string, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.abort.signal.aborted || signal?.aborted) {
        reject(new Error('Login cancelled'))
        return
      }
      const pending = { kind: 'manual_code' as const, resolve, reject }
      this.manualCodePending = pending
      // The flow withdraws the fallback prompt once the browser callback arrives.
      signal?.addEventListener(
        'abort',
        () => {
          if (this.manualCodePending !== pending) return
          this.manualCodePending = undefined
          reject(new Error('Manual code prompt withdrawn'))
        },
        { once: true }
      )
      this.emitEvent({ sessionId: this.sessionId, type: 'manual_code', message })
    })
  }

  private waitForSelect(prompt: {
    message: string
    options: ReadonlyArray<{ id: string; label: string; description?: string }>
  }): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
      this.pending = { kind: 'select', resolve, reject }
      this.emitEvent({
        sessionId: this.sessionId,
        type: 'select',
        message: prompt.message,
        options: [...prompt.options]
      })
    })
  }
}
