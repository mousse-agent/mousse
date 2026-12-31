import { useEffect, useRef, useState, type RefObject } from 'react'
import type { AppletReference } from '../../../shared/applets'
import { readAppletAppearance, subscribeAppletAppearance } from './appearance'
import { appletHeightKey, rememberAppletHeight, rememberedAppletHeight } from './appletHeights'
import type { AppletSight, AppletUiEvent } from '../../../shared/appletRuntime'
import { computerFailureKind } from '../../../shared/bridge/computerErrors'
import { parseQualifiedId } from '../../../shared/threadRef'
import type { AppletConversation } from './appletActions'
import { useComputersStore } from '../../lib/computers'
import { errorMessage } from '../../lib/errorText'

/**
 * Where a preview sits. In the transcript it scrolls with the chat and takes the height its page reports; in the side
 * panel it fills a fixed stage.
 */
export type AppletHost = 'transcript' | 'panel'

export interface AppletRuntimeOptions {
  host: AppletHost
  threadId: string | null
  profileId: string | null
  reference: AppletReference
  /** False while the preview element is not shown (the source view replaces it). */
  enabled: boolean
  /** Bumped to start the applet again. */
  restart: number
  /**
   * A bot of another computer's applet (`AppletConversation.bot`). It starts again when that computer goes offline or
   * comes back, so a copy shown read only never saves over newer state there.
   */
  bot?: AppletConversation['bot']
  /** Takes text the applet hands back right after a press in it. False: its chat could not take it. */
  onInput: (text: string) => boolean
}

/** Mounts begin this far before the card scrolls into view, so its page is usually ready when it arrives. */
const MOUNT_MARGIN = '200px 0px'

/**
 * Cards waiting for an applet slot (all three hold applets on screen). Each tries again when a slot may have come
 * free: a page of this window was unmounted, released or stopped, or a card left the screen.
 */
const slotWaiters = new Set<() => void>()
function slotMayBeFree() {
  for (const retry of [...slotWaiters]) retry()
}

/**
 * Starts the applet when its preview comes near the screen and returns the address of its page, which the preview
 * draws in a `<webview>` (`AppletFrame`). The page runs in its own process and session that the main process owns; the
 * window's own scrolling, clipping and layering place it, so nothing here follows geometry. A card out of sight tells
 * main, which may then release its page for a newer applet; a released card starts again when it comes back.
 */
export function useAppletRuntime(preview: RefObject<HTMLDivElement | null>, options: AppletRuntimeOptions) {
  const { host, threadId, profileId, reference, enabled, restart, bot, onInput } = options
  const takeInput = useRef(onInput)
  takeInput.current = onInput
  const botId = bot?.botId
  const messageId = bot?.messageId
  const botOffline = Boolean(bot?.offline)
  const threadNode = !botId && threadId ? parseQualifiedId(threadId)?.node : undefined
  const runtime = useRef<string | null>(null)
  const webview = useRef<HTMLWebViewElement | null>(null)
  const [src, setSrc] = useState<string | null>(null)
  // `preview`: the page itself failed to load or stopped, as opposed to an error the host set (`setError`).
  const [failure, setFailure] = useState<{ message: string; retry?: () => void; preview?: true } | null>(null)
  const [ready, setReady] = useState(false)
  // Shown from the copy kept here while the bot's computer is away: what changes in it is not saved.
  const [readOnly, setReadOnly] = useState(false)
  // In the transcript a card starts at the height this revision last measured; the side panel fills its stage.
  const heightKey = host === 'transcript' ? appletHeightKey(profileId, threadId, reference.revisionId) : null
  const [measured, setMeasured] = useState<{ key: string | null; height: number } | null>(null)
  const height = measured && measured.key === heightKey ? measured.height : heightKey ? rememberedAppletHeight(heightKey) : null
  const [inputRefused, setInputRefused] = useState(false)

  useEffect(() => {
    setInputRefused(false)
    setFailure(null)
  }, [profileId, threadId, reference.revisionId])

  useEffect(() => {
    if (!threadId || !preview.current || !enabled) return
    const node = preview.current
    const api = window.mousse.applets
    // A thread's transcript, or another conversation that shows applets (a bot's chat marks its own).
    const scroller = host === 'transcript' ? node.closest<HTMLElement>('.an-message-list, [data-applet-scroller]') : null
    let disposed = false
    let mounting = false
    let failed = false
    let canRetryLoad = false
    // The thread's computer came back while a mount was in flight: a retryable failure of that mount retries at once.
    let reconnectedWhileMounting = false
    let intersecting = false
    // On screen, not just near it: only a card out of sight may lose its page to a newer applet.
    let onScreen = false
    let told: AppletSight = 'shown'
    let appearance = readAppletAppearance()
    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    let sized = false
    setReady(false)
    setSrc(null)
    setReadOnly(false)
    setFailure(null)
    const drop = () => {
      runtime.current = null
      setSrc(null)
      setReady(false)
    }
    const remove = () => {
      const id = runtime.current
      drop()
      if (id) void api.unmount({ runtimeId: id }).then(slotMayBeFree, () => {})
    }
    const report = () => {
      const id = runtime.current
      const sight = !onScreen ? 'away' : document.visibilityState === 'visible' ? 'shown' : 'covered'
      if (!id || told === sight) return
      told = sight
      const sent = api.sight({ runtimeId: id, sight })
      if (sight === 'away') void sent.then(slotMayBeFree, () => {})
      else void sent.catch(() => {})
    }
    const retry = () => {
      slotWaiters.delete(retry)
      void start()
    }
    const retryLoad = () => {
      if (disposed || !canRetryLoad) return
      failed = false
      canRetryLoad = false
      setFailure(null)
      void start()
    }
    const start = async () => {
      if (disposed || failed || mounting || runtime.current || !intersecting) return
      mounting = true
      slotWaiters.delete(retry)
      reconnectedWhileMounting = false
      let busy = false
      try {
        const result = await api.mount({
          threadId,
          appletId: reference.appletId,
          revisionId: reference.revisionId,
          sourceHash: reference.sourceHash,
          appearance,
          host,
          ...(botId && messageId ? { bot: { botId, messageId } } : {})
        })
        if ('busy' in result) {
          // Every slot holds an applet on screen: wait quietly (the card stays in its loading state) for one.
          busy = true
          if (!disposed) slotWaiters.add(retry)
          return
        }
        if (disposed) {
          await api.unmount({ runtimeId: result.runtimeId }).catch(() => {})
          return
        }
        runtime.current = result.runtimeId
        told = 'shown'
        setReadOnly(Boolean(result.readOnly))
        setSrc(result.src)
        report()
      } catch (cause) {
        if (!disposed) {
          failed = true
          const kind = computerFailureKind(cause)
          canRetryLoad = kind === 'offline' || kind === 'connecting' || kind === 'busy' || kind === 'no_answer'
          let message = errorMessage(cause) ?? 'Unable to open applet.'
          if (kind === 'offline') {
            const name = (cause as { details?: { name?: unknown } }).details?.name
            message = typeof name === 'string'
              ? `Couldn't reach ${name} to load this applet.`
              : "Couldn't reach the applet's computer."
          }
          setFailure({ message, preview: true, ...(canRetryLoad ? { retry: retryLoad } : {}) })
        }
      } finally {
        mounting = false
      }
      // The connection may have come back while the failed request was still in flight.
      if (reconnectedWhileMounting) {
        reconnectedWhileMounting = false
        retryLoad()
      }
      // The card may have come back while a released page was still being replaced.
      if (!busy && !disposed && !runtime.current && intersecting) void start()
    }
    const unsubscribeComputer = threadNode ? useComputersStore.subscribe((state, previous) => {
      if (!state.byNode[threadNode]?.online || previous.byNode[threadNode]?.online) return
      if (mounting) reconnectedWhileMounting = true
      else retryLoad()
    }) : undefined
    const intersection = new IntersectionObserver(
      (entries) => {
        intersecting = entries.some((entry) => entry.isIntersecting)
        report()
        void start()
      },
      { root: scroller, rootMargin: MOUNT_MARGIN }
    )
    intersection.observe(node)
    const sight = new IntersectionObserver(
      (entries) => {
        onScreen = entries.some((entry) => entry.isIntersecting)
        report()
        if (onScreen) void start()
      },
      { root: scroller }
    )
    sight.observe(node)
    document.addEventListener('visibilitychange', report)
    const unsubscribeAppearance = subscribeAppletAppearance((value) => {
      appearance = value
      const id = runtime.current
      if (id) void api.appearance({ runtimeId: id, appearance: value }).catch(() => {})
    })
    const receive = (event: AppletUiEvent) => {
      if (event.type === 'released' || event.type === 'error') queueMicrotask(slotMayBeFree)
      if (event.runtimeId !== runtime.current) return
      if (event.type === 'released') {
        drop()
        // A card only near the screen waits until it is on it. Starting again here, it would take the slot of another
        // card near the screen, which would take the next one's: with more cards near than slots, without end.
        if (onScreen) void start()
        return
      }
      if (event.type === 'error') {
        failed = true
        setFailure({ message: event.message || 'Applet stopped.', preview: true })
        remove()
        return
      }
      if (event.type === 'resize' && Number.isFinite(event.height)) {
        const next = event.height!
        if (heightKey) rememberAppletHeight(heightKey, next)
        clearTimeout(resizeTimer)
        // The first report sizes the frame at once; later ones settle first so a burst moves it once.
        if (!sized) {
          sized = true
          setMeasured({ key: heightKey, height: next })
        } else
          resizeTimer = setTimeout(() => {
            if (!disposed) setMeasured({ key: heightKey, height: next })
          }, 80)
      }
      if (event.type === 'ready') setReady(true)
      // The browser already scrolled the conversation; its own wheel listeners (following the end) hear of it here.
      if (event.type === 'wheel' && Number.isFinite(event.deltaY) && event.deltaY)
        webview.current?.dispatchEvent(new WheelEvent('wheel', { deltaY: event.deltaY, deltaMode: 0, bubbles: true }))
      if (event.type === 'escape') webview.current?.blur()
      if (event.type === 'conversation-input' && typeof event.text === 'string')
        setInputRefused(!takeInput.current(event.text))
    }
    const unsubscribe = api.onEvent(receive)
    return () => {
      disposed = true
      slotWaiters.delete(retry)
      intersection.disconnect()
      sight.disconnect()
      document.removeEventListener('visibilitychange', report)
      unsubscribe()
      unsubscribeAppearance()
      unsubscribeComputer?.()
      clearTimeout(resizeTimer)
      const id = runtime.current
      runtime.current = null
      if (id) void api.unmount({ runtimeId: id }).then(slotMayBeFree, () => {})
      // The page is gone with its runtime; its webview goes too (another thread opened, Source replaced the preview).
      setSrc(null)
      setReady(false)
    }
  }, [
    host,
    threadId,
    threadNode,
    profileId,
    reference.appletId,
    reference.revisionId,
    reference.sourceHash,
    enabled,
    restart,
    botId,
    messageId,
    botOffline
  ])

  return {
    runtime, webview, src, ready, height, inputRefused, readOnly,
    error: failure?.message ?? null,
    retryLoad: failure?.retry,
    /** The error is the page's own: it belongs with the preview, and goes when the preview starts again. */
    previewFailed: failure?.preview === true,
    setError: (message: string | null) => setFailure(message ? { message } : null)
  }
}
