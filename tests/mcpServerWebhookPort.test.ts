import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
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
