import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { xResponse, type XRequest, type XResponse } from '../x-comment.js'

// Only the runner on the owner's machine invokes the configured client. One
// pinned channel per account. No login, shell, argv text, action store or retry.
export async function runXClient(input: XRequest, env = process.env): Promise<XResponse> {
  const path = env.X_COMMENT_CLIENT
  if (!path || !isAbsolute(path) || input.channelId !== env.X_COMMENT_CHANNEL_ID
    || input.handle.toLowerCase() !== env.X_COMMENT_HANDLE?.toLowerCase()) return { code: 'client_unavailable' }
  const clientEnv = Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('X_CLIENT_') || name === 'PATH'))
  return new Promise((resolve) => {
    const child = execFile(path, [], { env: clientEnv, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 4096 }, (error, stdout) => {
      const code = error ? (error as NodeJS.ErrnoException).code : undefined
      if (code === 'ENOENT' || code === 'EACCES') return resolve({ code: 'client_unavailable' })
      try {
        const response = xResponse.parse(JSON.parse(stdout))
        if (!error || 'code' in response) return resolve(response)
      } catch { /* Discard unrecognized output including diagnostic text. */ }
      resolve({ code: 'send_uncertain' })
    })
    child.stdin?.on('error', () => resolve({ code: 'send_uncertain' }))
    child.stdin?.end(JSON.stringify(input) + '\n')
  })
}
