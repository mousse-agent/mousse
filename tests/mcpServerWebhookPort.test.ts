import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { MousseMcpServer } from '../src/mms/run/mcp/MousseMcpServer'

// The MCP server starts before the webhook listener, on a port the system picks; it must not keep the webhooks' port.
it('gives the configured webhook port back when the system hands it to the Mousse MCP server', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-mcp-webhook-port-'))
  vi.stubEnv('MOUSSE_HOME', home)
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  try {
    main.config.updateScheduledSection({ webhooks: { enabled: true, port: 48123 } })
    const url = Object.getOwnPropertyDescriptor(MousseMcpServer.prototype, 'url')!.get!
    let first = true
    // The first port the system picks is the webhooks' own.
    vi.spyOn(MousseMcpServer.prototype, 'url', 'get').mockImplementation(function (this: MousseMcpServer) {
      if (first) { first = false; return 'http://127.0.0.1:48123/mcp' }
      return url.call(this)
    })
    const start = vi.spyOn(main.mcpServer, 'start')
    await main.start()
    expect(start).toHaveBeenCalledTimes(2)
    expect(main.mcpServer.running).toBe(true)
  } finally {
    await main.stop()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
}, 20_000)

it('gives up the Mousse MCP server, rather than the webhook port, when every bind lands on it', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-mcp-webhook-port-'))
  vi.stubEnv('MOUSSE_HOME', home)
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })
  const main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
  const webhooks = (main as unknown as { scheduledWebhookServer: { start(port: number): Promise<void>; stop(): Promise<void> } }).scheduledWebhookServer
  try {
    main.config.updateScheduledSection({ webhooks: { enabled: true, port } })
    // Every bind, the first and each retry, really lands on the webhooks' port.
    ;(main.mcpServer as unknown as { options: { port?: number } }).options.port = port
    const start = vi.spyOn(main.mcpServer, 'start')
    await main.start()
    expect(start).toHaveBeenCalledTimes(4)
    expect(main.mcpServer.running).toBe(false)
    expect((main.orchestrator as unknown as { mcpAttachment: unknown }).mcpAttachment).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('run without Mousse tools'), expect.anything())
    // The port is free for the webhook listener.
    await webhooks.start(port)
  } finally {
    await webhooks.stop().catch(() => {})
    await main.stop()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
}, 20_000)

it('keeps the Mousse MCP server off the port a saved net transport listens on', async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-mcp-net-port-'))
  vi.stubEnv('MOUSSE_HOME', home)
  vi.spyOn(ProviderAuthService.prototype, 'init').mockResolvedValue(undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  let main: MousseMainService | undefined
  try {
    main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await main.start()
    await main.net.request('net.init', { name: 'net port', listen: true })
    const [port] = main.net.localPorts()
    await main.stop()

    main = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    // Read from the saved configuration before the net service starts.
    expect(main.net.savedLocalPorts()).toEqual([port])
    // Every bind of the MCP server lands on the transport's port.
    ;(main.mcpServer as unknown as { options: { port?: number } }).options.port = port
    const start = vi.spyOn(main.mcpServer, 'start')
    await main.start()
    expect(start).toHaveBeenCalledTimes(4)
    expect(main.mcpServer.running).toBe(false)
    // The net transport bound it.
    await expect(new Promise((resolve, reject) => {
      const probe = createServer().once('error', reject).listen(port, '127.0.0.1', () => probe.close(resolve))
    })).rejects.toMatchObject({ code: 'EADDRINUSE' })
  } finally {
    await main?.stop()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
}, 30_000)
