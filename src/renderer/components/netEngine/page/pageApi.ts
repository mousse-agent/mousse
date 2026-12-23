import { createContext, useContext } from 'react'
import type { NetEngineStatus } from '../../../../shared/netEngine/local'
import type { PlatformRequestMethod } from '../../../../shared/platform'

/** One request the page makes, as `platformRequest.request` takes it. */
export interface PageCall {
  method: PlatformRequestMethod
  params: Record<string, unknown>
}

/** Why a form's request didn't work, in words. `canSave`: the address can be saved all the same. */
export interface PageFailure {
  text: string
  canSave?: true
}

/** What the page's parts share: its requests, and moving around it. */
export interface PageApi {
  status?: NetEngineStatus
  /** This computer's own version, and "Linux". */
  current?: string
  platform: string
  busy: boolean
  /** Runs a request and reads everything again. Undefined when it failed: the page shows the error. */
  act: (method: PlatformRequestMethod, params: Record<string, unknown>) => Promise<unknown>
  /** The same, then says what changed, with Undo where going back is one request too. */
  change: (message: string, call: PageCall, undo?: PageCall) => Promise<boolean>
  /** Runs a request for a form that shows its own error: what went wrong, or undefined once it worked. */
  attempt: (call: PageCall) => Promise<PageFailure | undefined>
  /** Opens Add a device. */
  pair: () => void
  remove: (node: string) => void
  /** Settings → This computer, at one of its groups. */
  thisComputer: (anchor?: string) => void
  /** Reads everything again. */
  reload: () => void
}

const Context = createContext<PageApi | undefined>(undefined)
export const PageProvider = Context.Provider

export function usePage(): PageApi {
  const page = useContext(Context)
  if (!page) throw new Error('A part of the Devices page is outside it')
  return page
}
