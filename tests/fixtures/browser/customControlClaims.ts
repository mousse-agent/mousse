import { expect } from 'vitest'
import type { ControlStep, ControlStepName } from './customControls'

/**
 * What both browsers must show after `tickCustomControls`: each claim with its check, run by
 * `platformBrowserWorker.customControls.test.ts` (Mousse's own Chrome) and `attachedFormFixes-electron.test.ts` (the sidebar).
 */
export const CUSTOM_CONTROL_CLAIMS: Array<[string, (steps: Record<ControlStepName, ControlStep>) => void]> = [
  ['lists an input laid invisible over its box as a visible control, and ticks it where it lies', (steps) => {
    for (const [step, field] of [['overlayCheckbox', 'terms'], ['overlaySwitch', 'dark']] as const) {
      expect(steps[step].listed, step).toMatchObject({ visible: true })
      expect(steps[step].listed?.states, step).not.toContain('hidden')
      expect(steps[step].code, step).toBeNull()
      expect(steps[step].outcome, step).toBe('verified')
      expect(steps[step].state[field], step).toBe('on')
    }
    expect(steps.overlayRadio.outcome).toBe('verified')
    expect(steps.overlayRadio.state.plan).toBe('pro')
  }],
  ['ticks and unticks a 1px input by clicking its label, wrapping or named by for=', (steps) => {
    expect(steps.wrappedLabel.code).toBeNull()
    expect(steps.wrappedLabel.outcome).toBe('verified')
    expect(steps.wrappedLabel.state.updates).toBe('on')
    expect(steps.forLabel.outcome).toBe('verified')
    expect(steps.forLabel.state.sms).toBe('on')
    expect(steps.untickForLabel.outcome).toBe('verified')
    expect(steps.untickForLabel.state.sms).toBe('off')
    // A plain click goes to the label too: the box toggles off.
    expect(steps.clickWrappedLabel.code).toBeNull()
    expect(steps.clickWrappedLabel.state.updates).toBe('off')
  }],
  ['uploads to a 1px file input behind a styled label', (steps) => {
    expect(steps.fileBehindLabel.code, steps.fileBehindLabel.message ?? '').toBeNull()
    expect(steps.fileBehindLabel.state.avatar).toBe('avatar.txt')
  }],
  ['refuses staged uploads to a disabled file input, including inside a disabled fieldset', (steps) => {
    for (const field of ['disabledFile', 'fieldsetFile'] as const) {
      expect(steps[field].ok, field).toBe(false)
      expect(steps[field].code, field).toBe('not_actionable')
      expect(steps[field].message, field).toMatch(/disabled/i)
      expect(steps[field].state[field], field).toBe('none')
    }
  }],
  ['refuses to toggle a clipped input through a fully transparent label', (steps) => {
    expect(steps.invisibleLabel).toMatchObject({ ok: false, code: 'not_actionable' })
    expect(steps.invisibleLabel.state.invisibleLabel).toBe('off')
  }],
  ['still refuses a disabled, covered, hidden or unlabelled 1px control, and leaves it unticked', (steps) => {
    expect(steps.disabled).toMatchObject({ ok: false, code: 'not_actionable', message: expect.stringMatching(/disabled/i) })
    expect(steps.covered).toMatchObject({ ok: false, code: 'not_actionable', message: expect.stringMatching(/intercepted/i) })
    // A `visibility: hidden` box is not in the page's reading at all, or is refused as hidden.
    if (steps.invisible.code !== 'not_listed') expect(steps.invisible).toMatchObject({ ok: false, message: expect.stringMatching(/hidden/i) })
    expect(steps.unlabelled).toMatchObject({ ok: false, code: 'not_actionable', message: expect.stringMatching(/no visible label/i) })
    const last = steps.unlabelled.state
    for (const field of ['locked', 'covered', 'ghost', 'tiny']) expect(last[field], field).toBe('off')
  }],
  ['scrolls an ordinary file input into view before uploading to it', (steps) => {
    const ordinary = steps.ordinaryFile
    expect(ordinary.listed?.visible).toBe(false)
    expect(ordinary.scrollY.after).toBeGreaterThan(ordinary.scrollY.before)
    expect(ordinary.ok, ordinary.message ?? '').toBe(true)
    expect(ordinary.state.ordinaryFile).toBe('avatar.txt')
  }],
  ['scrolls to a covered ordinary file input and refuses the upload', (steps) => {
    const covered = steps.coveredFile
    expect(covered.listed?.visible).toBe(false)
    expect(covered).toMatchObject({ ok: false, code: 'not_actionable', message: expect.stringMatching(/intercepted/i) })
    expect(covered.scrollY.after).toBeGreaterThan(covered.scrollY.before)
    expect(covered.state.coveredFile).toBe('none')
  }]
]
