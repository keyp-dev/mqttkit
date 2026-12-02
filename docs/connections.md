# Connections and continuous authorization

The Aedes examples on this page target `@mqttkit/core` 0.2.3 and
`@mqttkit/aedes` 0.3.0-beta.1.

Use `app.getConnections(filter?)`, `await app.disconnect(connectionId)` and
`await app.disconnectConnections(filter?)` to manage local authenticated connections.
Connection IDs identify a transport instance; clientId can be reused. Filters receive
snapshots with principal, expiry (epoch milliseconds), safe metadata, protocol version,
transport and creation time. Never include passwords or bearer tokens in principal or
metadata. Identity data must be structured-cloneable. Legacy authenticate still returns
a principal; use the mutually exclusive authenticateConnection option for
`{ principal, expiresAt?, metadata? } | false`.

`authenticated`, `client`, `clientReady` and `clientDisconnect` events expose connectionId.
Observers are asynchronous notifications, not authorization gates. Unsupported adapter
operations throw UnsupportedCapabilityError; delivery authorization requires explicit
adapter support at listen time.

```ts
const tabs = app.getConnections(c => c.principal?.uid === 'alice')
await app.disconnectConnections(c => c.principal?.uid === 'alice')
await app.disconnectConnections(c => c.expiresAt !== undefined && c.expiresAt <= Date.now())
```

Revoke credentials in your identity system before disconnecting all sessions: this is
a snapshot operation, not an atomic ban on new connections. Applications own centralized
inspection and scheduling via existing onStart/onStop hooks. No per-connection polling
is created. Expiry is checked on publish, subscribe and delivery; idle expired connections
need an application sweep. Reconnect performs fresh authentication.

Register `app.onAuthorizeDelivery(({ connection, topic }) => boolean)` against a synchronous
local ACL snapshot. Checks must return true; throws deny. This gate covers existing and
wildcard subscriptions, retained delivery and restored offline PUBLISH messages in the
locked Aedes 2.0.0-beta.1. Rejected restored messages are cleared by Aedes. Update subscribe
policy too. Disconnect preserves persistent sessions; maintain ACL and identity revocation
across reconnects and restarts. Offline messages can still queue and are checked on replay;
there is no transactional queue erasure. Regranting access before replay can permit them.
Messages already past the authorization gate, scheduled for writing, on the wire, delivered,
acknowledged, or in a QoS 2 PUBREL exchange cannot be recalled.

Real mqtt.js 5.15.1 clients verify MQTT 3.1.1 and MQTT 5 TCP connections, authentication,
subscription rejection, QoS 1 delivery, persisted queue filtering and reauthentication.
Node clients verify WebSocket QoS 1 round trips on both versions. MQTT 5 userProperties
are checked on the wire. Publish denial closes MQTT 3.1.1 connections; MQTT 5 returns a
negative PUBACK. Shared subscriptions are unavailable in Aedes (core policy parsing is
not broker support). This is not full MQTT 5 conformance: enhanced AUTH, Topic Alias,
all properties, overlapping subscription identifiers and complete QoS 2 behavior have not
been certified here. No protocol downgrade is attempted.

Existing adapters keep working: new management methods are optional. Specify the principal
generic on explicitly typed adapters. Replace non-cloneable identities with safe data
objects. Aedes instances must not be shared with another app owning the authorization hooks.
See the [complete guide and examples](./zh/connections).
