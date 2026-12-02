# Kafka Bridge

mqttkit does not include a Kafka client. The recommended approach is to inject Kafka producers and consumers as business services, then connect both sides with MQTT topic routes.

## MQTT -> Kafka

```ts
type Kafka = {
  produce(topic: string, value: Buffer, key: string): Promise<void>
}

const app = new MqttApp<{ services: { kafka: Kafka } }>()
  .decorate('kafka', kafka)
  .use(aedes({ tcp: { port: 1883 } }))
  .use(
    router<{ services: { kafka: Kafka } }>().topic('devices/:uid/events', {
      async onMessage(ctx) {
        await ctx.services.kafka.produce('device.events', ctx.payload, ctx.params.uid)
      },
    }),
  )
```

## Kafka -> MQTT -> Client

When the Kafka consumer receives a message, call `app.publish()` to publish to an MQTT topic. Aedes handles delivery to MQTT clients that subscribed to that topic.

Path:

```text
Kafka consumer
  -> app.publish('server/:uid/commands')
  -> @mqttkit/aedes
  -> Aedes broker
  -> MQTT client subscription
```

```ts
kafka.onCommands(async (message) => {
  await app.publish(`server/${message.key}/commands`, message.value, { qos: 1 })
})
```

The corresponding route must allow clients to subscribe:

```ts
router().topic('server/:uid/commands', {
  subscribe: ({ params, principal }) => params.uid === principal?.uid,
})
```

On the client side, this is a normal MQTT subscription:

```ts
const client = mqtt.connect('mqtt://localhost:1885')

client.on('connect', () => {
  client.subscribe('server/demo/commands', { qos: 1 })
})

client.on('message', (topic, payload) => {
  console.log(topic, payload.toString())
})
```

## Full Example

See `examples/kafka-bridge`:

```bash
bun run --cwd examples/kafka-bridge dev
```

The example is an in-memory simulation; it prints simulated commits and MQTT deliveries.

## Completion, failure and backpressure

`await app.publish()` resolves when the adapter's broker publish callback completes.
It means local broker processing has completed, including persistence/fan-out work covered
by that callback. It does not guarantee a subscriber exists, all clients PUBACKed, or
client business processing succeeded. A rejection can occur after partial fan-out; retries
can duplicate messages. Carry command IDs and use application acknowledgements if needed.

Schema/hook errors and broker callback errors reject the promise. The Aedes adapter rejects
publishes outside its running lifecycle and rejects overload beyond `maxPendingPublishes`
(default 128). Await publishes serially or bound concurrency; this is a pending-callback cap,
not a bound on broker persistence, socket buffers, Kafka backlog or downstream clients.

Start consumer tasks from onStart without awaiting their entire lifetime. OnStop cancels
intake and awaits the task before the broker closes; hooks run in reverse registration order.
Cleanup continues through failing hooks and then reports AggregateError. There is no automatic
Kafka offset management, background consumer supervisor or end-to-end delivery transaction.

The current example is an explicitly labelled **in-memory simulation**, with no Kafka SDK
or Kafka broker connection. It emits two valid commands and a poison record, validates the
key and JSON, maps keys to MQTT topics, retries publishes twice, and advances its simulated
offset only after processing. Poison records are explicitly discarded; replace this with
awaited durable dead-letter storage in production. A real SDK consumer should await the same
handler, commit only after success, stop polling on shutdown and await its in-flight task.
Never commit on exhausted publish retries; redelivery must be idempotent.

```bash
bun run examples/kafka-bridge/src/index.ts --once
SIMULATE_PUBLISH_FAILURES=1 bun run examples/kafka-bridge/src/index.ts --once
# Three failures exhaust retries: exits nonzero, no offset commit for that record.
SIMULATE_PUBLISH_FAILURES=3 bun run examples/kafka-bridge/src/index.ts --once
```

Without --once, the simulation remains running after its finite records until SIGINT/SIGTERM.
This verifies framework integration, not Kafka SDK compatibility or production Kafka delivery.
