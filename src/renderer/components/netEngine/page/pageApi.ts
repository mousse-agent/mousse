import { createContext, useContext } from 'react'
import type { NetEngineStatus } from '../../../../shared/netEngine/local'
import type { AccessChange, AccessView } from '../../../../shared/access'
import type { PlatformRequestMethod } from '../../../../shared/platform'
import type { DeviceView } from './deviceView'
import { wayCall } from './wayCalls'
import { HERE, type Place } from './place'

/** One request the page makes, as `platformRequest.request` takes it. */
export interface PageCall {
  method: PlatformRequestMethod
  params: Record<string, unknown>
}

/** What the page's parts share: its requests, and moving around it. */
export interface PageApi {
  /** The computer whose page this is. */
  place: Place
  /** This computer's networking, with the addresses it knows; none on another computer's page. */
  status?: NetEngineStatus
  /** What each device may do there; undefined until it was read. */
  access?: AccessView
  /**
   * Whether the page can make this request: a control whose request it can't make isn't drawn. On this computer's own
   * page it can make them all.
   */
  can: (method: PlatformRequestMethod) => boolean
  /** That computer's own version, and "Linux". */
  current?: string
  platform: string
  busy: boolean
  /** Runs a request and reads everything again. Undefined when it failed: the page shows the error. */
  act: (method: PlatformRequestMethod, params: Record<string, unknown>) => Promise<unknown>
  /** The same, then says what changed (nothing, when `message` finds none), with Undo where going back is one request too. */
  change: (message: string | ((answer: unknown) => string | undefined), call: PageCall, undo?: PageCall) => Promise<boolean>
  /** Shows `words` as the page's error, or none for `''`. */
  fail: (words: string) => void
  /** Runs a request for a form that shows its own error: the error's words, or undefined once it worked. */
  attempt: (call: PageCall) => Promise<string | undefined>
  /** Opens Add a device, where one can be added. */
  pair?: () => void
  remove: (node: string) => void
  /**
   * On another computer's page: asks first when `change` ends what this computer may do there. What to send with the
   * change, or undefined when the person doesn't want it after all. `ends`: what else the change stops, in words.
   */
  sure?: (change: AccessChange, ends?: string) => Promise<{ confirmed?: true } | undefined>
  /** Settings → This computer, at one of its groups. */
  thisComputer?: (anchor?: string) => void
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

/** The same for a part that is used outside the page too: there it is this computer's. */
export const usePlace = (): Place => useContext(Context)?.place ?? HERE

/** Whether the one thing a stopped link needs can be done from this page. */
export function canFix(page: PageApi, view: DeviceView): boolean {
  switch (view.fix?.action) {
    case undefined:
      return false
    case 'pair':
      return !!page.pair
    case 'remove':
      return view.removable
    case 'connect':
      return page.can('bridge.connect')
    default:
      return !!wayCall(page, view, 'retry')
  }
}
