# 连接管理与持续授权

本页的 Aedes 示例适用于 `@mqttkit/core` 0.2.3 和 `@mqttkit/aedes` 0.3.0-beta.1。

应用通过 `MqttApp` 操作本节点连接，不需要访问 Aedes Client。认证 principal、metadata 应只包含可公开的身份数据，不要返回密码、token、原始认证响应或 SDK 对象。连接快照不包含 CONNECT packet、username、password 或底层 Client；principal/metadata 使用结构化克隆，必须能被 `structuredClone` 处理。

## 公开 API

- `app.getConnections(filter?)`：返回认证完成且尚未关闭的连接快照。包含唯一 `id`、可复用的 MQTT `clientId`、principal、`expiresAt`（Unix 毫秒）、metadata、`connectedAt`、`protocolVersion` 和 transport。
- `await app.disconnect(id)`：关闭这个连接，等待 Broker 关闭回调。已消失返回 false；并发重复调用等待同一次关闭。不会按 clientId 误操作后来重连的连接。
- `await app.disconnectConnections(filter?)`：对调用时的快照批量断连，返回成功关闭数；不是阻止新连接的原子封禁操作。注销全部会话时，先在应用身份服务撤销凭据，再断连。
- `app.onAuthorizeDelivery(check)`：同步、默认全部通过的投递授权链。每个 check 必须返回 true 才放行；异常、错误返回值均拒绝。通过 `{ connection, topic }` 检查本地 ACL 快照，无须访问 Broker 对象。注册此钩子但适配器不支持时，listen 明确抛出 `UnsupportedCapabilityError`。查询/断连能力不支持时也明确报错。
- `app.on('authenticated' | 'client' | 'clientReady' | 'clientDisconnect', handler)`：事件包含 `connectionId`、clientId 和安全 principal。authenticated 代表认证完成，不代表协议握手完成；clientReady 代表 Broker 就绪。事件通知不是阻塞式认证/授权钩子，异步观察者完成顺序不保证，抛错不改变认证结果。

```ts
import { MqttApp, router } from '@mqttkit/core'
import { aedes } from '@mqttkit/aedes'

type State = { principal?: { uid: string } }
const deniedChannels = new Set<string>()
const app = new MqttApp<State>()
  .use(aedes<State>({
    tcp: { port: 1883 },
    // 示例认证；生产替换为应用自己的 token 校验。
    authenticateConnection: ({ username, password }) =>
      username && password?.toString() === 'demo-password'
        ? { principal: { uid: username }, expiresAt: Date.now() + 60_000,
            metadata: { provider: 'demo' } }
        : false,
  }))
  .use(router<State>().topic('channels/:id', {
    subscribe: ({ principal }) => Boolean(principal),
  }))
  .onAuthorizeDelivery(({ connection, topic }) =>
    Boolean(connection.principal) &&
    !deniedChannels.has(`${connection.principal!.uid}:${topic}`))

await app.listen()
const tabs = app.getConnections(c => c.principal?.uid === 'alice')
// 撤销一个频道立即影响后续经过投递授权点的消息，其他频道不受影响。
deniedChannels.add('alice:channels/private')
await app.disconnectConnections(c => c.principal?.uid === 'alice')
```

已有 `authenticate` 继续直接返回 principal。需要有效期或 metadata 时改用 `authenticateConnection`，返回 `{ principal, expiresAt?, metadata? } | false`；两者不能同时设置。不要把这个包裹对象返回给旧 authenticate，否则它会被视为 principal。

## 统一巡检与过期

框架不为每个连接创建定时器。Aedes 在入站 PUBLISH、SUBSCRIBE 以及出站投递时检查 expiresAt，过期则拒绝并关闭；没有流量的空闲连接由应用集中巡检关闭。例如在已有调度器中调用：

```ts
const now = Date.now()
await app.disconnectConnections(c => c.expiresAt !== undefined && c.expiresAt <= now)
// 可先批量读取身份服务，再按快照中的 connection id 关闭已撤销身份。
const invalidIds = new Set(app.getConnections()
  .filter(c => c.principal?.uid === 'revoked-user').map(c => c.id))
await app.disconnectConnections(c => invalidIds.has(c.id))
```

持续凭据校验、巡检频率、撤销集合、重试、集中任务的启动/取消归应用负责，复用 `onStart`/`onStop` 即可。过期后需要客户端重连并重新认证，未实现 MQTT 5 AUTH 在线重认证。

## 撤销边界与持久 Session

投递钩子检查具体消息 topic，覆盖旧订阅、通配符订阅、保留消息，以及当前锁定 Aedes 2.0.0-beta.1 的持久 Session 离线 PUBLISH 恢复路径。被拒绝的恢复消息由 Aedes 从队列清理。既有订阅不必移除即可停止相应频道投递，其他频道可继续；新订阅是否允许仍由 route subscribe policy 决定。应用应同时更新两处策略。

断连不删除持久 Session。应用 ACL/撤销状态必须在重连和进程重启后仍有效；仅记录旧 connection id 无法约束新连接。离线时消息可能继续排队，重连时才检查新 principal 和当前 ACL。不存在事务式队列擦除接口；若权限在恢复前重新授予，尚未检查的消息可能再次允许投递。

撤销在下一次投递授权检查生效。已经通过检查、排入 Broker 写任务、持久化发送任务、写入 TCP/WebSocket、送达或客户端已确认的消息无法撤回。QoS 2 已进入 PUBREL 阶段的协议交换也不会被该 PUBLISH 钩子撤回。对高度敏感的数据应配合短期身份、客户端业务校验/加密，不能把断连当作远程删除。

此注册表仅限本节点，不包含离线 Session、集群节点或跨节点路由。

## 已验证协议范围

针对锁定的 Aedes **2.0.0-beta.1** 与 mqtt.js **5.15.1**：

| 场景 | MQTT 3.1.1 | MQTT 5 |
| --- | --- | --- |
| TCP 连接、认证、QoS 1 收发 | 已验证 | 已验证 |
| Node mqtt.js over WebSocket、QoS 1 往返 | 已验证 | 已验证 |
| 认证失败、SUBSCRIBE 拒绝 | 连接失败 / SUBACK 失败 | 连接失败 / SUBACK 失败 |
| QoS 1 PUBLISH 拒绝 | 关闭连接，无负 PUBACK | 失败 PUBACK |
| 多连接、接管、主动关闭、重连认证 | 已验证 | 认证/恢复已验证 |
| 持久离线队列权限过滤 | 已验证 | 已验证 |
| userProperties 实际网络投递 | 不适用 | 已验证 |

这不是 MQTT 5 完整一致性认证。Aedes 声明 shared subscriptions 不可用，真实客户端 SUBSCRIBE 会被拒绝；核心识别 `$share` 的 policy 语法不代表适配器支持分组投递。增强 AUTH、Topic Alias、QoS 2 完整交互、重叠订阅 identifiers、所有 MQTT 5 properties 和流量限制未在本轮完整验证；不要据此宣称完整支持。协议版本由客户端显式选择，测试没有降级重试。

## 迁移

核心适配器契约新增的能力均可选；已有适配器可继续运行，只在使用未实现能力时明确报错。Aedes 的 principal 现在要求可结构化克隆，使用类实例/函数的应用应改为安全数据对象；显式类型化的应用应为 `new AedesBrokerAdapter<Principal>()` 标注身份类型。Aedes 独占 authenticate、authorizePublish、authorizeSubscribe、authorizeForward 钩子，实例不要同时供其他应用使用。
