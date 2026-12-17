/**
 * Evaluates script in a running Mousse window's renderer over the DevTools protocol (the app started with a remote
 * debugging port). The bench uses it only to start a thread at the window, as a person would, and to read its reply.
 */
export async function windowEval<T>(port: number, expression: string, timeoutMs = 60_000): Promise<T> {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>
  const page = targets.find((target) => target.type === 'page' && !target.url.startsWith('devtools') && /^(https?:\/\/(127\.0\.0\.1|localhost):\d+\/?(#.*|\?.*)?$|file:.*index\.html|app:)/.test(target.url))
    ?? targets.find((target) => target.type === 'page')
  if (!page) throw new Error(`no Mousse window on port ${port}`)
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error('DevTools connection failed')) })
  try {
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`window script timed out after ${timeoutMs} ms`)), timeoutMs)
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }; error?: unknown }
        if (message.id !== 1) return
        clearTimeout(timer)
        if (message.error) reject(new Error(JSON.stringify(message.error)))
        else if (message.result?.exceptionDetails) reject(new Error(message.result.exceptionDetails.exception?.description ?? message.result.exceptionDetails.text ?? 'window script failed'))
        else resolve(message.result?.result?.value as T)
      }
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    })
  } finally {
    socket.close()
  }
}
