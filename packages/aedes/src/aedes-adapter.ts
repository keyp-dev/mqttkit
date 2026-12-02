import { randomUUID } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import type { Server as HttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import type { Server as NetServer, Socket } from 'node:net'
import { Aedes } from 'aedes'
import type { Client, PublishPacket, Subscription } from 'aedes'
import type {
  BrokerStartOptions,
  MqttConnection,
  ConnectionAuthentication,
  MqttBrokerAdapter,
  MqttPayload,
  MqttPublishProperties,
  PublishOptions,
  PublishResult,
} from '@mqttkit/core'
import { toPayloadBuffer } from '@mqttkit/core'
import type { AedesAdapterOptions, AedesAdapterTcpOptions, AedesAdapterWsOptions, AedesInstance } from './types.js'
import { attachWebSocketServer } from './ws.js'

const principalByClient = new WeakMap<Client, unknown>()

export class AedesBrokerAdapter<TPrincipal = unknown> implements MqttBrokerAdapter<TPrincipal> {
  readonly supportsDeliveryAuthorization = true
  private readonly connections = new Map<string, { client: Client; info: MqttConnection<TPrincipal>; closing?: Promise<boolean> }>()
  private readonly connectionIds = new WeakMap<Client, string>()
  private pendingPublishes = 0
  private readonly sockets = new Set<Socket>()
  private readonly authenticating = new Set<Client>()
  private stopPromise?: Promise<void>
  private readonly eventListeners: Array<{ type: string; handler: (...args: any[]) => void }> = []
  readonly broker: AedesInstance
  private runtime?: BrokerStartOptions<TPrincipal>
  private tcpServer?: NetServer
  private wsHttpServer?: HttpServer
  private wsServer?: { close(callback?: (error?: Error) => void): void }
  private ownsBroker = false
  private ownsTcpServer = false
  private ownsWsHttpServer = false
  private started = false
  private stopping = false
  private originalHooks?: Pick<AedesInstance, 'authenticate' | 'authorizePublish' | 'authorizeSubscribe' | 'authorizeForward'>

  constructor(private readonly options: AedesAdapterOptions<TPrincipal> = {}) {
    if (options.authenticate && options.authenticateConnection) {
      throw new Error('Configure either authenticate or authenticateConnection')
    }
    if (options.maxPendingPublishes !== undefined && (!Number.isInteger(options.maxPendingPublishes) || options.maxPendingPublishes < 1)) {
      throw new Error('maxPendingPublishes must be a positive integer')
    }
    this.broker = options.instance ?? new Aedes({
      ...options.aedes,
      persistence: options.persistence ?? options.aedes?.persistence,
    })
    this.ownsBroker = !options.instance
  }

  async start(runtime: BrokerStartOptions<TPrincipal>): Promise<void> {
    if (this.started) return
    this.stopping = false
    this.stopPromise = undefined
    this.runtime = runtime
    // aedes 2.x moved broker readiness (persistence.setup, heartbeat) into an
    // async listen(). `new Aedes()` alone leaves persistence undefined, so own
    // brokers must be listened before they accept connections. A caller-supplied
    // instance is assumed already listened (e.g. via `await Aedes.createBroker()`).
    if (this.ownsBroker) await this.broker.listen()
    this.installHooks()
    await this.startTcp(this.options.tcp)
    await this.startWebSocket(this.options.ws)
    this.started = true
  }

  getConnections(): MqttConnection<TPrincipal>[] {
    return [...this.connections.values()].filter(e => !e.closing && !e.client.closed).map(e => structuredClone(e.info))
  }

  async disconnect(connectionId: string): Promise<boolean> {
    const entry = this.connections.get(connectionId)
    if (!entry || entry.client.closed) return false
    if (entry.closing) return entry.closing
    // Mark before invoking the broker: its events may fire synchronously.
    let finish!: (value: boolean) => void
    entry.closing = new Promise(resolve => { finish = resolve })
    entry.client.disconnect({ reasonCode: 0x87 }, () => {
      this.connections.delete(connectionId)
      finish(true)
    })
    return entry.closing
  }

  private isValid(client: Client): boolean {
    const id = this.connectionIds.get(client)
    const entry = id ? this.connections.get(id) : undefined
    if (!entry || entry.closing || client.closed) return false
    if (entry.info.expiresAt !== undefined && entry.info.expiresAt <= Date.now()) {
      void this.disconnect(entry.info.id)
      return false
    }
    return true
  }

  stop(): Promise<void> {
    return this.stopPromise ??= this.shutdown()
  }

  private async shutdown(): Promise<void> {
    if (!this.runtime) return
    this.stopping = true
    this.started = false
    await Promise.all([
      ...[...this.connections.keys()].map(id => this.disconnect(id)),
      ...[...this.authenticating].map(client => new Promise<void>(resolve => client.close(resolve))),
    ])
    this.authenticating.clear()
    // Includes transports still waiting for an application authentication promise.
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    try { await Promise.all([
      this.closeWebSocketServer(),
      this.closeServer(this.tcpServer),
      this.closeServer(this.wsHttpServer),
      this.ownsBroker ? this.closeBroker() : Promise.resolve(),
    ]) } finally {
      for (const { type, handler } of this.eventListeners) this.broker.removeListener(type as 'client', handler)
      this.eventListeners.length = 0
      if (this.originalHooks) Object.assign(this.broker, this.originalHooks)
      this.connections.clear()
      this.runtime = undefined
    }
  }

  async publish(topic: string, payload: MqttPayload, options: PublishOptions = {}): Promise<PublishResult> {
    if (!this.started) throw new Error('Aedes adapter is not running')
    if (this.pendingPublishes >= (this.options.maxPendingPublishes ?? 128)) {
      throw new Error('Aedes publish capacity exceeded; retry with application backpressure')
    }
    const packet: PublishPacket = {
      cmd: 'publish',
      topic,
      payload: toPayloadBuffer(payload),
      qos: options.qos ?? 0,
      retain: options.retain ?? false,
      dup: false,
    }

    const properties = toAedesProperties(options.properties)
    if (properties) {
      ;(packet as PublishPacket & { properties: typeof properties }).properties = properties
    }

    this.pendingPublishes++
    try {
      await new Promise<void>((resolve, reject) => {
        this.broker.publish(packet, (error) => {
          if (error) reject(error)
          else resolve()
        })
      })
    } finally { this.pendingPublishes-- }

    return { topic }
  }

  getTcpAddress(): { port: number; host?: string } | undefined {
    return addressOf(this.tcpServer)
  }

  getWebSocketAddress(): { port: number; host?: string } | undefined {
    return addressOf(this.wsHttpServer)
  }

  private installHooks(): void {
    this.originalHooks = {
      authenticate: this.broker.authenticate, authorizePublish: this.broker.authorizePublish,
      authorizeSubscribe: this.broker.authorizeSubscribe, authorizeForward: this.broker.authorizeForward,
    }
    this.broker.authenticate = (async (client, username, password, done) => {
      this.authenticating.add(client)
      try {
        const input = { clientId: client.id, username, password, client }
        let authentication: ConnectionAuthentication<TPrincipal>
        if (this.options.authenticateConnection) {
          const result = await this.options.authenticateConnection(input)
          if (!result) { done(null, false); return }
          authentication = result
        } else if (this.options.authenticate) {
          const principal = await this.options.authenticate(input)
          if (principal === false || principal == null) { done(null, false); return }
          authentication = { principal }
        } else {
          authentication = {}
        }
        if (client.closed || this.stopping || !this.runtime || (authentication.expiresAt !== undefined &&
            (!Number.isFinite(authentication.expiresAt) || authentication.expiresAt <= Date.now()))) {
          done(null, false)
          return
        }
        const info: MqttConnection<TPrincipal> = {
          principal: structuredClone(authentication.principal),
          expiresAt: authentication.expiresAt,
          metadata: authentication.metadata ? structuredClone(authentication.metadata) : undefined,
          id: randomUUID(), clientId: client.id, connectedAt: Date.now(),
          protocolVersion: client.version,
          transport: client.req ? 'websocket' : 'tcp',
        }
        principalByClient.set(client, info.principal)
        this.connectionIds.set(client, info.id)
        this.connections.set(info.id, { client, info })
        // A transport can close between authentication and broker registration,
        // in which case Aedes does not emit clientDisconnect.
        client.conn.once('close', () => {
          this.connections.delete(info.id)
          principalByClient.delete(client)
        })
        // Observers are notifications, never part of the authentication decision.
        void this.runtime.emit('authenticated', { type: 'authenticated', ...this.clientEvent(client) }).catch(() => {})
        done(null, true)
      } catch (error) {
        done(error as Error & { returnCode: number }, false)
      } finally {
        this.authenticating.delete(client)
      }
    }) satisfies AedesInstance['authenticate']

    this.broker.authorizePublish = (async (client, packet, callback) => {
      if (!this.runtime || !client) {
        callback()
        return
      }

      try {
        if (!this.isValid(client)) { callback(new Error('Connection identity expired or closed')); return }
        const allowed = await this.runtime.dispatch({
          topic: packet.topic,
          payload: toPayloadBuffer(packet.payload),
          clientId: client.id,
          principal: principalByClient.get(client) as TPrincipal | undefined,
          packet,
        })
        callback(allowed && this.isValid(client) ? undefined : new Error(`Publish is not allowed for topic: ${packet.topic}`))
      } catch (error) {
        callback(error as Error)
      }
    }) satisfies AedesInstance['authorizePublish']

    this.broker.authorizeSubscribe = (async (client, subscription, callback) => {
      if (!this.runtime) {
        callback(null, subscription)
        return
      }

      try {
        if (!this.isValid(client)) { callback(null, null); return }
        const result = await this.runtime.canSubscribe({
          topic: subscription.topic,
          clientId: client.id,
          principal: principalByClient.get(client) as TPrincipal | undefined,
          packet: subscription,
        })

        callback(null, result.allowed && this.isValid(client) ? subscription : null)
      } catch (error) {
        callback(error as Error)
      }
    }) satisfies AedesInstance['authorizeSubscribe']

    this.broker.authorizeForward = (client, packet) => {
      if (!this.isValid(client)) return null
      const info = this.connections.get(this.connectionIds.get(client)!)!.info
      try {
        const forwarded = this.originalHooks!.authorizeForward.call(this.broker, client, packet)
        if (!forwarded) return null
        return this.runtime?.authorizeDelivery?.({ connection: structuredClone(info), topic: forwarded.topic }) === false ? null : forwarded
      } catch { return null }
    }
    this.forwardEvents()
  }

  private clientEvent(client: Client) {
    return { clientId: client.id, connectionId: this.connectionIds.get(client),
      principal: structuredClone(principalByClient.get(client)) as TPrincipal | undefined }
  }

  private onBroker(type: string, handler: (...args: any[]) => void): void {
    this.eventListeners.push({ type, handler })
    this.broker.on(type as 'client', handler)
  }

  private forwardEvents(): void {
    const emit = async (type: string, event: Record<string, unknown>) => {
      try { await this.runtime?.emit(type, { type, ...event }) } catch { /* Observers cannot break broker I/O. */ }
    }

    this.onBroker('client', (client) => {
      void emit('client', this.clientEvent(client))
    })
    this.onBroker('clientReady', (client) => {
      void emit('clientReady', this.clientEvent(client))
    })
    this.onBroker('clientDisconnect', (client) => {
      void emit('clientDisconnect', this.clientEvent(client))
      const id = this.connectionIds.get(client)
      if (id) this.connections.delete(id)
      principalByClient.delete(client)
    })
    this.onBroker('keepaliveTimeout', (client) => {
      void emit('keepaliveTimeout', this.clientEvent(client))
    })
    this.onBroker('clientError', (client, error) => {
      void emit('clientError', { ...this.clientEvent(client), error })
    })
    this.onBroker('connectionError', (client, error) => {
      void emit('connectionError', { ...this.clientEvent(client), error })
    })
    this.onBroker('connackSent', (packet, client) => {
      void emit('connackSent', { ...this.clientEvent(client), packet })
    })
    this.onBroker('ping', (packet, client) => {
      void emit('ping', { ...this.clientEvent(client), packet })
    })
    this.onBroker('publish', (packet, client) => {
      void emit('publish', {
        ...(client ? this.clientEvent(client) : {}),
        topic: packet.topic,
        packet,
      })
    })
    this.onBroker('ack', (packet, client) => {
      void emit('ack', {
        ...this.clientEvent(client),
        topic: packet && typeof packet === 'object' && 'topic' in packet ? packet.topic : undefined,
        packet,
      })
    })
    this.onBroker('subscribe', (subscriptions, client) => {
      void emit('subscribe', {
        ...this.clientEvent(client),
        topic: subscriptions.map((subscription: Subscription) => subscription.topic).join(','),
        packet: subscriptions,
      })
    })
    this.onBroker('unsubscribe', (unsubscriptions, client) => {
      void emit('unsubscribe', {
        ...this.clientEvent(client),
        topic: unsubscriptions.join(','),
        packet: unsubscriptions,
      })
    })
  }

  private async startTcp(tcp: false | AedesAdapterTcpOptions | undefined): Promise<void> {
    if (tcp === false) return

    const server = tcp?.server ?? createNetServer(this.broker.handle)
    this.tcpServer = server
    this.ownsTcpServer = !tcp?.server
    if (this.ownsTcpServer) {
      server.on('connection', socket => {
        this.sockets.add(socket)
        socket.once('close', () => this.sockets.delete(socket))
      })
    }

    if (!tcp?.server && tcp) {
      await listen(server, tcp.port ?? 1883, tcp.host)
    }
  }

  private async startWebSocket(ws: false | AedesAdapterWsOptions | undefined): Promise<void> {
    if (ws === false || !ws) return

    const server = ws.server ?? createHttpServer()
    this.wsHttpServer = server
    this.ownsWsHttpServer = !ws.server
    this.wsServer = attachWebSocketServer(this.broker, server, ws.path ?? '/')

    if (!ws.server) {
      await listen(server, ws.port ?? 8888, ws.host)
    }
  }

  private async closeServer(server: NetServer | HttpServer | undefined): Promise<void> {
    if (!server || !server.listening) return
    if (server === this.tcpServer && !this.ownsTcpServer) return
    if (server === this.wsHttpServer && !this.ownsWsHttpServer) return

    await new Promise<void>((resolve, reject) => {
      server.close((error?: Error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  private async closeWebSocketServer(): Promise<void> {
    if (!this.wsServer) return

    await new Promise<void>((resolve, reject) => {
      this.wsServer?.close((error?: Error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  private async closeBroker(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.broker.close(resolve)
    })
  }
}

type AedesPublishProperties = {
  payloadFormatIndicator?: boolean
  messageExpiryInterval?: number
  responseTopic?: string
  correlationData?: Buffer
  userProperties?: Record<string, string | string[]>
  contentType?: string
}

function toAedesProperties(properties: MqttPublishProperties | undefined): AedesPublishProperties | undefined {
  if (!properties) return undefined
  const out: AedesPublishProperties = {}
  if (properties.responseTopic !== undefined) out.responseTopic = properties.responseTopic
  if (properties.contentType !== undefined) out.contentType = properties.contentType
  if (properties.messageExpiryInterval !== undefined) out.messageExpiryInterval = properties.messageExpiryInterval
  if (properties.userProperties !== undefined) out.userProperties = properties.userProperties
  if (properties.payloadFormatIndicator !== undefined) {
    out.payloadFormatIndicator = properties.payloadFormatIndicator === 1
  }
  if (properties.correlationData !== undefined) {
    out.correlationData = toBuffer(properties.correlationData)
  }
  return Object.keys(out).length === 0 ? undefined : out
}

function toBuffer(value: Buffer | Uint8Array | string): Buffer {
  if (Buffer.isBuffer(value)) return value
  if (typeof value === 'string') return Buffer.from(value, 'utf8')
  return Buffer.from(value)
}

function listen(server: NetServer | HttpServer, port: number, host?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

function addressOf(server: NetServer | HttpServer | undefined): { port: number; host?: string } | undefined {
  const address = server?.address()
  if (!address || typeof address === 'string') return undefined

  return {
    port: address.port,
    host: address.address,
  }
}
