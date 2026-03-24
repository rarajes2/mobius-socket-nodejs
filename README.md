# mobius-socket-nodejs

A Node.js testing server built with Express and the `ws` library. It exposes a **WSS (WebSocket Secure)** endpoint for real-time notifications with acknowledgment/retry logic, and REST endpoints for triggering notifications and inspecting server state.

---

## Installation

```bash
# 1. Install dependencies
npm install

# 2. Generate self-signed TLS certificates (required for WSS)
npm run generate-certs
```

This creates `certs/server.key` and `certs/server.cert` valid for 365 days.

## Running the server

```bash
npm start
```

The server starts on **https://localhost:8443** by default.

### Environment variables

| Variable        | Default | Description                                    |
| --------------- | ------- | ---------------------------------------------- |
| `PORT`          | `8443`  | HTTPS port the server binds to                 |
| `ACK_TIMEOUT_MS`| `5000`  | Milliseconds to wait for an ack before retrying|
| `MAX_RETRIES`   | `3`     | Maximum retry attempts per notification        |

Example with overrides:

```bash
PORT=9443 ACK_TIMEOUT_MS=3000 MAX_RETRIES=5 npm start
```

### Development mode (auto-reload)

```bash
npm run dev
```

Uses Node.js `--watch` to restart the server on file changes.

---

## API Reference

### REST Endpoints

All REST endpoints use HTTPS. Since the server uses a self-signed certificate, you may need to pass `-k` (insecure) with curl or configure your client to trust the cert.

---

#### `POST /notify`

Sends a notification to all connected WebSocket clients. The server expects an acknowledgment from each client for every notification sent. If no ack is received within the timeout window, the notification is retried up to `MAX_RETRIES` times.

**Request body** (JSON):

```json
{
  "id": "notif-001",
  "payload": {
    "title": "Deployment Complete",
    "message": "Service v2.1.0 is live"
  }
}
```

| Field     | Type   | Required | Description                              |
| --------- | ------ | -------- | ---------------------------------------- |
| `id`      | string | Yes      | Unique identifier for the notification   |
| `payload` | object | Yes      | Arbitrary data to deliver to clients     |

**Response** (`202 Accepted`):

```json
{
  "message": "Notification dispatched",
  "notificationId": "notif-001",
  "deliveries": [
    {
      "clientId": "c4f2e8a0-...",
      "trackingId": "a1b2c3d4-..."
    }
  ],
  "ackTimeoutMs": 5000,
  "maxRetries": 3
}
```

**Error responses**:

- `400` — Missing `id` or `payload` in the request body.
- `503` — No WebSocket clients are currently connected.

**Example**:

```bash
curl -k -X POST https://localhost:8443/notify \
  -H "Content-Type: application/json" \
  -d '{"id": "notif-001", "payload": {"title": "Hello", "message": "World"}}'
```

---

#### `GET /clients`

Lists all currently connected WebSocket clients.

**Response** (`200 OK`):

```json
{
  "count": 2,
  "clients": [
    { "clientId": "c4f2e8a0-...", "readyState": 1 },
    { "clientId": "d5a3f9b1-...", "readyState": 1 }
  ]
}
```

**Example**:

```bash
curl -k https://localhost:8443/clients
```

---

#### `GET /pending`

Lists all notifications that are still waiting for acknowledgment.

**Response** (`200 OK`):

```json
{
  "count": 1,
  "pending": [
    {
      "trackingId": "a1b2c3d4-...",
      "notificationId": "notif-001",
      "clientId": "c4f2e8a0-...",
      "attempts": 2,
      "resolved": false
    }
  ]
}
```

**Example**:

```bash
curl -k https://localhost:8443/pending
```

---

#### `GET /health`

Health check endpoint.

**Response** (`200 OK`):

```json
{
  "status": "ok",
  "uptime": 123.456,
  "connectedClients": 1,
  "pendingAcks": 0,
  "timestamp": "2026-03-23T12:00:00.000Z"
}
```

**Example**:

```bash
curl -k https://localhost:8443/health
```

---

### WebSocket Endpoint

**URL**: `wss://localhost:8443/ws`

Connect using any WebSocket client. Since the server uses a self-signed cert, the client must be configured to accept it (e.g., `rejectUnauthorized: false` in Node.js `ws` client).

---

#### Connection

On connection the server sends a welcome message:

```json
{
  "type": "welcome",
  "clientId": "c4f2e8a0-...",
  "message": "Connected to WSS server",
  "timestamp": "2026-03-23T12:00:00.000Z"
}
```

---

#### Messages the server sends to clients

##### Notification

Sent when a `POST /notify` request is made. The client **must** acknowledge each notification.

```json
{
  "type": "notification",
  "id": "notif-001",
  "trackingId": "a1b2c3d4-...",
  "payload": { "title": "Hello", "message": "World" },
  "timestamp": "2026-03-23T12:00:00.000Z"
}
```

##### Response (to a client request)

Sent in reply to a `request` message from the client. The `requestId` matches the one the client sent, so responses can be correlated. **No acknowledgment is expected** for responses.

```json
{
  "type": "response",
  "requestId": "req-42",
  "status": "ok",
  "data": { "message": "pong" },
  "timestamp": "2026-03-23T12:00:00.000Z"
}
```

##### Error

Sent when the server cannot process a client message.

```json
{
  "type": "error",
  "message": "Invalid JSON"
}
```

---

#### Messages the client sends to the server

##### Acknowledgment

The client **must** send an ack for every received notification. Include both `id` and `trackingId` from the notification.

```json
{
  "type": "ack",
  "id": "notif-001",
  "trackingId": "a1b2c3d4-..."
}
```

If no ack is received within the timeout, the server retries (up to `MAX_RETRIES` times). Each retry re-sends the same notification envelope.

##### Request

The client can send a request to the server. The `requestId` is echoed back in the response so the client can match it.

```json
{
  "type": "request",
  "requestId": "req-42",
  "action": "ping",
  "data": {}
}
```

**Available actions**:

| Action        | Description                                       |
| ------------- | ------------------------------------------------- |
| `ping`        | Returns `{ "message": "pong" }`                   |
| `echo`        | Returns `{ "echo": <data> }` — echoes back `data` |
| `server-time` | Returns the current server time                    |
| `status`      | Returns connected client count and pending ack count|

---

## Message flow diagrams

### Notification with acknowledgment

```
REST Client                Server                WS Client
    |                        |                       |
    |-- POST /notify ------->|                       |
    |<-- 202 Accepted -------|                       |
    |                        |-- notification ------->|
    |                        |<-- ack ---------------|
    |                        |   (resolved)          |
```

### Notification with retry

```
REST Client                Server                WS Client
    |                        |                       |
    |-- POST /notify ------->|                       |
    |<-- 202 Accepted -------|                       |
    |                        |-- notification ------->|
    |                        |   (no ack, timeout)   |
    |                        |-- notification ------->|  (retry 1)
    |                        |   (no ack, timeout)   |
    |                        |-- notification ------->|  (retry 2)
    |                        |<-- ack ---------------|
    |                        |   (resolved)          |
```

### WebSocket request/response

```
WS Client                  Server
    |                        |
    |-- request (requestId) ->|
    |<-- response (requestId)-|
    |   (no ack needed)      |
```

---

## Quick test with wscat

```bash
# In terminal 1 — start the server
npm start

# In terminal 2 — connect a WebSocket client
npx wscat -c wss://localhost:8443/ws --no-check

# Send a ping request
{"type":"request","requestId":"req-1","action":"ping"}

# In terminal 3 — send a notification via REST
curl -k -X POST https://localhost:8443/notify \
  -H "Content-Type: application/json" \
  -d '{"id":"n1","payload":{"msg":"hello"}}'

# Back in terminal 2 — you should see the notification, send an ack
{"type":"ack","id":"n1","trackingId":"<trackingId from notification>"}
```
