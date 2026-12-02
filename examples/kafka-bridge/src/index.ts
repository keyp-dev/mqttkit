/** Runnable SIMULATION: no Kafka broker or Kafka SDK is used by this example. */
import { setTimeout as delay } from 'node:timers/promises'
import { aedes } from '@mqttkit/aedes'
import { connectAsync } from 'mqtt'
import { MqttApp, router } from '@mqttkit/core'

type Record = { offset: number; key: string; value: Buffer }

// Replace this source with your SDK's consumer. Awaiting the handler provides
// one-record-at-a-time backpressure. An offset advances only after it returns.
class SimulatedKafkaConsumer {
  committed = -1
  async run(handle: (record: Record) => Promise<void>, signal: AbortSignal) {
    const records: Record[] = [
      { offset: 0, key: 'demo', value: Buffer.from('{"action":"sync"}') },
      { offset: 1, key: '../invalid', value: Buffer.from('invalid JSON') },
      { offset: 2, key: 'demo', value: Buffer.from('{"action":"refresh"}') },
    ]
    for (const record of records) {
      if (signal.aborted) break
      await handle(record)
      this.committed = record.offset
      console.log('SIMULATED offset committed', this.committed)
    }
    if (!process.argv.includes('--once')) {
      await delay(2 ** 30, undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error
      })
    }
  }
}

const source = new SimulatedKafkaConsumer()
const abort = new AbortController()
let task: Promise<void> | undefined
let demoClient: Awaited<ReturnType<typeof connectAsync>> | undefined
const app = new MqttApp()
  .use(aedes({ tcp: { port: Number(process.env.MQTT_PORT ?? 1885) } }))
  .use(router().topic('server/:uid/commands'))

// Demo-only failure injection to exercise retries without a Kafka SDK.
let simulatedFailures = Number(process.env.SIMULATE_PUBLISH_FAILURES ?? 0)
app.onBeforePublish(() => {
  if (simulatedFailures-- > 0) throw new Error('SIMULATED publish failure')
})

async function consume(record: Record): Promise<void> {
  let command: { action: string }
  try {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(record.key)) throw new Error('invalid device key')
    const body: unknown = JSON.parse(record.value.toString('utf8'))
    if (!body || typeof body !== 'object' || !('action' in body) ||
        typeof body.action !== 'string' || !['sync', 'refresh'].includes(body.action)) {
      throw new Error('invalid command')
    }
    command = { action: body.action }
  } catch {
    // Production: await durable dead-letter storage BEFORE advancing the offset.
    // This simulation explicitly discards poison records; it logs no raw payload.
    console.warn('SIMULATED dead-letter discard', { offset: record.offset })
    return
  }
  for (let attempt = 0; ; attempt++) {
    if (abort.signal.aborted) throw new Error('consumer stopped before publish')
    try {
      await app.publish(`server/${record.key}/commands`, command, { qos: 1 })
      return
    } catch (error) {
      // No offset commit on exhausted retries. Real Kafka will redeliver;
      // use application command IDs because retries can produce duplicates.
      if (attempt >= 2 || abort.signal.aborted) throw error
      console.warn('MQTT publish failed; retrying', { offset: record.offset, attempt: attempt + 1 })
      await delay(100 * 2 ** attempt, undefined, { signal: abort.signal })
    }
  }
}

app.onStart(async () => {
  demoClient = await connectAsync(`mqtt://localhost:${process.env.MQTT_PORT ?? 1885}`, {
    clientId: 'simulated-kafka-demo', reconnectPeriod: 0,
  })
  demoClient.on('message', (topic, payload) => console.log('MQTT received', topic, payload.toString()))
  await demoClient.subscribeAsync('server/demo/commands', { qos: 1 })
  // Do not await a long-running consumer inside onStart.
  task = source.run(consume, abort.signal)
  void task.catch(() => {
    if (!abort.signal.aborted) {
      console.error('Consumer failed; offset remains uncommitted')
      process.exitCode = 1
    }
    void shutdown()
  })
})
app.onStop(async () => {
  abort.abort()
  try { await task } catch (error) { if (!abort.signal.aborted) throw error }
  await demoClient?.endAsync()
})

let stopping: Promise<void> | undefined
function shutdown(): Promise<void> {
  return stopping ??= app.stop().catch(() => { process.exitCode = 1 })
}
process.once('SIGINT', () => { void shutdown() })
process.once('SIGTERM', () => { void shutdown() })
await app.listen()
console.log('SIMULATED Kafka → MQTT bridge (no Kafka SDK/broker)')
if (process.argv.includes('--once')) {
  await task?.catch(() => {})
  // Allow the demo subscriber to print deliveries before ending its transport.
  await delay(100)
  await shutdown()
}
