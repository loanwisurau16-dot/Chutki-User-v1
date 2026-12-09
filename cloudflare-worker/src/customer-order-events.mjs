import { DurableObject } from "cloudflare:workers";

/**
 * One hibernatable room per authenticated Customer.
 *
 * The socket carries only a refresh hint. Order contents, addresses, phone
 * numbers, PINs and payment data are always fetched from the authenticated
 * /api/customer/orders endpoint after the hint arrives.
 */
export class CustomerOrderEvents extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (!["/connect", "/api/customer/orders/live"].includes(url.pathname) || request.method !== "GET") {
      return new Response("Not found", { status: 404 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }

    const protocols = String(request.headers.get("Sec-WebSocket-Protocol") || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!protocols.includes("chutki-orders-v1")) {
      return new Response("Unsupported WebSocket protocol", { status: 400 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ["customer-orders"]);

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": "chutki-orders-v1" }
    });
  }

  /**
   * Called by the parent Worker only after a successful order-related D1 write.
   * The Durable Object namespace is private to the Worker binding; clients
   * cannot invoke this RPC directly.
   */
  async publishOrderChanged() {
    const message = JSON.stringify({
      type: "orders_changed",
      sentAt: Date.now()
    });
    let delivered = 0;

    for (const socket of this.ctx.getWebSockets("customer-orders")) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      try {
        socket.send(message);
        delivered += 1;
      } catch {
        try { socket.close(1011, "Notification failed"); } catch {}
      }
    }

    return delivered;
  }

  async webSocketMessage(socket) {
    // Client messages are intentionally ignored. This connection is one-way.
    if (socket.readyState === WebSocket.OPEN) {
      try { socket.send(JSON.stringify({ type: "pong", sentAt: Date.now() })); } catch {}
    }
  }

  async webSocketClose() {
    // Hibernatable sockets are removed by the runtime after the close event.
  }

  async webSocketError(socket) {
    try { socket.close(1011, "WebSocket error"); } catch {}
  }
}
