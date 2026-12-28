import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { pickGroupCalendarClient } from '../../../src/cli/groupCalendarClientPicker'

const dialog = vi.hoisted(() => ({ showOpenDialog: vi.fn(), showMessageBox: vi.fn() }))
vi.mock('electron', () => ({ dialog }))
vi.mock('../../../src/cli/cliLaunch', () => ({ isElectronMainProcess: () => true }))

let root: string
let file: string
beforeEach(() => {
  vi.resetAllMocks()
  root = mkdtempSync(join(tmpdir(), 'calendar-picker-'))
  file = join(root, 'fixture.json')
  writeFileSync(file, '{"synthetic":true}')
  dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] })
  dialog.showMessageBox.mockResolvedValue({ response: 1 })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('returns only the selected contents after explicit dedicated project confirmation', async () => {
  await expect(pickGroupCalendarClient(new AbortController().signal)).resolves.toBe('{"synthetic":true}')
  expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ defaultId: 0, cancelId: 0 }))
})

it('discards a cancelled selection and a confirmation after the owner changes', async () => {
  const controller = new AbortController()
  dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [file] })
  expect(await pickGroupCalendarClient(controller.signal)).toBeUndefined()
  expect(dialog.showMessageBox).not.toHaveBeenCalled()
  dialog.showMessageBox.mockResolvedValueOnce({ response: 0 })
  expect(await pickGroupCalendarClient(controller.signal)).toBeUndefined()
  dialog.showMessageBox.mockImplementationOnce(async () => {
    controller.abort()
    return { response: 1 }
  })
  expect(await pickGroupCalendarClient(controller.signal)).toBeUndefined()
})

it('rejects oversized files and hides errors from the native picker', async () => {
  writeFileSync(file, 'x'.repeat(65537))
  expect(await pickGroupCalendarClient(new AbortController().signal)).toBeUndefined()
  dialog.showOpenDialog.mockRejectedValueOnce(new Error(file))
  expect(await pickGroupCalendarClient(new AbortController().signal)).toBeUndefined()
})
