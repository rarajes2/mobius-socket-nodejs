"use strict";

const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const express = require("express");
const { WebSocketServer } = require("ws");
const { randomUUID } = require("node:crypto");

const HTTPS_PORT = Number(process.env.PORT) || 8443;
const ACK_TIMEOUT_MS = Number(process.env.ACK_TIMEOUT_MS) || 5000;
const MAX_RETRIES = Number(process.env.MAX_RETRIES) || 3;

const CERT_DIR = path.join(__dirname, "..", "certs");
const TLS_OPTIONS = {
  key: fs.readFileSync(path.join(CERT_DIR, "server.key")),
  cert: fs.readFileSync(path.join(CERT_DIR, "server.cert")),
};

const app = express();
app.use(express.json());

const httpsServer = https.createServer(TLS_OPTIONS, app);

const wss = new WebSocketServer({ server: httpsServer, path: "/ws" });

const connectedClients = new Map();

const pendingAcks = new Map();

function broadcastNotification(notification) {
  const results = [];

  for (const [clientId, ws] of connectedClients) {
    if (ws.readyState !== ws.OPEN) continue;

    const trackingId = randomUUID();
    const envelope = {
      type: "notification",
      id: notification.id,
      trackingId,
      payload: notification.payload,
      timestamp: new Date().toISOString(),
    };

    const ackState = {
      clientId,
      envelope,
      attempts: 0,
      timer: null,
      resolved: false,
    };

    pendingAcks.set(trackingId, ackState);
    sendWithRetry(ws, ackState, trackingId);

    results.push({ clientId, trackingId });
  }

  return results;
}

function sendWithRetry(ws, ackState, trackingId) {
  if (ackState.resolved) return;

  ackState.attempts += 1;

  if (ws.readyState !== ws.OPEN) {
    cleanupAck(trackingId);
    return;
  }

  const attempt = ackState.attempts;
  console.log(
    `[notify] Sending trackingId=${trackingId} to client=${ackState.clientId} (attempt ${attempt}/${MAX_RETRIES + 1})`
  );

  ws.send(JSON.stringify(ackState.envelope));

  ackState.timer = setTimeout(() => {
    if (ackState.resolved) return;

    if (ackState.attempts <= MAX_RETRIES) {
      console.log(
        `[notify] No ack for trackingId=${trackingId}, retrying...`
      );
      sendWithRetry(ws, ackState, trackingId);
    } else {
      console.log(
        `[notify] Max retries exhausted for trackingId=${trackingId}`
      );
      cleanupAck(trackingId);
    }
  }, ACK_TIMEOUT_MS);
}

function handleAck(id, trackingId) {
  const ackState = pendingAcks.get(trackingId);
  if (!ackState) return false;

  if (ackState.envelope.id !== id) {
    console.log(
      `[ack] Mismatched id for trackingId=${trackingId}: expected=${ackState.envelope.id}, got=${id}`
    );
    return false;
  }

  ackState.resolved = true;
  cleanupAck(trackingId);
  console.log(`[ack] Received ack for trackingId=${trackingId}`);
  return true;
}

function cleanupAck(trackingId) {
  const ackState = pendingAcks.get(trackingId);
  if (ackState?.timer) {
    clearTimeout(ackState.timer);
  }
  pendingAcks.delete(trackingId);
}

function handleClientRequest(ws, clientId, message) {
  const { requestId, action, data } = message;

  console.log(
    `[request] clientId=${clientId} requestId=${requestId} action=${action}`
  );

  const response = {
    type: "response",
    requestId,
    status: "ok",
    data: processAction(action, data),
    timestamp: new Date().toISOString(),
  };

  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(response));
  }
}

function processAction(action, data) {
  switch (action) {
    case "ping":
      return { message: "pong" };
    case "echo":
      return { echo: data };
    case "server-time":
      return { serverTime: new Date().toISOString() };
    case "status":
      return {
        connectedClients: connectedClients.size,
        pendingNotifications: pendingAcks.size,
      };
    default:
      return { message: `Unknown action: ${action}` };
  }
}

wss.on("connection", (ws, req) => {
  const clientId = randomUUID();
  connectedClients.set(clientId, ws);

  console.log(
    `[ws] Client connected: ${clientId} from ${req.socket.remoteAddress}`
  );

  ws.send(
    JSON.stringify({
      type: "welcome",
      clientId,
      message: "Connected to WSS server",
      timestamp: new Date().toISOString(),
    })
  );

  ws.on("message", (raw) => {
    let parsed;
    try {
      parsed = JSON.parse(raw.toString());
    } catch {
      ws.send(
        JSON.stringify({
          type: "error",
          message: "Invalid JSON",
        })
      );
      return;
    }

    switch (parsed.type) {
      case "ack":
        if (!parsed.id || !parsed.trackingId) {
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Ack must include id and trackingId",
            })
          );
          return;
        }
        handleAck(parsed.id, parsed.trackingId);
        break;

      case "request":
        if (!parsed.requestId) {
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Request must include a requestId",
            })
          );
          return;
        }
        handleClientRequest(ws, clientId, parsed);
        break;

      default:
        ws.send(
          JSON.stringify({
            type: "error",
            message: `Unknown message type: ${parsed.type}`,
          })
        );
    }
  });

  ws.on("close", (code, reason) => {
    console.log(`[ws] Client disconnected: ${clientId} (code=${code})`);
    connectedClients.delete(clientId);

    for (const [trackingId, ackState] of pendingAcks) {
      if (ackState.clientId === clientId) {
        cleanupAck(trackingId);
      }
    }
  });

  ws.on("error", (err) => {
    console.error(`[ws] Error on client ${clientId}:`, err.message);
  });
});

app.post("/notify", (req, res) => {
  const body = req.body;

  if (!body || !body.id || !body.payload) {
    return res.status(400).json({
      error: "Request body must include 'id' and 'payload' fields",
    });
  }

  if (connectedClients.size === 0) {
    return res.status(503).json({
      error: "No WebSocket clients connected",
    });
  }

  const deliveries = broadcastNotification(body);

  res.status(202).json({
    message: "Notification dispatched",
    notificationId: body.id,
    deliveries,
    ackTimeoutMs: ACK_TIMEOUT_MS,
    maxRetries: MAX_RETRIES,
  });
});

app.get("/clients", (_req, res) => {
  const clients = [];
  for (const [clientId, ws] of connectedClients) {
    clients.push({ clientId, readyState: ws.readyState });
  }
  res.json({ count: clients.length, clients });
});

app.get("/pending", (_req, res) => {
  const pending = [];
  for (const [trackingId, state] of pendingAcks) {
    pending.push({
      trackingId,
      notificationId: state.envelope.id,
      clientId: state.clientId,
      attempts: state.attempts,
      resolved: state.resolved,
    });
  }
  res.json({ count: pending.length, pending });
});

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    uptime: process.uptime(),
    connectedClients: connectedClients.size,
    pendingAcks: pendingAcks.size,
    timestamp: new Date().toISOString(),
  });
});

httpsServer.listen(HTTPS_PORT, () => {
  console.log(`HTTPS server listening on https://localhost:${HTTPS_PORT}`);
  console.log(`WSS endpoint available at wss://localhost:${HTTPS_PORT}/ws`);
  console.log(`REST endpoints:`);
  console.log(`  POST   https://localhost:${HTTPS_PORT}/notify`);
  console.log(`  GET    https://localhost:${HTTPS_PORT}/clients`);
  console.log(`  GET    https://localhost:${HTTPS_PORT}/pending`);
  console.log(`  GET    https://localhost:${HTTPS_PORT}/health`);
});
