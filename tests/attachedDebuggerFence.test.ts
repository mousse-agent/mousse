/**
 * The fence on an in-app tab's debugger (`debuggerFence.ts`): which commands, sessions and arguments it refuses, that
 * the tab's adapter refuses them before Electron's debugger sees them, and that nothing in Mousse reaches a tab's
 * debugger past that adapter. The real tab inside a window is `attachedDebuggerReach-electron.test.ts`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ session: {}, BrowserWindow: {}, nativeImage: {} }))
import { checkTabCommand } from '../src/main/browser/automation/debuggerFence'
import { wrapElectronWebContents } from '../src/main/browser/automation/electronGuest'

const ROOT = join(__dirname, '..')

function outcome(method: string, params?: Record<string, unknown>, sessionId?: string): string {
  try {
    checkTabCommand(method, params, sessionId)
    return 'sent'
  } catch (error) {
    expect((error as { code?: string }).code).toBe('policy_denied')
    return 'refused'
  }
}

describe('what an in-app tab is sent', () => {
  // Inputs: methods that reach past the tab (other targets, the whole browser, its cookie jar, the window around the
  // tab), names that only look like allowed ones, sessions other than the tab's own page, and arguments of allowed
  // methods that lead off the web page (other schemes, credentials, extra fields, universal access).
  it.each([
    ['Target.getTargets', 'lists every target, the Mousse window too'],
    ['Target.attachToTarget', 'opens a session on another target'],
    ['Target.attachToBrowserTarget', 'opens a session on the browser'],
    ['Target.createTarget', 'opens a new page'],
    ['Target.setDiscoverTargets', 'reports every target'],
    ['Target.setAutoAttach', 'opens sessions on frames and workers'],
    ['Target.sendMessageToTarget', 'speaks to another session'],
    ['Target.exposeDevToolsProtocol', 'hands the protocol to a page'],
    ['Browser.getVersion', 'answers for the whole app'],
    ['Browser.close', 'closes the app'],
    ['Browser.setDownloadBehavior', 'changes downloads app-wide'],
    ['Storage.getCookies', "reads the app's cookie jar"],
    ['Network.getAllCookies', "reads the app's cookie jar"],
    ['Page.reload', 'reloads the window around the tab'],
    ['target.getTargets', 'only looks like an allowed name'],
    ['Page.navigate ', 'only looks like an allowed name'],
    ['constructor', 'only looks like an allowed name'],
    ['', 'is no method']
  ])('refuses %s, which %s', (method) => {
    expect(outcome(method)).toBe('refused')
  })

  it.each([
    [undefined, 'sent'],
    ['', 'sent'],
    ['A1B2C3D4E5F6', 'refused']
  ] as const)('sends to session %j: %s', (sessionId, expected) => {
    expect(outcome('Runtime.evaluate', { expression: '1' }, sessionId)).toBe(expected)
  })

  it.each([
    [{ url: 'https://example.com/a?b#c' }, 'sent'],
    [{ url: 'http://127.0.0.1:8080/' }, 'sent'],
    [{ url: 'HTTPS://EXAMPLE.COM/' }, 'sent'],
    [{ url: 'file:///etc/passwd' }, 'refused'],
    [{ url: 'chrome://gpu' }, 'refused'],
    [{ url: 'devtools://devtools/bundled/inspector.html' }, 'refused'],
    [{ url: 'javascript:alert(1)' }, 'refused'],
    [{ url: 'data:text/html,hi' }, 'refused'],
    [{ url: 'about:blank' }, 'refused'],
    [{ url: 'https://name:secret@example.com/' }, 'refused'],
    [{ url: 'not an address' }, 'refused'],
    [{}, 'refused'],
    [{ url: 'https://example.com/', frameId: 'F1' }, 'refused'],
    [{ url: 'https://example.com/', referrer: 'https://other.test/' }, 'refused']
  ] as const)('Page.navigate %j: %s', (params, expected) => {
    expect(outcome('Page.navigate', params)).toBe(expected)
  })

  it.each([
    [{ frameId: 'F1', worldName: 'mousse' }, 'sent'],
    [{ frameId: 'F1', worldName: 'mousse', grantUniveralAccess: false }, 'sent'],
    [{ frameId: 'F1', worldName: 'mousse', grantUniveralAccess: true }, 'refused']
  ] as const)('Page.createIsolatedWorld %j: %s', (params, expected) => {
    expect(outcome('Page.createIsolatedWorld', params)).toBe(expected)
  })
})

describe("the tab's adapter", () => {
  function tab() {
    const sendCommand = vi.fn(async () => ({ ok: true }))
    const contents = { id: 7, isDestroyed: () => false, debugger: { isAttached: () => true, attach: vi.fn(), detach: vi.fn(), sendCommand, on: vi.fn(), off: vi.fn() } }
    return { handle: wrapElectronWebContents(contents as never), sendCommand }
  }

  it("refuses before Electron's debugger sees the command, and says what it refused", async () => {
    const { handle, sendCommand } = tab()
    await expect(handle.debugger.sendCommand('Target.getTargets')).rejects.toMatchObject({ code: 'policy_denied', message: expect.stringContaining('Target.getTargets') })
    await expect(handle.debugger.sendCommand('Runtime.evaluate', { expression: 'document.title' }, 'OTHER')).rejects.toMatchObject({ code: 'policy_denied', message: expect.stringContaining('OTHER') })
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it("passes a command Mousse sends on to the tab's own page", async () => {
    const { handle, sendCommand } = tab()
    await expect(handle.debugger.sendCommand('Runtime.evaluate', { expression: 'document.title' })).resolves.toEqual({ ok: true })
    expect(sendCommand).toHaveBeenCalledWith('Runtime.evaluate', { expression: 'document.title' })
  })
})

/** Every TypeScript file under `src`, and the ones that name `debugger` at all. */
function sources(dir: string): string[] {
  const found: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) found.push(...sources(path))
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith('.d.ts')) found.push(path)
  }
  return found
}

describe("a tab's debugger", () => {
  it('is reached only through its adapter', () => {
    const files = sources(join(ROOT, 'src')).filter((path) => /\bdebugger\b/.test(readFileSync(path, 'utf8')))
    const config = ts.parseJsonConfigFileContent(ts.readConfigFile(join(ROOT, 'tsconfig.node.json'), ts.sys.readFile).config, ts.sys, ROOT)
    const program = ts.createProgram(files, { ...config.options, noEmit: true })
    const checker = program.getTypeChecker()
    // A `debugger` that is not Mousse's own handle (`GuestWebContentsHandle.debugger`): Electron's, or one no type names.
    const outside: string[] = []
    const check = (node: ts.Node, property: ts.Symbol | undefined) => {
      const declared = property?.declarations?.[0]?.getSourceFile().fileName
      if (declared && !declared.includes('node_modules')) return
      let scope: ts.Node | undefined = node.parent
      while (scope && !(ts.isFunctionDeclaration(scope) && scope.name)) scope = scope.parent
      const at = node.getSourceFile()
      outside.push(`${relative(ROOT, at.fileName).split('\\').join('/')} ${scope && ts.isFunctionDeclaration(scope) ? scope.name!.text : `line ${at.getLineAndCharacterOfPosition(node.getStart()).line + 1}`}`)
    }
    for (const file of files) {
      const source = program.getSourceFile(file)
      if (!source) continue
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'debugger') check(node, checker.getSymbolAtLocation(node.name))
        else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'debugger') {
          check(node, checker.getTypeAtLocation(node.expression).getProperty('debugger'))
        } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ((node.propertyName && ts.isIdentifier(node.propertyName) ? node.propertyName.text : ts.isIdentifier(node.name) ? node.name.text : '') === 'debugger')) {
          check(node, checker.getTypeAtLocation(node.parent).getProperty('debugger'))
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(outside).toEqual(['src/main/browser/automation/electronGuest.ts tabDebugger'])
  })
})
