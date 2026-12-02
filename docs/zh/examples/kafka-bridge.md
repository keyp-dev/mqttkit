# Kafka Bridge

Kafka → MQTT 消费流程的可运行内存模拟（不连接 Kafka、无 Kafka SDK）。演示校验、Topic 映射、发布背压、重试、偏移提交和优雅停止。

```bash
bun run --cwd examples/kafka-bridge dev
```

## 源码

<<< ../../../examples/kafka-bridge/src/index.ts

[在 GitHub 查看](https://github.com/keyp-dev/mqttkit/tree/main/examples/kafka-bridge) · [Kafka Bridge 指南](../kafka-bridge)
