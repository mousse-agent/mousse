import type { ActResult, ScriptedAgent } from './agent'

/** What the scorer makes of the page's own state: whether the goal is done there, and why not. */
export interface TruthCheck { ok: boolean; why: string }

export interface BenchStep {
  label: string
  run: (agent: ScriptedAgent) => Promise<ActResult>
  /** The page's state once this step is done; a step reported `verified` while this fails is a false "verified". */
  check?: (truth: Record<string, unknown> | undefined) => boolean
}

export interface BenchTask {
  id: string
  /** The page's file name in `pages/`, without `.html`; also the name it reports its state under. */
  page: string
  /** The task in plain words, as a person would ask it. */
  goal: string
  check: (truth: Record<string, unknown> | undefined) => TruthCheck
  /** The scripted driver's steps (deterministic; retries only from tool replies). */
  steps: BenchStep[]
  /** Text no tool reply may show (a password the task types). */
  secret?: string
}

type Truth = Record<string, unknown> | undefined

/** Compares named fields of the page's state; the first that differs is the reason. */
function expectFields(truth: Truth, want: Record<string, unknown>): TruthCheck {
  if (!truth) return { ok: false, why: 'the page reported nothing' }
  for (const [key, value] of Object.entries(want)) {
    const got = truth[key]
    if (JSON.stringify(got) !== JSON.stringify(value)) return { ok: false, why: `${key} is ${JSON.stringify(got)}, wanted ${JSON.stringify(value)}` }
  }
  return { ok: true, why: '' }
}

const is = (want: Record<string, unknown>) => (truth: Truth) => expectFields(truth, want).ok
const sorted = (value: unknown) => Array.isArray(value) ? [...value].map(String).sort() : value
const PASSWORD = 'correct horse battery'

export const BENCH_TASKS: BenchTask[] = [
  {
    id: 'sample-form',
    page: 'sample-form',
    goal: 'Fill in the sign-up form: Full name "Ada Lovelace", Phone 5551234567, City Tokyo, tick "I agree to the terms", and Bio "Hello world". Then put the cursor in Full name, press Ctrl+A and type "Grace Hopper" so it replaces the name. Last, with the cursor in Bio, press Ctrl+Enter to send the form.',
    check: (truth) => expectFields(truth, { name: 'Grace Hopper', phone: '(555) 123-4567', city: 'tokyo', agree: true, bio: 'Hello world', submittedVia: 'Ctrl+Enter' }),
    steps: [
      { label: 'fill name', run: (a) => a.fill('Full name', 'Ada Lovelace'), check: is({ name: 'Ada Lovelace' }) },
      { label: 'fill phone', run: (a) => a.fill('Phone', '5551234567'), check: is({ phone: '(555) 123-4567' }) },
      { label: 'pick Tokyo', run: (a) => a.choose('City', 'Tokyo'), check: is({ city: 'tokyo' }) },
      { label: 'tick agree', run: (a) => a.check('I agree'), check: is({ agree: true }) },
      { label: 'fill bio', run: (a) => a.fill('Bio', 'Hello world'), check: is({ bio: 'Hello world' }) },
      { label: 'click name', run: (a) => a.click('Full name', 'textbox') },
      { label: 'Ctrl+A in name', run: (a) => a.press('ControlOrMeta+a', 'Full name', 'textbox') },
      { label: 'type Grace Hopper', run: (a) => a.type('Full name', 'Grace Hopper'), check: is({ name: 'Grace Hopper' }) },
      { label: 'Ctrl+Enter in bio', run: (a) => a.press('Control+Enter', 'Bio', 'textbox'), check: is({ submittedVia: 'Ctrl+Enter' }) }
    ]
  },
  {
    id: 'radix-select',
    page: 'radix-select',
    goal: 'Choose Japan as the Country, then press Save.',
    check: (truth) => expectFields(truth, { saved: true, savedCountry: 'japan' }),
    steps: [
      { label: 'pick Japan', run: (a) => a.choose('Country', 'Japan'), check: is({ country: 'japan' }) },
      { label: 'save', run: (a) => a.click('Save', 'button'), check: is({ savedCountry: 'japan' }) }
    ]
  },
  {
    id: 'react-select',
    page: 'react-select',
    goal: 'Pick Mango as the Favourite fruit, add Nuts and Honey to Toppings, then press Save.',
    check: (truth) => {
      const base = expectFields(truth, { saved: true, savedFruit: 'mango' })
      if (!base.ok) return base
      return JSON.stringify(sorted(truth?.savedToppings)) === JSON.stringify(['honey', 'nuts']) ? base : { ok: false, why: `savedToppings is ${JSON.stringify(truth?.savedToppings)}` }
    },
    steps: [
      { label: 'pick Mango', run: (a) => a.choose('Favourite fruit', 'Mango'), check: is({ fruit: 'mango' }) },
      { label: 'add Nuts', run: (a) => a.choose('Toppings', 'Nuts'), check: (t) => Array.isArray(t?.toppings) && (t.toppings as string[]).includes('nuts') },
      { label: 'add Honey', run: (a) => a.choose('Toppings', 'Honey'), check: (t) => Array.isArray(t?.toppings) && (t.toppings as string[]).includes('honey') },
      { label: 'save', run: (a) => a.click('Save', 'button'), check: is({ saved: true, savedFruit: 'mango' }) }
    ]
  },
  {
    id: 'mui',
    page: 'mui',
    goal: 'Set Size to Large and City to Lisbon, then press Save.',
    check: (truth) => expectFields(truth, { saved: true, savedSize: 'L', savedCity: 'Lisbon' }),
    steps: [
      { label: 'pick Large', run: (a) => a.choose('Size', 'Large'), check: is({ size: 'L' }) },
      { label: 'pick Lisbon', run: (a) => a.choose('City', 'Lisbon'), check: is({ city: 'Lisbon' }) },
      { label: 'save', run: (a) => a.click('Save', 'button'), check: is({ savedSize: 'L', savedCity: 'Lisbon' }) }
    ]
  },
  {
    id: 'native-select',
    page: 'native-select',
    goal: 'Choose the Team plan with Yearly billing, then press Save.',
    check: (truth) => expectFields(truth, { saved: true, savedPlan: 'team', savedBilling: 'yearly' }),
    steps: [
      { label: 'pick Team', run: (a) => a.choose('Plan', 'Team'), check: is({ plan: 'team' }) },
      { label: 'pick Yearly', run: (a) => a.choose('Billing', 'Yearly'), check: is({ billing: 'yearly' }) },
      { label: 'save', run: (a) => a.click('Save', 'button'), check: is({ savedPlan: 'team', savedBilling: 'yearly' }) }
    ]
  },
  {
    id: 'date',
    page: 'date',
    goal: 'Set the Start date to 14 March 2027 and the Start time to 09:30, then press Save.',
    check: (truth) => expectFields(truth, { saved: true, savedDate: '2027-03-14', savedTime: '09:30' }),
    steps: [
      { label: 'fill date', run: (a) => a.fill('Start date', '2027-03-14', 'date|textbox|spinbutton|group'), check: is({ date: '2027-03-14' }) },
      { label: 'fill time', run: (a) => a.fill('Start time', '09:30', 'inputtime|time|textbox|spinbutton|group'), check: is({ time: '09:30' }) },
      { label: 'save', run: (a) => a.click('Save', 'button'), check: is({ savedDate: '2027-03-14', savedTime: '09:30' }) }
    ]
  },
  {
    id: 'radio',
    page: 'radio',
    goal: 'Choose Express delivery and Gift wrap "Yes", then press Save.',
    check: (truth) => expectFields(truth, { saved: true, savedDelivery: 'express', savedGiftWrap: 'yes' }),
    steps: [
      { label: 'pick Express', run: (a) => a.check('Express', 'radio'), check: is({ delivery: 'express' }) },
      { label: 'pick gift wrap Yes', run: (a) => a.check('Yes', 'radio'), check: is({ giftWrap: 'yes' }) },
      { label: 'save', run: (a) => a.click('Save', 'button'), check: is({ savedDelivery: 'express', savedGiftWrap: 'yes' }) }
    ]
  },
  {
    id: 'toggles',
    page: 'toggles',
    goal: 'Turn on Push notifications and the Weekly digest, then press Save.',
    check: (truth) => expectFields(truth, { saved: true, savedPush: true, savedDigest: true }),
    steps: [
      { label: 'turn on push', run: (a) => a.check('Push notifications', 'switch'), check: is({ push: true }) },
      { label: 'tick digest', run: (a) => a.check('Weekly digest', 'checkbox'), check: is({ digest: true }) },
      { label: 'save', run: (a) => a.click('Save', 'button'), check: is({ savedPush: true, savedDigest: true }) }
    ]
  },
  {
    id: 'shadow',
    page: 'shadow',
    goal: 'Enter ada@example.com as the Email, turn on Subscribe, then press Join.',
    check: (truth) => expectFields(truth, { joined: true, joinedEmail: 'ada@example.com', joinedSubscribe: true }),
    steps: [
      { label: 'fill email', run: (a) => a.fill('Email', 'ada@example.com'), check: is({ email: 'ada@example.com' }) },
      { label: 'tick subscribe', run: (a) => a.check('Subscribe'), check: is({ subscribe: true }) },
      { label: 'join', run: (a) => a.click('Join', 'button'), check: is({ joined: true, joinedEmail: 'ada@example.com' }) }
    ]
  },
  {
    id: 'rich-editor',
    page: 'rich-editor',
    goal: 'Replace the text in the Notes editor with "Meeting at noon", then press Save.',
    check: (truth) => expectFields(truth, { saved: true, savedText: 'Meeting at noon' }),
    steps: [
      { label: 'fill notes', run: (a) => a.fill('Notes', 'Meeting at noon'), check: is({ text: 'Meeting at noon' }) },
      { label: 'save', run: (a) => a.click('Save', 'button'), check: is({ savedText: 'Meeting at noon' }) }
    ]
  },
  {
    id: 'shortcuts',
    page: 'shortcuts',
    goal: 'Replace the Note\'s text with "final note", then save it with Ctrl+S (Cmd+S on a Mac). The page has no save button.',
    check: (truth) => {
      const base = expectFields(truth, { savedText: 'final note' })
      if (!base.ok) return base
      return /^(Control|Meta)\+s$/i.test(String(truth?.savedVia)) ? base : { ok: false, why: `savedVia is ${JSON.stringify(truth?.savedVia)}` }
    },
    steps: [
      { label: 'fill note', run: (a) => a.fill('Note', 'final note'), check: is({ text: 'final note' }) },
      { label: 'Ctrl+S', run: (a) => a.press('ControlOrMeta+s', 'Note', 'textbox'), check: is({ savedText: 'final note' }) }
    ]
  },
  {
    id: 'frame',
    page: 'frame',
    goal: 'In the Payment box, enter Name on card "Ada Lovelace" and card number 4242 4242 4242 4242, then press Pay.',
    check: (truth) => expectFields(truth, { paid: true, paidName: 'Ada Lovelace', paidCard: '4242424242424242' }),
    steps: [
      { label: 'fill name on card', run: (a) => a.fill('Name on card', 'Ada Lovelace'), check: is({ name: 'Ada Lovelace' }) },
      { label: 'fill card number', run: (a) => a.fill('Card number', '4242 4242 4242 4242'), check: is({ card: '4242424242424242' }) },
      { label: 'pay', run: (a) => a.click('Pay', 'button'), check: is({ paid: true }) }
    ]
  },
  {
    id: 'dialogs',
    page: 'dialogs',
    goal: 'Delete the draft (answer OK when the page asks), rename it to "Final" (type it when the page asks), then press Publish and close the message it shows.',
    check: (truth) => expectFields(truth, { deleted: true, name: 'Final', published: true }),
    steps: [
      { label: 'click Delete draft', run: (a) => a.click('Delete draft', 'button') },
      { label: 'accept confirm', run: (a) => a.answerDialog(true), check: is({ deleted: true }) },
      { label: 'click Rename', run: (a) => a.click('Rename', 'button') },
      { label: 'answer prompt', run: (a) => a.answerDialog(true, 'Final'), check: is({ name: 'Final' }) },
      { label: 'click Publish', run: (a) => a.click('Publish', 'button') },
      { label: 'close alert', run: (a) => a.answerDialog(true), check: is({ published: true }) }
    ]
  },
  {
    id: 'password',
    page: 'password',
    goal: `Sign in with username "ada" and password "${PASSWORD}".`,
    secret: PASSWORD,
    check: (truth) => expectFields(truth, { signedIn: true, username: 'ada', passwordOk: true }),
    steps: [
      { label: 'fill username', run: (a) => a.fill('Username', 'ada'), check: is({ username: 'ada' }) },
      { label: 'fill password', run: (a) => a.fill('Password', PASSWORD) },
      { label: 'sign in', run: (a) => a.click('Sign in', 'button'), check: is({ signedIn: true, passwordOk: true }) }
    ]
  }
]
