import { test, expect } from 'bun:test'
import { connect, connectAsync } from 'mqtt'
import { MqttApp, router } from '@mqttkit/core'
import { AedesBrokerAdapter } from './index.js'

test('public connection IDs survive clientId takeover; principal lookup, expiry and delivery revocation', async () => {
  let allowed = true
  const adapter = new AedesBrokerAdapter<{ uid: string }>({
    tcp: { port: 0 },
    authenticateConnection: () => ({ principal: { uid: 'alice' }, expiresAt: Date.now() + 60_000 }),
  })
  const app = new MqttApp<{ principal?: { uid: string } }>().broker(adapter)
    .use(router<{ principal?: { uid: string } }>().topic('channels/:id'))
    .onAuthorizeDelivery(({ topic }) => topic !== 'channels/private' || allowed)
  const authenticated: string[] = []
  app.on('authenticated', e => { authenticated.push(e.connectionId!) })
  await app.listen()
  const url = `mqtt://127.0.0.1:${adapter.getTcpAddress()!.port}`
  const clients: Awaited<ReturnType<typeof connectAsync>>[] = []
  try {
    for (const id of ['tab1', 'tab2', 'tab3']) {
      const c = await connectAsync(url, { clientId: id, reconnectPeriod: 0 })
      clients.push(c)
      await c.subscribeAsync('channels/+', { qos: 1 })
    }
    expect(app.getConnections(c => c.principal?.uid === 'alice')).toHaveLength(3)
    expect(JSON.stringify(app.getConnections())).not.toContain('secret')
    expect(authenticated).toHaveLength(3)
    const old = app.getConnections(c => c.clientId === 'tab1')[0]!
    const replacement = await connectAsync(url, { clientId: 'tab1', reconnectPeriod: 0 })
    clients.push(replacement)
    await replacement.subscribeAsync('channels/+', { qos: 1 })
    expect(await app.disconnect(old.id)).toBe(false)
    expect(app.getConnections()).toHaveLength(3)
    const seen: string[][] = [[], [], []]
    for (const [i, c] of [replacement, clients[1]!, clients[2]!].entries()) {
      c.on('message', (topic, _payload, packet) => { expect(packet.qos).toBe(1); seen[i]!.push(topic) })
    }
    await app.publish('channels/private', 'before', { qos: 1 })
    await new Promise(r => setTimeout(r, 80))
    expect(seen.map(s => s.length)).toEqual([1, 1, 1])
    allowed = false
    await app.publish('channels/private', 'secret', { qos: 1 })
    await app.publish('channels/public', 'ok', { qos: 1 })
    await new Promise(r => setTimeout(r, 80))
    expect(seen).toEqual(Array.from({ length: 3 }, () => ['channels/private', 'channels/public']))
    expect(await app.disconnectConnections(c => c.principal?.uid === 'alice')).toBe(3)
    expect(app.getConnections()).toEqual([])
    expect(await app.disconnectConnections()).toBe(0)
  } finally {
    await Promise.all(clients.map(c => c.endAsync(true)))
    await app.stop()
  }
})

for (const protocolVersion of [4, 5] as const) {
  test(`MQTT ${protocolVersion}: auth failures, QoS1, persistent queues, revocation and reauthentication`, async () => {
    let permitted = true
    let revoked = false
    let authCount = 0
    const adapter = new AedesBrokerAdapter({ tcp: { port: 0 },
      authenticateConnection: ({ password }) => {
        authCount++
        return password?.toString() === 'secret' && !revoked
          ? { principal: 'alice', expiresAt: Date.now() + 60_000 } : false
      },
    })
    const app = new MqttApp<{ principal?: string }>().broker(adapter)
      .use(router<{ principal?: string }>().topic('channels/:id').topic('denied', { subscribe: false, publish: false }))
      .onAuthorizeDelivery(({ topic }) => topic !== 'channels/private' || permitted)
    await app.listen()
    const url = `mqtt://127.0.0.1:${adapter.getTcpAddress()!.port}`
    const opts = { protocolVersion, clientId: 'persistent', clean: false, password: 'secret', username: 'alice', reconnectPeriod: 0,
      properties: protocolVersion === 5 ? { sessionExpiryInterval: 60 } : undefined }
    const clients: Awaited<ReturnType<typeof connectAsync>>[] = []
    try {
      await expect(connectAsync(url, { ...opts, password: 'bad' })).rejects.toThrow()
      expect(app.getConnections()).toHaveLength(0)
      const c = await connectAsync(url, opts)
      clients.push(c)
      await expect(c.subscribeAsync('denied')).rejects.toThrow()
      if (protocolVersion === 5) await expect(c.subscribeAsync('$share/group/channels/+')).rejects.toThrow()
      const received: string[] = []
      c.on('message', (_t, p, packet) => {
        expect(packet.qos).toBe(1)
        if (protocolVersion === 5) expect(packet.properties?.userProperties?.trace).toBe('test')
        received.push(p.toString())
      })
      await c.subscribeAsync('channels/+', { qos: 1 })
      await app.publish('channels/private', 'live', { qos: 1,
        properties: protocolVersion === 5 ? { userProperties: { trace: 'test' } } : undefined })
      await delay(80)
      expect(received).toEqual(['live'])
      if (protocolVersion === 5) await expect(c.publishAsync('denied', 'blocked', { qos: 1 })).rejects.toThrow()
      await c.endAsync()
      await app.publish('channels/private', 'queued-secret', { qos: 1 })
      await app.publish('channels/public', 'queued-public', { qos: 1 })
      permitted = false
      await app.publish('channels/private', 'retained-secret', { qos: 1, retain: true })
      const resumed = connect(url, opts)
      clients.push(resumed)
      const after: string[] = []
      resumed.on('message', (_t, p) => { after.push(p.toString()) })
      await new Promise<void>((resolve, reject) => { resumed.once('connect', () => resolve()); resumed.once('error', reject) })
      await resumed.subscribeAsync('channels/private', { qos: 1 })
      await delay(100)
      // Include future deliveries as well as the restored offline queue.
      await app.publish('channels/private', 'live-secret', { qos: 1 })
      await app.publish('channels/public', 'live-public', { qos: 1 })
      await delay(80)
      expect(after).toContain('queued-public')
      expect(after).toContain('live-public')
      expect(after).not.toContain('queued-secret')
      expect(after).not.toContain('live-secret')
      expect(after).not.toContain('retained-secret')
      revoked = true
      await app.disconnectConnections(c => c.principal === 'alice')
      await expect(connectAsync(url, opts)).rejects.toThrow()
      expect(authCount).toBe(4)
      expect(app.getConnections()).toHaveLength(0)
    } finally {
      await Promise.all(clients.map(c => c.endAsync(true)))
      await app.stop()
    }
  })
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('expired identity blocks delivery and disconnects without per-connection timers', async () => {
  const adapter = new AedesBrokerAdapter({ tcp: { port: 0 },
    authenticateConnection: () => ({ principal: 'alice', expiresAt: Date.now() + 150 }) })
  const app = new MqttApp<{ principal?: string }>().broker(adapter).use(router<{ principal?: string }>().topic('events'))
  await app.listen()
  const c = await connectAsync(`mqtt://localhost:${adapter.getTcpAddress()!.port}`, { reconnectPeriod: 0 })
  try {
    const seen: string[] = []
    c.on('message', (_t, p) => { seen.push(p.toString()) })
    await c.subscribeAsync('events')
    await delay(180)
    await app.publish('events', 'expired')
    await delay(80)
    expect(seen).toEqual([])
    expect(app.getConnections()).toEqual([])
  } finally { await c.endAsync(true); await app.stop() }
})

test('MQTT 3.1.1 publish denial closes the real connection (no negative PUBACK)', async () => {
  const adapter = new AedesBrokerAdapter({ tcp: { port: 0 } })
  const app = new MqttApp().broker(adapter).use(router().topic('denied', { publish: false }))
  await app.listen()
  const c = await connectAsync(`mqtt://localhost:${adapter.getTcpAddress()!.port}`, { reconnectPeriod: 0 })
  try {
    const closed = new Promise<void>(resolve => c.once('close', () => resolve()))
    c.publish('denied', 'blocked', { qos: 1 }, () => {})
    await closed
    expect(app.getConnections()).toEqual([])
  } finally { await c.endAsync(true); await app.stop() }
})

test('publish capacity rejects excess work and callback failure releases capacity', async () => {
  const adapter = new AedesBrokerAdapter({ tcp: false, maxPendingPublishes: 1 })
  const app = new MqttApp().broker(adapter)
  await app.listen()
  const original = adapter.broker.publish
  let complete!: (error?: Error) => void
  adapter.broker.publish = (_packet, callback) => { complete = callback! }
  try {
    const first = app.publish('events', 'one')
    await delay(0)
    await expect(app.publish('events', 'two')).rejects.toThrow('capacity')
    complete(new Error('persistence failure'))
    await expect(first).rejects.toThrow('persistence failure')
    const next = app.publish('events', 'three')
    await delay(0)
    complete()
    await next
  } finally { adapter.broker.publish = original; await app.stop() }
  await expect(app.publish('events', 'stopped')).rejects.toThrow('not running')
})

test('existing Aedes authorizeForward remains effective and is restored on stop', async () => {
  const legacy = (_client: unknown, packet: { topic: string }) => packet.topic === 'private' ? null : packet
  const adapter = new AedesBrokerAdapter({ tcp: { port: 0 } })
  const original = adapter.broker.authorizeForward
  adapter.broker.authorizeForward = (client, packet) => legacy(client, packet) ? original(client, packet) : null
  const previous = adapter.broker.authorizeForward
  const app = new MqttApp().broker(adapter).use(router().topic('private')).onAuthorizeDelivery(() => true)
  await app.listen()
  const c = await connectAsync(`mqtt://localhost:${adapter.getTcpAddress()!.port}`, { reconnectPeriod: 0 })
  try {
    let seen = false
    c.on('message', () => { seen = true })
    await c.subscribeAsync('private')
    await app.publish('private', 'secret', { retain: true, qos: 1 })
    await c.subscribeAsync('private') // retained delivery is filtered too
    await delay(80)
    expect(seen).toBe(false)
  } finally { await c.endAsync(true); await app.stop() }
  expect(adapter.broker.authorizeForward).toBe(previous)
  expect(adapter.broker.listenerCount('clientReady')).toBe(0)
})

test('authentication completed but failed handshake releases the registry entry', async () => {
  const adapter = new AedesBrokerAdapter({ tcp: { port: 0 } })
  const app = new MqttApp().broker(adapter)
  let authenticatedId: string | undefined
  app.on('authenticated', event => { authenticatedId = event.connectionId })
  await app.listen()
  // Fault injection in persistence after auth, before Aedes registers the client.
  const persistence = (adapter.broker as unknown as { persistence: unknown }).persistence as { cleanSubscriptions: (...args: unknown[]) => Promise<unknown> }
  const original = persistence.cleanSubscriptions
  persistence.cleanSubscriptions = async () => { throw new Error('persistence unavailable') }
  const c = connect(`mqtt://localhost:${adapter.getTcpAddress()!.port}`, { reconnectPeriod: 0 })
  c.on('error', () => {})
  try {
    await new Promise<void>(resolve => c.once('close', () => resolve()))
    await delay(20)
    expect(authenticatedId).toBeDefined()
    expect(app.getConnections()).toEqual([])
    expect(await app.disconnect(authenticatedId!)).toBe(false)
    // Resource regression: the public query intentionally hides closed entries,
    // so also check the owned registry does not retain the failed client.
    expect((adapter as unknown as { connections: Map<string, unknown> }).connections.size).toBe(0)
  } finally { persistence.cleanSubscriptions = original; await c.endAsync(true); await app.stop() }
})

test('shutdown closes connections still waiting on authentication; late auth cannot register', async () => {
  let authenticate!: (value: { principal: string }) => void
  let entered!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const adapter = new AedesBrokerAdapter({ tcp: { port: 0 }, authenticateConnection: () => {
    entered()
    return new Promise<{ principal: string }>(resolve => { authenticate = resolve })
  } })
  const app = new MqttApp().broker(adapter)
  await app.listen()
  const c = connect(`mqtt://localhost:${adapter.getTcpAddress()!.port}`, { reconnectPeriod: 0 })
  c.on('error', () => {})
  try {
    await waiting
    await app.stop()
    authenticate({ principal: 'late' })
    await delay(20)
    expect(app.getConnections()).toEqual([])
    expect(adapter.broker.listenerCount('clientReady')).toBe(0)
  } finally { await c.endAsync(true); await app.stop() }
})
