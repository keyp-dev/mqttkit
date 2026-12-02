# Kafka Bridge

mqttkit 不内置 Kafka client。推荐把 Kafka producer / consumer 作为业务服务注入，然后用 MQTT topic route 连接两边。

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

Kafka consumer 收到消息后，调用 `app.publish()` 发送到 MQTT topic。后续投递由 Aedes broker 负责，已订阅该 topic 的 MQTT client 会收到消息。

线路：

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

对应 route 需要允许 client 订阅：

```ts
router().topic('server/:uid/commands', {
  subscribe: ({ params, principal }) => params.uid === principal?.uid,
})
```

客户端侧就是普通 MQTT 订阅：

```ts
const client = mqtt.connect('mqtt://localhost:1885')

client.on('connect', () => {
  client.subscribe('server/demo/commands', { qos: 1 })
})

client.on('message', (topic, payload) => {
  console.log(topic, payload.toString())
})
```

## 完整示例

查看 `examples/kafka-bridge`：

```bash
bun run --cwd examples/kafka-bridge dev
```

示例提供有限的内存模拟记录，并打印模拟提交和 MQTT 收发结果。

## 发布完成、失败与背压

`await app.publish()` 在适配器的 Broker publish callback 完成时 resolve，表示本地 Broker 处理完成，范围以 callback 覆盖的持久化/扇出操作为准。不保证存在订阅者、所有客户端已 PUBACK，更不代表客户端业务处理成功。失败可能发生在部分扇出之后，重试可能重复；业务需使用 command id 和单独业务回执。

schema/hook 错误、Broker callback 错误都会 reject。Aedes 在未启动/停止后拒绝发布；待完成 callback 达到 `maxPendingPublishes`（默认 128）时拒绝额外发布，应用应串行 await 或限制并发。这不限制持久队列、socket buffer、Kafka backlog 或下游客户端积压。默认值是新增的过载行为；此前大量并发发布的应用应限制并发或调整这个正整数选项。

复用 onStart 启动消费任务，但不要等待常驻 run() 全部结束。onStop 停止拉取并等待任务退出，然后 Broker 才关闭。停止钩子逆序运行，即使某个清理失败仍继续其他清理，最后报告 AggregateError。任务监控、偏移提交与业务回执由应用负责。

当前可运行示例明确为**内存模拟**，没有连接 Kafka 服务，没有使用 Kafka SDK。模拟源提供两条有效命令及一条无效记录，演示 key/JSON 校验、Topic 映射、串行背压、最多两次重试、处理后提交模拟 offset。无效消息明确丢弃；生产应先等待持久 dead-letter 写入，再提交。真实 SDK 的 consumer 应等待相同处理函数、成功后提交、停止拉取并等待在途任务；发布重试耗尽不提交，依靠幂等处理再次消费。

```bash
bun run examples/kafka-bridge/src/index.ts --once
SIMULATE_PUBLISH_FAILURES=1 bun run examples/kafka-bridge/src/index.ts --once
# 三次失败耗尽重试，非零退出且不提交该记录：
SIMULATE_PUBLISH_FAILURES=3 bun run examples/kafka-bridge/src/index.ts --once
```

不加 --once 时，有限模拟记录处理完后保持运行，直到 SIGINT/SIGTERM。此示例验证框架接入流程，不代表验证了真实 Kafka SDK。
