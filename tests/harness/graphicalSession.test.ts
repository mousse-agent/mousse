/**
 * Linux: agents and MCP servers start on the desktop session's current display, read from the
 * systemd user manager, not on the variables Mousse's service inherited when it started (none, when
 * it started at boot; a dead X authority file after a logout and login).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import {
  applyGraphicalSession,
  desktopVariables,
  graphicalSessionOf,
  parseManagerEnvironment,
  readGraphicalSession,
  type GraphicalSession
} from '../../src/mms/harness/graphicalSession'
import type { TurnSpec } from '../../src/mms/harness/gateway'
import type { ProviderAdapter } from '../../src/mms/harness/adapter'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { adapterDriver, testHarness, withBuiltInAgents } from '../../src/mms/run/testkit/harness'
import { OwnedStdioClientTransport } from '../../src/mms/integrations/mcp/ownedStdioTransport'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** As `systemctl --user show-environment` printed it on KDE Plasma 6.6 Wayland (Ubuntu 26.04). */
const PLASMA_WAYLAND = [
  'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus',
  'DISPLAY=:0',
  'HOME=/home/user',
  'WAYLAND_DISPLAY=wayland-0',
  'XAUTHORITY=/run/user/1000/xauth_kepbpE',
  'XDG_CURRENT_DESKTOP=KDE',
  'XDG_RUNTIME_DIR=/run/user/1000',
  'XDG_SESSION_DESKTOP=KDE',
  'XDG_SESSION_TYPE=wayland',
  ''
].join('\n')

const session = (lines: string[]): GraphicalSession | undefined => graphicalSessionOf(parseManagerEnvironment(lines.join('\n')))

describe('reading the user manager', () => {
  it('reads NAME=value lines, decodes $\'…\' quoting and skips what it cannot read', () => {
    expect(parseManagerEnvironment(["XAUTHORITY=$'/tmp/a b\\x41'", 'PLAIN=x=y', "BROKEN=$'unterminated", 'not a line', ''].join('\n')))
      .toEqual({ XAUTHORITY: '/tmp/a bA', PLAIN: 'x=y' })
  })

  it('the session holds the display and desktop variables, and nothing else', () => {
    expect(session(PLASMA_WAYLAND.split('\n'))).toEqual({
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      XAUTHORITY: '/run/user/1000/xauth_kepbpE',
      XDG_CURRENT_DESKTOP: 'KDE',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_SESSION_DESKTOP: 'KDE',
      XDG_SESSION_TYPE: 'wayland'
    })
  })

  it('a manager without a display has no session (before the desktop starts, or after logout)', () => {
    expect(session(['DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus', 'XDG_RUNTIME_DIR=/run/user/1000'])).toBeUndefined()
  })

  it('off Linux, or when systemctl fails, there is no session', async () => {
    expect(await readGraphicalSession({ platform: 'darwin', read: async () => PLASMA_WAYLAND })).toBeUndefined()
    expect(await readGraphicalSession({ platform: 'linux', read: async () => { throw new Error('Failed to connect to bus') } })).toBeUndefined()
    expect(await readGraphicalSession({ platform: 'linux', read: async () => PLASMA_WAYLAND })).toMatchObject({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })
  })
})

describe('bringing an environment to the session', () => {
  const plasma = session(PLASMA_WAYLAND.split('\n'))!
  // Inputs: the service's environment (none of the display set / an earlier session's / the same /
  // a terminal's), and the manager's session (Wayland with Xwayland / X11 only / none).
  const rows: Array<{ name: string; env: NodeJS.ProcessEnv; session: GraphicalSession | undefined; expected: NodeJS.ProcessEnv }> = [
    {
      name: 'a service started before the desktop gets the whole display',
      env: { HOME: '/home/user' },
      session: plasma,
      expected: {
        HOME: '/home/user', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XAUTHORITY: '/run/user/1000/xauth_kepbpE',
        XDG_CURRENT_DESKTOP: 'KDE', XDG_SESSION_DESKTOP: 'KDE', XDG_SESSION_TYPE: 'wayland', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        XDG_RUNTIME_DIR: '/run/user/1000'
      }
    },
    {
      name: "an earlier session's X authority file is replaced by the new one",
      env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XAUTHORITY: '/run/user/1000/xauth_OLDOLD', XDG_CURRENT_DESKTOP: 'KDE', XDG_SESSION_DESKTOP: 'KDE', XDG_SESSION_TYPE: 'wayland' },
      session: plasma,
      expected: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XAUTHORITY: '/run/user/1000/xauth_kepbpE', XDG_CURRENT_DESKTOP: 'KDE', XDG_SESSION_DESKTOP: 'KDE', XDG_SESSION_TYPE: 'wayland', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', XDG_RUNTIME_DIR: '/run/user/1000' }
    },
    {
      name: 'an earlier Wayland session\'s socket goes when the new session is X11 only, and so does its X authority',
      env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XAUTHORITY: '/run/user/1000/xauth_OLDOLD', XDG_SESSION_TYPE: 'wayland' },
      session: { DISPLAY: ':1', XDG_SESSION_TYPE: 'x11' },
      expected: { DISPLAY: ':1', XDG_SESSION_TYPE: 'x11' }
    },
    {
      name: 'the X authority is kept when the manager names none and the X display is the same',
      env: { DISPLAY: ':0', XAUTHORITY: '/home/user/.Xauthority' },
      session: { DISPLAY: ':0' },
      expected: { DISPLAY: ':0', XAUTHORITY: '/home/user/.Xauthority' }
    },
    {
      name: 'the session bus and the runtime folder are only filled in, never moved',
      env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/dbus-own', XDG_RUNTIME_DIR: '/tmp/runtime-own' },
      session: { WAYLAND_DISPLAY: 'wayland-1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', XDG_RUNTIME_DIR: '/run/user/1000' },
      expected: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/dbus-own', XDG_RUNTIME_DIR: '/tmp/runtime-own', WAYLAND_DISPLAY: 'wayland-1' }
    },
    {
      name: 'with no session the environment stays as it is',
      env: { DISPLAY: 'localhost:10.0', XAUTHORITY: '/home/user/.Xauthority' },
      session: undefined,
      expected: { DISPLAY: 'localhost:10.0', XAUTHORITY: '/home/user/.Xauthority' }
    }
  ]
  for (const row of rows) {
    it(row.name, () => {
      const env = { ...row.env }
      const changed = applyGraphicalSession(env, row.session)
      expect(env).toEqual(row.expected)
      expect(changed).toBe(JSON.stringify(Object.entries(row.env).sort()) !== JSON.stringify(Object.entries(row.expected).sort()))
    })
  }

  it('a process with a minimal environment gets the display, the desktop and the runtime folder, and no other variable', () => {
    expect(desktopVariables({ HOME: '/home/user', ANTHROPIC_API_KEY: 'k', XDG_RUNTIME_DIR: '/run/user/1000' }, { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' }))
      .toEqual({ WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', XDG_RUNTIME_DIR: '/run/user/1000' })
  })

  it("a daemon without a runtime folder passes the session's, so a Wayland client finds its socket", () => {
    expect(desktopVariables({ HOME: '/home/user' }, { WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/run/user/1000' }))
      .toEqual({ WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/run/user/1000' })
  })
})

describe('where agents and MCP servers start', () => {
  it("a turn's agent starts on the session's display, read at the turn, not at Mousse's start", async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-graphical-'))
    homes.push(home)
    let instanceEnv: NodeJS.ProcessEnv | undefined
    const seen: Array<string | undefined> = []
    const adapter: ProviderAdapter = {
      driver: 'claude',
      capabilities: CLAUDE_SUBSCRIPTION_CAPABILITIES,
      configured: () => true,
      // As the Claude Code runtime does: the process environment is read from the instance's at the turn.
      startTurn: async (input) => {
        seen.push(instanceEnv?.XAUTHORITY)
        return { text: 'ok', aborted: false, modelName: input.model, totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: 's', nativeMessages: [], providerRef: { provider: 'p' } }
      },
      interrupt: async () => 'not_active'
    }
    const base = adapterDriver(adapter)
    const driver = { ...base, create: (context: Parameters<typeof base.create>[0]) => { instanceEnv = context.env.env; return base.create(context) } }
    let current: GraphicalSession | undefined
    let stored: unknown
    const instances = withBuiltInAgents(new ProviderInstanceService({ store: { read: () => ({ instances: stored }), write: (next) => { stored = next.instances } } }))
    const harness = testHarness({ drivers: [driver], instances, profileHome: home, graphicalSession: async () => current })
    const turn = async (runId: string) => {
      const binding = await harness.bind(harness.resolveStored({ instanceId: 'claude', llmProvider: '', model: 'm' }, { purpose: 'turn' }), { mode: 'agent' })
      const noop = () => {}
      const spec: TurnSpec = {
        binding,
        input: { runId, attemptId: runId, threadId: 'thread-1', cwd: null, instanceId: 'claude', model: 'm', llmProvider: 'claude', modelPinned: true, mode: 'agent', prompt: 'hi', messages: [], signal: new AbortController().signal },
        sink: { text: noop, thinking: noop, tool: noop, nativeMessages: noop, compaction: noop, retry: noop, progress: noop, usage: noop, providerRef: noop, providerMetrics: noop, lineEdits: noop },
        control: { delivery: noDelivery(), heartbeat: noop },
        host: { tools: {}, context: { recoverOverflow: () => null, prepareNativeContext: () => null, headEntryIdAfterTurn: () => '' } }
      }
      await harness.startTurn(spec).result
    }
    // Before the desktop: nothing to read. Then a login, then a logout and a new login with a new authority file.
    await turn('run-1')
    current = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XAUTHORITY: '/run/user/1000/xauth_first' }
    await turn('run-2')
    current = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XAUTHORITY: '/run/user/1000/xauth_second' }
    await turn('run-3')
    expect(seen).toEqual([process.env.XAUTHORITY, '/run/user/1000/xauth_first', '/run/user/1000/xauth_second'])
    expect(instanceEnv).toMatchObject({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })
    await harness.stop()
  })

  it.skipIf(process.platform === 'win32')("an MCP server Mousse starts gets the session's display, and its own variables still win", async () => {
    const script = "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'env', params: { DISPLAY: process.env.DISPLAY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY, OTHER: process.env.ANTHROPIC_API_KEY } }) + '\\n'); setInterval(() => {}, 1000)"
    const transport = new OwnedStdioClientTransport({
      command: process.execPath,
      args: ['-e', script],
      env: { WAYLAND_DISPLAY: 'wayland-own' },
      desktop: async () => ({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }),
      closeTimeoutMs: 2_000
    })
    const message = new Promise<JSONRPCMessage>((resolve) => { transport.onmessage = resolve })
    await transport.start()
    try {
      expect(await message).toMatchObject({ method: 'env', params: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-own' } })
      expect((await message as { params: { OTHER?: string } }).params.OTHER).toBeUndefined()
    } finally {
      await transport.close()
    }
  })
})
