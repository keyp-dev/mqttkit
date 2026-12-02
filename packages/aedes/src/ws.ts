import type { Server as HttpServer, IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import type { Duplex } from 'node:stream'
import type { AedesInstance } from './types.js'

const require = createRequire(import.meta.url)

type WebSocketServer = {
  close(callback?: (error?: Error) => void): void
}

type WebsocketStreamModule = {
  createServer(
    options: { server: HttpServer; path?: string },
    handler: (stream: Duplex, request?: IncomingMessage) => void,
  ): WebSocketServer
}

export function attachWebSocketServer(aedes: AedesInstance, server: HttpServer, path = '/'): WebSocketServer {
  const websocketStream = requireWebsocketStream()

  const streams = new Set<Duplex>()
  const ws = websocketStream.createServer({ server, path }, (stream, request) => {
    streams.add(stream)
    stream.once('close', () => streams.delete(stream))
    aedes.handle(stream, request)
  })
  return {
    close(callback) {
      for (const stream of streams) stream.destroy()
      streams.clear()
      ws.close(callback)
    },
  }
}

function requireWebsocketStream(): WebsocketStreamModule {
  return require('websocket-stream') as WebsocketStreamModule
}
