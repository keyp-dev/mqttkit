export type MqttPayload = Buffer | Uint8Array | string | object | null | undefined

/** Subset of MQTT 5 PUBLISH properties that we propagate end-to-end. */
export type MqttPublishProperties = {
  responseTopic?: string
  correlationData?: Buffer | Uint8Array | string
  contentType?: string
  payloadFormatIndicator?: 0 | 1
  messageExpiryInterval?: number
  userProperties?: Record<string, string | string[]>
}

/**
 * Adapter-specific PUBLISH packet shape — mqttkit treats it as opaque except
 * for `.properties`, which it reads through `readPacketProperties` with a
 * defensive cast. Typed as `unknown` so each adapter (aedes, mqtt.js, …) can
 * pass its own native packet type without core having to track every quirk
 * (e.g. aedes types `payloadFormatIndicator` as `boolean`, MQTT 5 spec uses
 * `0 | 1`).
 */
export type MqttPacket = unknown

export type PublishOptions = {
  qos?: 0 | 1 | 2
  retain?: boolean
  properties?: MqttPublishProperties
}

export type PublishResult = {
  topic: string
}

export type BrokerMessage<TPrincipal = unknown> = {
  topic: string
  payload: Buffer
  clientId: string
  principal?: TPrincipal
  packet?: MqttPacket
}

export type BrokerStartOptions<TPrincipal = unknown> = {
  listen?: Record<string, unknown>
  dispatch(message: BrokerMessage<TPrincipal>): Promise<boolean>
  canSubscribe(input: SubscribeCheckInput<TPrincipal>): Promise<SubscribeCheckResult>
  /** Synchronous, fail-closed gate, including restored/queued deliveries. */
  authorizeDelivery?(input: DeliveryCheckInput<TPrincipal>): boolean
  emit(eventName: string, event: unknown): Promise<void>
}

export type SubscribeCheckInput<TPrincipal = unknown> = {
  topic: string
  clientId: string
  principal?: TPrincipal
  packet?: MqttPacket
}

export type SubscribeCheckResult = {
  allowed: boolean
  params?: Record<string, string>
  reason?: string
}

export interface MqttBrokerAdapter<TPrincipal = unknown> {
  readonly supportsDeliveryAuthorization?: boolean
  getConnections?(): MqttConnection<TPrincipal>[]
  disconnect?(connectionId: string): Promise<boolean>
  start(options: BrokerStartOptions<TPrincipal>): Promise<void> | void
  stop(): Promise<void> | void
  publish(topic: string, payload: MqttPayload, options?: PublishOptions): Promise<PublishResult>
}

/** A safe application identity. Never put passwords or bearer tokens in principal/metadata. */
export type ConnectionAuthentication<TPrincipal = unknown> = {
  principal?: TPrincipal
  /** Unix epoch milliseconds. Scheduling disconnects remains the application's responsibility. */
  expiresAt?: number
  metadata?: Record<string, string | number | boolean | null>
}

export type MqttConnection<TPrincipal = unknown> = ConnectionAuthentication<TPrincipal> & {
  /** Unique per transport connection, unlike a reusable MQTT clientId. */
  id: string
  clientId: string
  connectedAt: number
  protocolVersion: number
  transport: 'tcp' | 'websocket'
}

export type ConnectionFilter<TPrincipal = unknown> = (connection: MqttConnection<TPrincipal>) => boolean
export type DeliveryCheckInput<TPrincipal = unknown> = {
  connection: MqttConnection<TPrincipal>
  topic: string
}

export class UnsupportedCapabilityError extends Error {
  constructor(capability: string) {
    super(`Broker adapter does not support ${capability}`)
    this.name = 'UnsupportedCapabilityError'
  }
}
