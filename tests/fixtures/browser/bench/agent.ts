/**
 * The scripted driver's view of a page: only what Mousse's browser tools reply, as text, exactly as a model reads it.
 * It keeps the ids the replies carry (session, tab, generation, observation, lease) and the last element list, and
 * decides every retry from a reply. It has no way to read the bench's page truth: nothing here is given the server.
 */

export interface ToolReply { text: string; isError: boolean }

/** Mousse's browser tools, as the model calls them (name and arguments in, reply text out). */
export interface BenchTools {
  call(name: string, args: Record<string, unknown>): Promise<ToolReply>
}

export interface CallRecord {
  tool: string
  args: Record<string, unknown>
  text: string
  isError: boolean
  bytes: number
  /** The act's outcome as the reply states it (verified, unverified, failed, blocked, unknown-effect). */
  outcome?: string
  ms: number
}

export interface SeenElement { ref: string; role?: string; name?: string; text?: string; value?: string; checked?: unknown; disabled?: boolean }

export interface ActResult { outcome: string | undefined; isError: boolean; message: string; text: string }

const lower = (value: unknown): string => (typeof value === 'string' ? value : '').toLowerCase()

/** The JSON a reply carries, when it is JSON (an error reply is plain text). */
export function parseReply(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}

export class ScriptedAgent {
  readonly calls: CallRecord[] = []
  sessionId?: string
  tabId?: string
  generation?: number
  observationId?: string
  controlLeaseId?: string
  elements: SeenElement[] = []
  /** The page's open dialog, as the last reply named it. */
  dialog?: unknown

  constructor(private readonly tools: BenchTools) {}

  async call(tool: string, args: Record<string, unknown>): Promise<ToolReply & { json?: Record<string, unknown> }> {
    const started = Date.now()
    const reply = await this.tools.call(tool, args)
    const json = parseReply(reply.text)
    const outcome = (json?.action as { outcome?: string } | undefined)?.outcome
    this.calls.push({ tool, args, text: reply.text, isError: reply.isError, bytes: Buffer.byteLength(reply.text), ...(outcome ? { outcome } : {}), ms: Date.now() - started })
    if (json) this.absorb(json)
    return { ...reply, json }
  }

  private absorb(json: Record<string, unknown>): void {
    const session = json.session as { id?: string; controlLeaseId?: string } | undefined
    if (session?.id) this.sessionId = session.id
    if (session?.controlLeaseId) this.controlLeaseId = session.controlLeaseId
    if (typeof json.controlLeaseId === 'string') this.controlLeaseId = json.controlLeaseId
    const action = json.action as { observation?: Record<string, unknown> } | undefined
    for (const observation of [json.observation as Record<string, unknown> | undefined, action?.observation]) {
      if (!observation) continue
      if (typeof observation.sessionId === 'string') this.sessionId = observation.sessionId
      if (typeof observation.tabId === 'string') this.tabId = observation.tabId
      if (typeof observation.generation === 'number') this.generation = observation.generation
      if (typeof observation.observationId === 'string') this.observationId = observation.observationId
      if (Array.isArray(observation.elements)) this.elements = observation.elements as SeenElement[]
      this.dialog = observation.dialog
    }
    // browser_find: matches under a new observation id, on the same generation.
    if (Array.isArray(json.matches) && typeof json.observationId === 'string') {
      this.observationId = json.observationId
      if (typeof json.generation === 'number') this.generation = json.generation
      const known = new Map(this.elements.map((element) => [element.ref, element]))
      for (const match of json.matches as SeenElement[]) known.set(match.ref, match)
      this.elements = [...known.values()]
    }
  }

  open(url: string) { return this.call('browser_open', { url }) }

  observe() { return this.call('browser_observe', { sessionId: this.sessionId, ...(this.tabId ? { tabId: this.tabId } : {}) }) }

  /** The first element of the last reading whose role matches and whose name (or text) contains `name`. */
  seen(name: string, role?: string): SeenElement | undefined {
    const want = name.toLowerCase()
    const roles = role ? role.toLowerCase().split('|') : undefined
    const fits = (element: SeenElement) => !roles || roles.includes(lower(element.role))
    return this.elements.find((element) => fits(element) && lower(element.name) === want)
      ?? this.elements.find((element) => fits(element) && lower(element.name).includes(want))
      ?? this.elements.find((element) => fits(element) && lower(element.text).includes(want))
  }

  /** Finds an element as an agent would: the last reading, then a fresh one, then browser_find. */
  async locate(name: string, role?: string): Promise<SeenElement | undefined> {
    let found = this.seen(name, role)
    if (found) return found
    await this.observe()
    found = this.seen(name, role)
    if (found) return found
    await this.call('browser_find', { sessionId: this.sessionId, tabId: this.tabId, query: name, ...(role && !role.includes('|') ? { role } : {}) })
    return this.seen(name, role)
  }

  async act(action: Record<string, unknown>): Promise<ActResult> {
    const reply = await this.call('browser_act', {
      sessionId: this.sessionId, tabId: this.tabId, generation: this.generation, observationId: this.observationId,
      controlLeaseId: this.controlLeaseId, action
    })
    const act = reply.json?.action as { outcome?: string; message?: string } | undefined
    return { outcome: act?.outcome ?? (reply.isError ? 'error' : undefined), isError: reply.isError, message: act?.message ?? (reply.json ? '' : reply.text), text: reply.text }
  }

  /** Acts on a named element; a missing element is a failed step, not a guess. */
  async on(name: string, role: string | undefined, action: Record<string, unknown>): Promise<ActResult> {
    const element = await this.locate(name, role)
    if (!element) return { outcome: 'missing', isError: true, message: `no element named ${name}`, text: '' }
    const result = await this.act({ ...action, target: { kind: 'ref', ref: element.ref } })
    if (!result.isError) return result
    // A reply that calls the ref stale, or its box still moving: read the page again and try once more on the same name.
    if (/stale|not stable/i.test(result.text)) {
      await this.observe()
      const again = this.seen(name, role)
      return again ? this.act({ ...action, target: { kind: 'ref', ref: again.ref } }) : result
    }
    // A reply that says something lies over it (an open list or menu): press Escape and try once more.
    if (/intercepted|covered|overlay/i.test(result.text) && action.type === 'click') {
      await this.act({ type: 'key', key: 'Escape' })
      await this.observe()
      const again = this.seen(name, role)
      return again ? this.act({ ...action, target: { kind: 'ref', ref: again.ref } }) : result
    }
    return result
  }

  click(name: string, role?: string) { return this.on(name, role, { type: 'click' }) }

  /** Fills a field. A refused fill is tried once more the way a person would: click, select all, type. */
  async fill(name: string, text: string, role = 'textbox|searchbox|combobox|spinbutton'): Promise<ActResult> {
    const first = await this.on(name, role, { type: 'fill', text })
    if (!first.isError) return first
    await this.on(name, role, { type: 'click' })
    await this.on(name, role, { type: 'key', key: 'ControlOrMeta+a' })
    return this.on(name, role, { type: 'type', text })
  }

  /**
   * Picks an option of a dropdown: `select` first (one call), and when the reply refuses it, open the list with a click
   * and click the option, or type its name and press Enter when the list shows no such option.
   */
  async choose(field: string, option: string, role = 'combobox|listbox|button'): Promise<ActResult> {
    const first = await this.on(field, role, { type: 'select', values: [option] })
    if (!first.isError) return first
    await this.on(field, role, { type: 'click' })
    await this.observe()
    if (this.seen(option, 'option|menuitem|menuitemradio')) return this.on(option, 'option|menuitem|menuitemradio', { type: 'click' })
    const typed = await this.on(field, role, { type: 'type', text: option })
    if (typed.isError) return typed
    await this.observe()
    if (this.seen(option, 'option')) return this.on(option, 'option', { type: 'click' })
    return this.act({ type: 'key', key: 'Enter' })
  }

  /** Ticks a checkbox or radio; a refused check is retried as a click on the same name. */
  async check(name: string, role = 'checkbox|radio|switch'): Promise<ActResult> {
    const first = await this.on(name, role, { type: 'check', checked: true })
    if (!first.isError) return first
    const clicked = await this.on(name, role, { type: 'click' })
    if (!clicked.isError) return clicked
    // Its own box refused: click its label's text, as a person would.
    return this.on(name, 'StaticText|LabelText', { type: 'click' })
  }

  press(key: string, field?: string, role?: string): Promise<ActResult> {
    return field ? this.on(field, role, { type: 'key', key }) : this.act({ type: 'key', key })
  }

  type(name: string, text: string, role = 'textbox|searchbox|combobox') { return this.on(name, role, { type: 'type', text }) }

  answerDialog(accept: boolean, promptText?: string) {
    return this.act({ type: 'dialog', accept, ...(promptText === undefined ? {} : { promptText }) })
  }
}
