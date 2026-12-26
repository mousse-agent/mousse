import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'
import { OFF_THE_DESKTOP } from '../support/offTheDesktop'

it('renders the bound profile footer and its two-column popover: stale replies, switching, row actions, account states and narrow layout', async () => {
  const temporaryRoot = realpathSync(tmpdir())
  const directory = realpathSync(mkdtempSync(join(temporaryRoot, 'mousse-profile-footer-')))
  let child: ChildProcess | undefined, exited: Promise<number | null> | undefined
  try {
    await build({ entryPoints: [resolve('tests/fixtures/profile-footer/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff2': 'file' }, define: { 'process.env.NODE_ENV': '"development"', __MOUSSE_GROUPS_PREVIEW__: 'true' } })
    await build({ entryPoints: [resolve('tests/fixtures/profile-footer/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['electron'] })
    writeFileSync(join(directory, 'index.html'), '<!doctype html><meta charset="utf-8"><style>:root{--text-primary:#eee;--text-secondary:#aaa;--accent:#a99;--border:#333;--bg-secondary:#222;--titlebar-height:40px}body{margin:0;background:#111}#root{width:260px}.app{width:260px;height:600px}</style><link rel="stylesheet" href="entry.css"><div id="root"></div><script src="entry.js"></script>')
    const env = { ...process.env, MOUSSE_PROFILE_FOOTER_DIRECTORY: directory }; delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-10000) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-10000) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const report = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8'))
    expect(report.loading).toMatchObject({ loading: true, profile: 'prf_alpha', errors: [] })
    expect(report.first).toMatchObject({ name: 'Adithya', profile: 'prf_alpha', errors: [] })
    expect(report.afterLate).toMatchObject({ name: 'Studio', profile: 'prf_beta', errors: [] })
    expect(report.switched).toMatchObject({ name: 'Studio', profile: 'prf_beta', errors: [] })
    expect(report.switched.avatar).toMatch(/^data:image\/svg\+xml/)
    expect(report.binds).toEqual(['prf_beta'])
    // Rename from the row menu targets the displayed profile, and the default profile cannot be archived.
    expect(report.defaultActions).toEqual(['Rename', 'Colour'])
    expect(report.renameDialog).toMatchObject({ title: 'Edit profile', value: 'Adithya', maxLength: 64, submit: 'Save profile name', submitDisabled: true, archive: false, focus: 'Profile name' })
    expect(report.updates).toEqual([{ id: 'prf_alpha', displayName: 'Adithya local' }])
    // The fixture has no chats and no bots, so Recent stays hidden.
    expect(report.headings.map((heading: any) => heading.text)).toEqual(['Bots', 'Groups'])
    for (const heading of report.headings) expect(heading).toMatchObject({ transform: 'none', spacing: 'normal' })
    expect(report.fonts.ui).toMatch(/^Geist,/)
    expect(report.fonts.code).toMatch(/^"Geist Mono",/)
    expect(report.fonts.terminal).toMatch(/^['"]Geist Mono['"],/)
    expect(report.fonts.faces).toHaveLength(4)
    for (const face of report.fonts.faces) expect(face).toMatchObject({ status: 'loaded', weight: '100 900' })

    // Networking without Mousse ID shows only the profiles column and never asks for account state.
    expect(report.noAccountRequests).toEqual([])
    expect(report.single.requests).toEqual([])
    expect(report.single.menu).toMatchObject({ role: 'menu', label: 'Profiles', wide: false, heading: 'Profiles', identity: null, rows: ['New profile'], kebabs: ['Adithya profile actions'] })
    // The menu is as wide as the trigger, so it stays inside the sidebar.
    expect(report.single.menu.box.width).toBe(report.single.menu.trigger.width)
    expect(report.single.menu.box.left).toBe(report.single.menu.trigger.left)
    expect(report.single.menu.columns.map((column: any) => column.label)).toEqual(['Profiles'])
    expect(report.single.menu.profiles).toEqual([expect.objectContaining({ name: 'Adithya', checked: 'true', check: true, dotSize: 12 })])
    expect(report.single.actions).toEqual(['Rename', 'Colour'])

    // Signed in to Mousse ID: account above profiles in this 260px sidebar, with the plan.
    const { menu } = report.signedIn
    expect(menu).toMatchObject({ role: 'menu', label: 'Account and profiles', wide: true, heading: 'Profiles', rows: ['Manage in dashboard', 'Account settings', 'Sign out', 'New profile'] })
    expect(menu.box.width).toBe(menu.trigger.width)
    expect(menu.columns.map((column: any) => column.label)).toEqual(['Account', 'Profiles'])
    expect(menu.columns[0].box.left).toBe(menu.columns[1].box.left)
    expect(menu.columns[0].box.top).toBeLessThan(menu.columns[1].box.top)
    // The email is never in the clear: scrambled and blurred until clicked, as provider account emails are.
    // With no profile read yet, the account shows the default swirl.
    expect(menu.identity).toMatchObject({ name: 'Mousse ID', email: expect.stringContaining('Plus'), avatar: 52, emptyAvatar: false, hiddenEmail: 'Show email', picture: expect.stringMatching(/^data:image\/svg\+xml/) })
    expect(menu.identity.shownText).not.toContain('ada.lovelace@example.com')
    expect(menu.profiles.map((row: any) => [row.name, row.checked, row.check])).toEqual([['Adithya', 'true', true], ['Studio', 'false', false], ['Design', 'false', false]])
    expect(menu.kebabs).toEqual(['Adithya profile actions', 'Studio profile actions', 'Design profile actions'])
    expect(new Set(menu.profiles.map((row: any) => row.dot)).size).toBe(3)
    expect(report.signedIn.requests).toEqual(expect.arrayContaining(['netEngine.status']))
    expect(report.signedIn.requests).not.toContain('net.plus.status')
    expect(report.signedIn.trigger).toBe('Mousse ID, Mousse profile: Adithya')

    // Arrow keys run column by column and wrap, Right Arrow opens a row's actions, Esc closes one layer at a time.
    expect(report.keyboard.walk).toEqual(['Manage in dashboard', 'Account settings', 'Sign out', 'Adithya', 'Studio', 'Design', 'New profile', 'New profile', 'Manage in dashboard', 'New profile'])
    expect(report.keyboard.submenu).toBe('Rename')
    expect(report.keyboard.afterFirstEscape).toEqual({ menuOpen: true, focus: 'Studio profile actions' })
    expect(report.keyboard.afterSecondEscape).toEqual({ menuOpen: false, trigger: true })
    expect(report.keyboard.kebabTabbable).toBe(true)

    // Row menu actions: Colour, validation, Archive (in one click), New profile, archiving the current profile.
    const actions = report.actions
    expect(actions.studioActions).toEqual(['Rename', 'Colour', 'Archive'])
    expect(actions.colourDialog).toMatchObject({ value: 'Studio', swatches: 8, selected: 'Violet', focus: 'Violet', archive: true, submitDisabled: true })
    expect(actions.colourUpdates).toEqual([{ id: 'prf_beta', displayName: 'Studio', color: '#2f7a6a' }])
    expect(actions.recoloured).toEqual(['rgb(77, 96, 136)', 'rgb(47, 122, 106)', 'rgb(47, 122, 106)'])
    expect(actions.afterDialogArchive).toEqual({ archives: ['prf_gamma'] })
    expect(actions.afterRowArchive).toMatchObject({ archives: ['prf_gamma', 'prf_beta'], rows: ['Adithya'] })
    expect(actions.createDialog).toMatchObject({ title: 'New profile', value: '', submit: 'Create profile', submitDisabled: true, archive: false, selected: 'Violet' })
    expect(actions.created).toEqual({ creates: [{ displayName: 'Docs', color: '#604880' }], binds: ['prf_new1'] })
    expect(actions.docsActions).toEqual(['Rename', 'Colour', 'Archive'])
    expect(actions.archivedCurrent).toEqual({ binds: ['prf_new1', 'prf_alpha'], archives: ['prf_gamma', 'prf_beta', 'prf_new1'] })
    expect(actions.errors).toEqual([])

    // Signed out: a sign-in row and the empty avatar, no Sign out.
    expect(report.signedOut.menu).toMatchObject({ wide: true, rows: ['Sign in with Mousse ID', 'Account settings', 'New profile'] })
    expect(report.signedOut.menu.identity).toEqual({ avatar: 52, emptyAvatar: true })
    expect(report.signedOut.trigger).toBe('Sign in, Mousse profile: Adithya')

    // A narrow window keeps the menu at the trigger's width with the columns stacked, account first.
    const narrow = report.narrow
    // Windows can round the window's frame at the display's scale and measure 501px (#3213).
    expect(Math.abs(narrow.viewport - 500)).toBeLessThanOrEqual(1)
    expect(narrow.menu.box.width).toBe(narrow.menu.trigger.width)
    expect(narrow.menu.columns[0].box.left).toBe(narrow.menu.columns[1].box.left)
    expect(narrow.menu.columns[0].box.top).toBeLessThan(narrow.menu.columns[1].box.top)
    expect(narrow.menu.columns.map((column: any) => column.label)).toEqual(['Account', 'Profiles'])
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited?.catch(() => undefined) }
    if (dirname(directory) !== temporaryRoot || !basename(directory).startsWith('mousse-profile-footer-')) throw new Error('Refusing cleanup outside the owned profile footer fixture directory')
    rmSync(directory, { recursive: true, force: true })
  }
}, 60000)
