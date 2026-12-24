import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OWNER_BUSY_EXIT_CODE } from '../src/cli/mmsRuntime'
import { addKillMode, buildSystemdUnitContent, getSystemdUnitPath, systemdUnitRunsHome } from '../src/mms/startup/linuxSystemd'
import { MACOS_LABEL, buildLaunchAgentPlist, getLaunchAgentPath, launchdAgentRunsHome } from '../src/mms/startup/macos'
import { WINDOWS_TASK_NAME, buildSchtasksCreateArgs, buildWindowsTaskRunValue } from '../src/mms/startup/windows'

describe('windows startup generation', () => {
  it('builds schtasks create args with quoted cli path', () => {
    expect(buildWindowsTaskRunValue('C:\\Mousse\\mousse-cli.exe')).toBe(
      '"C:\\Mousse\\mousse-cli.exe" service run'
    )
    expect(buildSchtasksCreateArgs('C:\\Mousse\\mousse-cli.exe')).toEqual([
      '/Create',
      '/F',
      '/SC',
      'ONLOGON',
      '/TN',
      WINDOWS_TASK_NAME,
      '/TR',
      '"C:\\Mousse\\mousse-cli.exe" service run'
    ])
  })
})

describe('linux systemd startup generation', () => {
  const cliPath = '/usr/local/bin/mousse-cli'
  const homeDir = '/home/alice'

  it('builds a valid user unit file', () => {
    const content = buildSystemdUnitContent(cliPath, homeDir)
    expect(content).toContain('Description=Mousse Main Service')
    expect(content).toContain(`ExecStart=${cliPath} service run`)
    expect(content).toContain(`Restart=on-failure\nRestartPreventExitStatus=${OWNER_BUSY_EXIT_CODE}\n`)
    expect(content).toContain(`Environment=MOUSSE_HOME=${homeDir}`)
    expect(content).toContain('WantedBy=default.target')
  })

  it('adds the headless sandbox opt-out to the unit only when asked', () => {
    expect(buildSystemdUnitContent(cliPath, homeDir)).not.toContain('ELECTRON_DISABLE_SANDBOX')
    const content = buildSystemdUnitContent(cliPath, homeDir, { ELECTRON_DISABLE_SANDBOX: '1' })
    expect(content).toContain('Environment=ELECTRON_DISABLE_SANDBOX=1')
    expect(content.indexOf('Environment=ELECTRON_DISABLE_SANDBOX=1')).toBeLessThan(
      content.indexOf('[Install]')
    )
  })
})

describe('whether the installed unit runs a home', () => {
  let userHome: string
  beforeEach(() => {
    userHome = mkdtempSync(join(tmpdir(), 'systemd-unit-'))
  })
  afterEach(() => rmSync(userHome, { recursive: true, force: true }))

  const install = (content: string) => {
    const unit = getSystemdUnitPath(userHome)
    mkdirSync(dirname(unit), { recursive: true })
    writeFileSync(unit, content)
  }

  it.each([
    { row: 'the home it was installed for', installed: '/home/a/.mousse', asked: '/home/a/.mousse', runs: true },
    { row: 'the same home written another way', installed: '/home/a/.mousse/', asked: '/home/a/./.mousse', runs: true },
    { row: 'a home with a space (quoted in the unit)', installed: '/home/a/My Mousse', asked: '/home/a/My Mousse', runs: true },
    { row: 'another home', installed: '/home/a/.mousse', asked: '/tmp/mousse-test-home', runs: false }
  ])('$row → $runs', ({ installed, asked, runs }) => {
    install(buildSystemdUnitContent('/home/a/.local/bin/mousse-cli', installed))
    expect(systemdUnitRunsHome(asked, userHome)).toBe(runs)
  })

  it('no unit, or one without MOUSSE_HOME, runs no home', () => {
    expect(systemdUnitRunsHome('/home/a/.mousse', userHome)).toBe(false)
    install('[Service]\nExecStart=/usr/bin/true\n')
    expect(systemdUnitRunsHome('/home/a/.mousse', userHome)).toBe(false)
  })

  const unit = (appImage: boolean) => buildSystemdUnitContent('/home/a/.mousse/bin/mousse-cli', '/home/a/.mousse', {}, [], appImage)

  it('a unit from before gets the stop an AppImage needs, once and in [Service]', () => {
    install(unit(false).replace('Restart=', '# mine\nNice=5\nRestart='))
    addKillMode(userHome)
    addKillMode(userHome)
    const text = readFileSync(getSystemdUnitPath(userHome), 'utf8')
    expect(text).toContain('[Service]\nKillMode=process\nExecStart=/home/a/.mousse/bin/mousse-cli service run\n# mine\nNice=5\n')
    expect(text.match(/KillMode/gu)).toHaveLength(1)
  })

  it.each([
    { row: 'a KillMode of the person', text: unit(false).replace('Restart=', 'KillMode = mixed\nRestart=') },
    { row: 'a unit installed from an AppImage', text: unit(true) },
    { row: 'a file with no [Service]', text: '[Unit]\nDescription=x\n' }
  ])('$row stays as it is', ({ text }) => {
    install(text)
    addKillMode(userHome)
    expect(readFileSync(getSystemdUnitPath(userHome), 'utf8')).toBe(text)
  })
})

describe('macos startup generation', () => {
  const cliPath = '/opt/mousse/mousse-cli'
  const homeDir = '/Users/alice'

  it('builds a launchd plist with ProgramArguments and MOUSSE_HOME', () => {
    const plist = buildLaunchAgentPlist(cliPath, homeDir)
    expect(plist).toContain(`<string>${MACOS_LABEL}</string>`)
    expect(plist).toContain(`<string>${cliPath}</string>`)
    expect(plist).toContain('<string>service</string>')
    expect(plist).toContain('<string>run</string>')
    expect(plist).toContain('<key>RunAtLoad</key>')
    expect(plist).toContain('<key>SuccessfulExit</key>')
    expect(plist).toContain('<false/>')
    expect(plist).toContain('<key>MOUSSE_HOME</key>')
    expect(plist).toContain(`<string>${homeDir}</string>`)
  })

  it('runs Contents/MacOS/Mousse --cli directly for an app bundle instead of the unsigned shell shim', () => {
    const app = '/Applications/Mousse.app'
    const fromShim = buildLaunchAgentPlist(`${app}/Contents/Resources/mousse-cli`, homeDir, 'com.ryspa.mousse')
    const fromBin = buildLaunchAgentPlist(`${app}/Contents/MacOS/Mousse`, homeDir, 'com.ryspa.mousse')
    expect(fromShim).toBe(fromBin)
    expect(fromBin).toContain(`<string>${app}/Contents/MacOS/Mousse</string>`)
    expect(fromBin).toContain('<string>--cli</string>')
    expect(fromBin).toContain('<string>service</string>')
    expect(fromBin).toContain('<string>run</string>')
    expect(fromBin).not.toContain('Contents/Resources/mousse-cli')
  })

  it('escapes special XML characters in paths', () => {
    const plist = buildLaunchAgentPlist('/opt/mousse & co/cli', '/Users/alice<test>')
    expect(plist).toContain('<string>/opt/mousse &amp; co/cli</string>')
    expect(plist).toContain('<string>/Users/alice&lt;test&gt;</string>')
  })
})

describe('whether the installed macOS LaunchAgent runs a home', () => {
  let userHome: string
  beforeEach(() => {
    userHome = mkdtempSync(join(tmpdir(), 'launchd-agent-'))
  })
  afterEach(() => rmSync(userHome, { recursive: true, force: true }))

  const install = (content: string) => {
    const plist = getLaunchAgentPath(userHome)
    mkdirSync(dirname(plist), { recursive: true })
    writeFileSync(plist, content)
  }

  it.each([
    { row: 'the home it was installed for', installed: '/Users/a/.mousse', asked: '/Users/a/.mousse', runs: true },
    { row: 'the same home written another way', installed: '/Users/a/.mousse/', asked: '/Users/a/./.mousse', runs: true },
    { row: 'an XML-escaped home', installed: '/Users/a/My & .mousse', asked: '/Users/a/My & .mousse', runs: true },
    { row: 'another home', installed: '/Users/a/.mousse', asked: '/tmp/mousse-test-home', runs: false }
  ])('$row → $runs', ({ installed, asked, runs }) => {
    install(buildLaunchAgentPlist('/Applications/Mousse.app/Contents/MacOS/Mousse', installed, 'com.ryspa.mousse'))
    expect(launchdAgentRunsHome(asked, userHome)).toBe(runs)
  })

  it('an agent that names no home runs the default one', () => {
    install(buildLaunchAgentPlist('/Applications/Mousse.app/Contents/MacOS/Mousse', '/x').replace(/\s*<key>MOUSSE_HOME<\/key>\s*<string>\/x<\/string>/u, ''))
    expect(launchdAgentRunsHome(join(userHome, '.mousse'), userHome)).toBe(true)
    expect(launchdAgentRunsHome('/x', userHome)).toBe(false)
  })

  it('returns false when there is no plist, or it runs nothing', () => {
    expect(launchdAgentRunsHome('/Users/a/.mousse', userHome)).toBe(false)
    install('<plist version="1.0"><dict></dict></plist>')
    expect(launchdAgentRunsHome('/Users/a/.mousse', userHome)).toBe(false)
  })
})
