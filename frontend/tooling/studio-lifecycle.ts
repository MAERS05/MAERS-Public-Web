/** 跟踪本机应用页面，最后一页关闭后协调关闭 Vite 和等待后台任务结束。 */

import { relative } from 'node:path'
import type { Plugin } from 'vite'

const closeDelay = 5000

export function studioLifecycle(projectRoot: string, backendTarget: string): Plugin {
  const backend = new URL(backendTarget)

  return {
    name: 'maers-studio-lifecycle',
    apply: 'serve',
    config: () => ({ server: { headers: { 'X-MAERS-Page-Lifecycle': '1' } } }),
    configureServer(server) {
      const httpServer = server.httpServer
      if (!httpServer) return

      let timer: ReturnType<typeof setTimeout> | undefined
      let stopping = false
      const isIdle = () => httpServer.listening && server.ws.clients.size === 0

      async function closeWhenIdle() {
        if (stopping || !isIdle()) return
        stopping = true
        try {
          const session = await fetch(new URL('/api/session', backend), {
            headers: { 'X-MAERS-Client': 'studio' },
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
          })
          const root = session.headers.get('X-MAERS-Backend')
          if (!session.ok || !root || relative(projectRoot, decodeURIComponent(root)) !== '') {
            await session.body?.cancel()
            throw new Error('无法确认本机后台的项目目录')
          }
          const { token } = await session.json() as { token?: string }
          if (!token) throw new Error('本机后台未返回会话令牌')
          if (!isIdle()) return

          const shutdown = await fetch(new URL('/api/studio/shutdown', backend), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-MAERS-Token': token,
              Origin: backend.origin,
            },
            body: '{}',
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
          })
          await shutdown.text()
          if (!shutdown.ok) throw new Error(`本机后台拒绝退出请求（${shutdown.status}）`)
        } catch (error) {
          if (!isIdle()) return
          const cause = (error as Error).cause as NodeJS.ErrnoException | undefined
          if (cause?.code !== 'ECONNREFUSED') {
            server.config.logger.error('本机后台退出请求失败', { error: error as Error })
          }
        } finally {
          stopping = false
        }
        await server.close()
      }

      server.ws.on('connection', (socket) => {
        clearTimeout(timer)
        socket.once('close', () => {
          clearTimeout(timer)
          // Reloading or opening another MAERS page reconnects before this timer fires.
          timer = setTimeout(() => {
            void closeWhenIdle().catch((error: Error) => {
              server.config.logger.error('本机前端退出失败', { error })
            })
          }, closeDelay)
        })
      })
      httpServer.once('close', () => clearTimeout(timer))
    },
  }
}
