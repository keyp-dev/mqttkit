import { UnsupportedCapabilityError, type ConnectionFilter, type DeliveryCheckInput, type MqttConnection } from './broker.js'
import type {
  BrokerMessage,
  MqttBrokerAdapter,
  MqttPayload,
  PublishOptions,
  SubscribeCheckInput,
  SubscribeCheckResult,
} from './broker.js'
import type {
  ContextFactoryInput,
  MqttAppState,
  MqttErrorHandler,
  MqttMiddleware,
} from './context.js'
import { Dispatcher, validatePayload } from './dispatcher.js'
import type { MqttEvent, MqttEventHandler, MqttEventName } from './events.js'
import { consoleLogger, type MqttLogger } from './logger.js'
import type { MqttMetricHandler } from './metrics.js'
import { toPayloadBuffer } from './payload.js'
import type { MqttPlugin } from './plugin.js'
import type { MqttBeforePublishHook } from './publish-hook.js'
import {
  RpcManager,
  RpcTimeoutError,
  readPacketProperties,
  type RpcRequestOptions,
  type RpcResponse,
} from './rpc.js'
import type { TopicRoute } from './router.js'
import { isStandardSchema, type SchemaProvider, wrapSchemaProvider } from './standard-schema.js'

export type ListenOptions = Record<string, unknown>

export class MqttApp<TState extends MqttAppState = MqttAppState> {
  private readonly deliveryChecks: Array<(input: DeliveryCheckInput<TState['principal']>) => boolean> = []
  private readonly routes: TopicRoute<TState>[] = []
  private readonly middleware: MqttMiddleware<TState>[] = []
  private readonly setupTasks: Array<void | Promise<void>> = []
  private readonly startHooks: Array<() => void | Promise<void>> = []
  private readonly stopHooks: Array<() => void | Promise<void>> = []
  private readonly eventHandlers = new Map<MqttEventName, MqttEventHandler<TState['principal']>[]>()
  private readonly errorHandlers: MqttErrorHandler<TState>[] = []
  private readonly metricHandlers: MqttMetricHandler[] = []
  private readonly beforePublishHooks: MqttBeforePublishHook[] = []
  private readonly services: Record<string, unknown> = {}
  private readonly rpc = new RpcManager()
  private readonly schemaProviders: SchemaProvider[] = []
  private brokerAdapter?: MqttBrokerAdapter<TState['principal']>
  private dispatcher?: Dispatcher<TState>
  private readyPromise?: Promise<void>
  private loggerImpl: MqttLogger = consoleLogger

  use(plugin: MqttPlugin<TState>): this
  use(middleware: MqttMiddleware<TState>): this
  use(pluginOrMiddleware: MqttPlugin<TState> | MqttMiddleware<TState>): this {
    if (typeof pluginOrMiddleware === 'function') {
      this.middleware.push(pluginOrMiddleware)
      return this
    }

    this.setupTasks.push(pluginOrMiddleware.setup(this))
    return this
  }

  addRoute(route: TopicRoute<TState>): void {
    this.routes.push(route)
  }

  broker(adapter: MqttBrokerAdapter<TState['principal']>): this {
    this.brokerAdapter = adapter
    return this
  }

  decorate<TKey extends string, TValue>(
    key: TKey,
    value: TValue,
  ): MqttApp<TState & { services: NonNullable<TState['services']> & Record<TKey, TValue> }> {
    this.services[key] = value
    return this as unknown as MqttApp<TState & { services: NonNullable<TState['services']> & Record<TKey, TValue> }>
  }

  on(eventName: MqttEventName, handler: MqttEventHandler<TState['principal']>): this {
    const handlers = this.eventHandlers.get(eventName) ?? []
    handlers.push(handler)
    this.eventHandlers.set(eventName, handlers)
    return this
  }

  /** Register a global error handler. Runs after any matching route-level `onError`. */
  onError(handler: MqttErrorHandler<TState>): this {
    this.errorHandlers.push(handler)
    return this
  }

  /**
   * Register a metrics handler. Fires once per inbound dispatch and once per
   * `app.publish()`. Use to feed Prometheus / OpenTelemetry / logs.
   *
   * Handlers run in registration order and are awaited; throws are caught
   * and logged so a bad exporter cannot break message processing.
   */
  onMetric(handler: MqttMetricHandler): this {
    this.metricHandlers.push(handler)
    return this
  }

  /**
   * Register a hook that runs immediately before every outbound publish (both
   * `app.publish()` and `ctx.publish()` / `ctx.reply()`, since those funnel
   * through the same code path). The hook receives a mutable `{ topic, payload,
   * options }` view and may mutate `options` — typical uses are MQTT 5 user
   * properties for trace propagation (OpenTelemetry `traceparent`, correlation
   * IDs) or rewriting QoS / retain.
   *
   * Hooks run in registration order. A throw aborts the publish and surfaces
   * as a normal publish error (caught by `onError` phase = `'publish'`).
   */
  onBeforePublish(hook: MqttBeforePublishHook): this {
    this.beforePublishHooks.push(hook)
    return this
  }

  /**
   * Register a schema provider so that raw schemas of a non-Standard-Schema
   * library (e.g. raw typebox `TSchema` objects) are recognized at app init.
   *
   * Providers are only consulted for routes whose `schema` does NOT already
   * implement the Standard Schema interface — Standard Schema is always
   * checked first.
   */
  addSchemaProvider(provider: SchemaProvider): this {
    this.schemaProviders.push(provider)
    return this
  }

  /**
   * Inject a structured logger. mqttkit only ever logs internal warnings
   * (drain timeouts, validation failures with no `onError` handler, throws
   * inside user metric/error chains) — never message payloads. Defaults to
   * `consoleLogger`; pass `noopLogger` for silence or your own implementation
   * to forward into pino / OpenTelemetry / Sentry.
   *
   * Must be called before `listen()` to take effect inside the dispatcher.
   */
  logger(logger: MqttLogger): this {
    this.loggerImpl = logger
    return this
  }

  /** Read the currently active logger. Plugins use this to share the pipeline. */
  getLogger(): MqttLogger {
    return this.loggerImpl
  }

  onStart(hook: () => void | Promise<void>): this {
    this.startHooks.push(hook)
    return this
  }

  onStop(hook: () => void | Promise<void>): this {
    this.stopHooks.push(hook)
    return this
  }

  async emit(eventName: MqttEventName, event: MqttEvent<TState['principal']>): Promise<void> {
    for (const handler of this.eventHandlers.get(eventName) ?? []) {
      await handler(event)
    }
  }

  async ready(): Promise<this> {
    this.readyPromise ??= this.initialize()
    await this.readyPromise
    return this
  }

  /** Snapshot of local authenticated connections; filters run against snapshots. */
  getConnections(filter?: ConnectionFilter<TState['principal']>): MqttConnection<TState['principal']>[] {
    const broker = this.requireBroker()
    if (!broker.getConnections) throw new UnsupportedCapabilityError('connection queries')
    const connections = broker.getConnections()
    return filter ? connections.filter(filter) : connections
  }

  /** Idempotent: false means that exact connection has already gone away. */
  async disconnect(connectionId: string): Promise<boolean> {
    const broker = this.requireBroker()
    if (!broker.disconnect) throw new UnsupportedCapabilityError('active disconnect')
    return broker.disconnect(connectionId)
  }

  async disconnectConnections(filter?: ConnectionFilter<TState['principal']>): Promise<number> {
    const results = await Promise.all(this.getConnections(filter).map(c => this.disconnect(c.id)))
    return results.filter(Boolean).length
  }

  /** Use a synchronous local ACL snapshot; async lookups belong in application inspection tasks. */
  onAuthorizeDelivery(check: (input: DeliveryCheckInput<TState['principal']>) => boolean): this {
    if (this.brokerAdapter && !this.brokerAdapter.supportsDeliveryAuthorization) {
      throw new UnsupportedCapabilityError('delivery authorization')
    }
    this.deliveryChecks.push(check)
    return this
  }

  async listen(options: ListenOptions = {}): Promise<void> {
    await this.ready()
    const broker = this.requireBroker()

    if (this.deliveryChecks.length && !broker.supportsDeliveryAuthorization) {
      throw new UnsupportedCapabilityError('delivery authorization')
    }
    try {
      await broker.start({
        authorizeDelivery: input => {
          try { return this.deliveryChecks.every(check => check(input) === true) }
          catch { return false }
        },
        listen: options,
        dispatch: (message) => this.dispatch(message),
        canSubscribe: (input) => this.canSubscribe(input),
        emit: async (eventName, event) => {
          await this.emit(eventName as MqttEventName, event as MqttEvent<TState['principal']>)
        },
      })

      for (const hook of this.startHooks) {
        await hook()
      }
    } catch (error) {
      try { await this.stop({ drain: false }) }
      catch (cleanupError) {
        throw new AggregateError([error, cleanupError], error instanceof Error ? error.message : 'MqttApp startup failed', { cause: error })
      }
      throw error
    }
  }

  /**
   * Shut the app down.
   *
   * Default behaviour drains in-flight inbound handlers before closing the
   * broker: dispatch refuses new messages, the dispatcher polls per-route
   * `inflight` counts to zero (or the `timeout` elapses), then user `onStop`
   * hooks run, RPC is cancelled, and the broker adapter stops.
   *
   * Pass `{ drain: false }` for an immediate shutdown (legacy behaviour).
   */
  async stop(options: { drain?: boolean; timeout?: number } = {}): Promise<void> {
    const { drain = true, timeout = 30_000 } = options

    if (this.dispatcher) {
      this.dispatcher.setClosing(true)
      if (drain) {
        const drained = await this.dispatcher.drain(timeout)
        if (!drained) {
          this.loggerImpl.warn(
            `stop() drain timed out after ${timeout}ms; handler(s) still in-flight`,
            { timeoutMs: timeout, inflight: this.dispatcher.activeCount() },
          )
        }
      }
    }

    const errors: unknown[] = []
    for (const hook of [...this.stopHooks].reverse()) {
      try { await hook() } catch (error) { errors.push(error) }
    }
    this.rpc.cancelAll('MqttApp is stopping')
    try { await this.brokerAdapter?.stop() } catch (error) { errors.push(error) }
    if (errors.length) throw new AggregateError(errors, 'MqttApp shutdown failed')
  }

  /** Number of inbound dispatches currently mid-flight, summed across routes. */
  activeCount(): number {
    return this.dispatcher?.activeCount() ?? 0
  }

  /**
   * Send a request and await the response via MQTT 5 responseTopic + correlationData.
   *
   * Requires the broker adapter to forward inbound publishes to the runtime
   * (the bundled aedes adapter does this through `authorizePublish`). The
   * device should publish its reply to `properties.responseTopic` and echo
   * back `properties.correlationData`.
   */
  async request(
    topic: string,
    payload: MqttPayload,
    options: RpcRequestOptions = {},
  ): Promise<RpcResponse> {
    await this.ready()
    const perAttemptTimeout = options.timeout ?? 5000
    const retries = Math.max(0, options.retries ?? 0)
    const retryDelay = Math.max(0, options.retryDelay ?? 0)

    let lastTimeout: RpcTimeoutError | undefined
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const { responseTopic, correlationData, promise } = this.rpc.createRequest({
        timeout: perAttemptTimeout,
        responseTopicPrefix: options.responseTopicPrefix,
      })

      await this.publish(topic, payload, {
        qos: options.qos,
        properties: {
          ...options.properties,
          responseTopic,
          correlationData,
        },
      })

      try {
        return await promise
      } catch (err) {
        // Only retry the timeout error class — any other failure (app.stop,
        // broker errors, …) is propagated immediately so callers don't get
        // multiplied non-idempotent retries.
        if (!(err instanceof RpcTimeoutError)) throw err
        lastTimeout = err
        if (attempt < retries && retryDelay > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelay))
        }
      }
    }
    throw lastTimeout ?? new RpcTimeoutError(perAttemptTimeout, '<unknown>')
  }

  async publish(topic: string, payload: MqttPayload, options?: PublishOptions): Promise<void> {
    await this.ready()
    const dispatcher = this.requireDispatcher()
    const start = process.hrtime.bigint()
    let result: 'ok' | 'error' = 'ok'
    let errorPhase: 'publish' | undefined

    // Mutable view passed through onBeforePublish hooks. Shallow copy so
    // caller-supplied options aren't mutated by hook side effects.
    const hookCtx = { topic, payload, options: { ...(options ?? {}) } }
    let finalTopic = topic

    try {
      if (this.beforePublishHooks.length > 0) {
        try {
          for (const hook of this.beforePublishHooks) {
            await hook(hookCtx)
          }
        } catch (error) {
          await dispatcher.reportError({ error, topic, phase: 'publish', payload })
          result = 'error'
          errorPhase = 'publish'
          throw error
        }
        finalTopic = hookCtx.topic
      }

      const route = dispatcher.findOutboundRoute(finalTopic)
      if (route?.schema) {
        try {
          await validatePayload(route.schema, toPayloadBuffer(hookCtx.payload), finalTopic)
        } catch (error) {
          await dispatcher.reportError(
            {
              error,
              topic: finalTopic,
              phase: 'publish',
              payload: hookCtx.payload,
              route: { pattern: route.pattern, meta: route.meta },
            },
            route,
          )
          result = 'error'
          errorPhase = 'publish'
          throw error
        }
      }
      try {
        await this.requireBroker().publish(finalTopic, hookCtx.payload, hookCtx.options)
      } catch (err) {
        result = 'error'
        throw err
      }
    } finally {
      await dispatcher.emitMetric({
        type: 'publish',
        topic: finalTopic,
        durationMs: Number(process.hrtime.bigint() - start) / 1_000_000,
        result,
        errorPhase,
      })
    }
  }

  async dispatch(message: BrokerMessage<TState['principal']>): Promise<boolean> {
    await this.ready()
    return this.requireDispatcher().dispatch(message)
  }

  async canSubscribe(input: SubscribeCheckInput<TState['principal']>): Promise<SubscribeCheckResult> {
    await this.ready()
    return this.requireDispatcher().canSubscribe(input)
  }

  getRoutes(): readonly TopicRoute<TState>[] {
    return this.routes
  }

  private async initialize(): Promise<void> {
    await Promise.all(this.setupTasks)
    this.resolveRouteSchemas()
    this.dispatcher = new Dispatcher<TState>({
      routes: this.routes,
      middleware: this.middleware,
      createContext: (input) => this.createContext(input),
      appErrorHandlers: this.errorHandlers,
      metricHandlers: this.metricHandlers,
      logger: this.loggerImpl,
      interceptRpc: (message) => this.rpc.consume(message),
    })
  }

  private resolveRouteSchemas(): void {
    for (const route of this.routes) {
      // Standard Schema was already resolved by the router.
      if (route.schema) continue
      const raw = route.userSchema
      if (raw === undefined || raw === null) continue
      // Defensive: a route could have a raw schema that's actually Standard.
      if (isStandardSchema(raw)) {
        route.schema = raw
      } else {
        for (const provider of this.schemaProviders) {
          if (provider.detect(raw)) {
            route.schema = wrapSchemaProvider(provider, raw)
            break
          }
        }
      }
      if (route.schema && route.explicitValidate === undefined) {
        route.validate = 'inbound'
      }
    }
  }

  private createContext(input: ContextFactoryInput<TState>) {
    const { message, route, params } = input
    const userProperties = readPacketProperties(message.packet)?.userProperties

    return {
      app: this,
      topic: message.topic,
      params,
      payload: message.payload,
      body: undefined as unknown,
      clientId: message.clientId,
      principal: message.principal as TState['principal'],
      services: this.services as NonNullable<TState['services']>,
      packet: message.packet,
      userProperties,
      route: {
        pattern: route.pattern,
        meta: route.meta,
      },
      publish: async (topic: string, payload: MqttPayload, options?: PublishOptions) => {
        await this.publish(topic, payload, options)
      },
      reply: async (payload: MqttPayload, options?: Omit<PublishOptions, 'properties'>) => {
        const properties = readPacketProperties(message.packet)
        const responseTopic = properties?.responseTopic
        if (!responseTopic) {
          throw new Error(
            `ctx.reply() called on topic "${message.topic}" but the inbound packet has no responseTopic property`,
          )
        }
        const correlationData = properties.correlationData
        await this.publish(responseTopic, payload, {
          qos: options?.qos,
          retain: options?.retain,
          properties: correlationData ? { correlationData } : undefined,
        })
      },
    }
  }

  private requireDispatcher(): Dispatcher<TState> {
    if (!this.dispatcher) throw new Error('MqttApp runtime is not initialized')
    return this.dispatcher
  }

  private requireBroker(): MqttBrokerAdapter<TState['principal']> {
    if (!this.brokerAdapter) throw new Error('MqttApp requires a broker adapter before listen() or publish()')
    return this.brokerAdapter
  }
}
