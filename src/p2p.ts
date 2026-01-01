import {
  buildNonce,
  decryptJson,
  deriveSessionKey,
  encryptJson,
  generateEcdhKeyPair,
  hashPublicKey,
  loadOrCreateIdentity,
  signPayload,
  verifyPayload,
} from "./crypto";
import { mkdir } from "node:fs/promises";
import {
  CancelMessage,
  HelloMessage,
  Order,
  OrderMessage,
  PeerListMessage,
  SecureEnvelope,
  TradeAcceptMessage,
  TradeCompleteMessage,
  TradeOfferMessage,
  WireMessage,
} from "./protocol";
import { OrderBook } from "./orderbook";
import { randomId } from "./utils";

export type NodeOptions = {
  port: number;
  peers: string[];
  dataDir: string;
  autoAcceptTrades?: boolean;
};

type PeerInfo = {
  id: string;
  ws: WebSocket;
  localEcdh: Awaited<ReturnType<typeof generateEcdhKeyPair>>;
  sessionKey?: CryptoKey;
  remoteNodeId?: string;
  remotePublicKey?: string;
  url?: string;
  ready: boolean;
};

type OfferState = {
  offer: TradeOfferMessage["offer"];
  localOrderId?: string;
  offererNodeId: string;
  counterpartyNodeId: string;
  status: "pending" | "accepted" | "completed";
};

type OrderStatus = "active" | "pending" | "accepted" | "completed" | "canceled";

type OrderHistoryEntry = {
  order: Order;
  status: OrderStatus;
  updatedAt: number;
};

type ActivityItem =
  | {
      type: "order";
      id: string;
      asset: string;
      side: "buy" | "sell";
      price: number;
      amount: number;
      status: OrderStatus;
      role: "incoming" | "outgoing";
      nodeId: string;
      updatedAt: number;
    }
  | {
      type: "offer";
      id: string;
      asset: string;
      side: "buy" | "sell";
      price: number;
      amount: number;
      status: "pending" | "accepted" | "completed";
      role: "incoming" | "outgoing";
      counterpartyNodeId: string;
      updatedAt: number;
    };

export class P2PNode {
  private identityPath: string;
  private identity!: Awaited<ReturnType<typeof loadOrCreateIdentity>>;
  private peers = new Map<WebSocket, PeerInfo>();
  private orderBook = new OrderBook();
  private orderHistory = new Map<string, OrderHistoryEntry>();
  private knownPeers = new Set<string>();
  private peerUrls = new Set<string>();
  private outgoingUrls = new Map<WebSocket, string>();
  private reservedOrderIds = new Set<string>();
  private offers = new Map<string, OfferState>();
  private recentNonces = new Map<string, number>();
  private autoAcceptTrades: boolean;
  private readonly maxHelloSkewMs = 5 * 60 * 1000;
  private readonly maxPeerListSize = 50;

  private constructor(
    private options: NodeOptions,
    identityPath: string
  ) {
    this.identityPath = identityPath;
    this.autoAcceptTrades = options.autoAcceptTrades ?? true;
    for (const peer of options.peers) {
      if (peer) {
        this.knownPeers.add(peer);
      }
    }
  }

  static async create(options: NodeOptions): Promise<P2PNode> {
    const identityPath = `${options.dataDir}/identity.json`;
    const node = new P2PNode(options, identityPath);
    await node.init();
    return node;
  }

  private async init(): Promise<void> {
    await mkdir(this.options.dataDir, { recursive: true });
    this.identity = await loadOrCreateIdentity(this.identityPath);
    this.startServer();
    this.connectToPeers();
  }

  private startServer(): void {
    const node = this;
    Bun.serve({
      port: this.options.port,
      async fetch(req, server) {
        if (server.upgrade(req)) {
          return;
        }
        return node.handleHttp(req);
      },
      websocket: {
        open(ws) {
          void node.handleOpen(ws);
        },
        message(ws, message) {
          void node.handleMessage(ws, message);
        },
        close(ws) {
          node.handleClose(ws);
        },
      },
    });

    console.log(
      `Node ${this.identity.nodeId} listening on ws://localhost:${this.options.port}`
    );
  }

  private async handleHttp(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const pathname = url.pathname;
    if (req.method === "GET" && (pathname === "/" || pathname === "/ui")) {
      return new Response(this.renderUi(), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (req.method === "GET" && pathname === "/api/state") {
      return this.jsonResponse({
        nodeId: this.identity.nodeId,
      });
    }
    if (req.method === "GET" && pathname === "/api/activity") {
      return this.jsonResponse(this.listActivity());
    }
    if (req.method === "POST" && pathname === "/api/orders") {
      const body = await this.readJsonBody(req);
      if (!body) {
        return new Response("Invalid JSON", { status: 400 });
      }
      const created = await this.createOrderFromBody(body);
      if (!created) {
        return new Response("Invalid order", { status: 400 });
      }
      return this.jsonResponse({ created: true });
    }
    if (req.method === "POST" && pathname.startsWith("/api/orders/")) {
      const parts = pathname.split("/").filter(Boolean);
      if (parts.length === 4 && parts[1] === "orders" && parts[3] === "accept") {
        const orderId = parts[2];
        const accepted = await this.acceptOrder(orderId);
        return this.jsonResponse({ accepted });
      }
    }
    if (req.method === "POST" && pathname.startsWith("/api/offers/")) {
      const parts = pathname.split("/").filter(Boolean);
      if (parts.length === 3) {
        const offerId = parts[1];
        const action = parts[2];
        if (action === "accept") {
          const accepted = await this.acceptIncomingOffer(offerId);
          return this.jsonResponse({ accepted });
        }
        if (action === "reject") {
          const rejected = this.rejectIncomingOffer(offerId);
          return this.jsonResponse({ rejected });
        }
      }
    }
    if (req.method === "OPTIONS" && pathname.startsWith("/api/")) {
      return new Response(null, {
        status: 204,
        headers: this.corsHeaders(),
      });
    }
    return new Response("Not found", { status: 404 });
  }

  private jsonResponse(data: unknown): Response {
    return new Response(JSON.stringify(data, null, 2), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...this.corsHeaders(),
      },
    });
  }

  private corsHeaders(): Record<string, string> {
    return {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type",
    };
  }

  private async readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
    try {
      const json = (await req.json()) as Record<string, unknown>;
      if (!json || typeof json !== "object") {
        return null;
      }
      return json;
    } catch {
      return null;
    }
  }

  private async createOrderFromBody(body: Record<string, unknown>): Promise<boolean> {
    const side = body.side === "buy" || body.side === "sell" ? body.side : null;
    const asset = typeof body.asset === "string" ? body.asset.trim() : "";
    const price = Number(body.price);
    const amount = Number(body.amount);
    if (!side || !asset || !Number.isFinite(price) || !Number.isFinite(amount)) {
      return false;
    }
    if (price <= 0 || amount <= 0) {
      return false;
    }
    await this.publishOrder({ side, asset, price, amount });
    return true;
  }

  private listActivity(): { nodeId: string; items: ActivityItem[] } {
    const items: ActivityItem[] = [];
    for (const entry of this.orderHistory.values()) {
      const role = entry.order.nodeId === this.identity.nodeId ? "outgoing" : "incoming";
      items.push({
        type: "order",
        id: entry.order.id,
        asset: entry.order.asset,
        side: entry.order.side,
        price: entry.order.price,
        amount: entry.order.amount,
        status: entry.status,
        role,
        nodeId: entry.order.nodeId,
        updatedAt: entry.updatedAt,
      });
    }
    for (const offerState of this.offers.values()) {
      const localOrderId = offerState.localOrderId;
      const localOrder = localOrderId ? this.orderBook.find(localOrderId) : undefined;
      const order = localOrder ?? this.orderBook.find(offerState.offer.orderId);
      const asset = order?.asset ?? "UNKNOWN";
      const side = order?.side ?? "buy";
      const role =
        offerState.counterpartyNodeId === this.identity.nodeId ? "incoming" : "outgoing";
      const counterpartyNodeId =
        role === "incoming" ? offerState.offererNodeId : offerState.counterpartyNodeId;
      items.push({
        type: "offer",
        id: offerState.offer.id,
        asset,
        side,
        price: offerState.offer.price,
        amount: offerState.offer.amount,
        status: offerState.status,
        role,
        counterpartyNodeId,
        updatedAt: offerState.offer.timestamp,
      });
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt);
    return { nodeId: this.identity.nodeId, items };
  }

  private renderUi(): string {
    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>P2P Trading Node</title>
    <style>
      :root {
        color-scheme: light;
        --bg: #f7f1e8;
        --ink: #1d1a17;
        --muted: #6d5f52;
        --panel: #fff7ed;
        --accent: #e07a2f;
        --ok: #2b7a5a;
        --bad: #b83f3f;
      }
      body {
        margin: 0;
        font-family: "IBM Plex Mono", "Courier New", monospace;
        background: radial-gradient(circle at top, #fff1d6, #efe2cf);
        color: var(--ink);
        min-height: 100vh;
      }
      header {
        padding: 32px 24px 16px;
        display: flex;
        justify-content: space-between;
        align-items: baseline;
      }
      h1 {
        margin: 0;
        font-size: 24px;
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
      .node-id {
        font-size: 12px;
        color: var(--muted);
      }
      main {
        padding: 0 24px 40px;
        display: grid;
        gap: 24px;
        grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      }
      section {
        background: var(--panel);
        border: 1px solid #e8d7c4;
        border-radius: 14px;
        padding: 16px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.08);
      }
      h2 {
        margin: 0 0 12px;
        font-size: 16px;
        text-transform: uppercase;
        letter-spacing: 0.08em;
      }
      .card {
        border: 1px solid #e4d5c6;
        border-radius: 12px;
        padding: 12px;
        margin-bottom: 12px;
        background: #fffaf3;
      }
      .card:last-child {
        margin-bottom: 0;
      }
      .row {
        display: flex;
        justify-content: space-between;
        gap: 8px;
        font-size: 13px;
      }
      label {
        display: flex;
        flex-direction: column;
        gap: 4px;
        flex: 1;
      }
      input,
      select {
        border: 1px solid #d9c8b6;
        border-radius: 8px;
        padding: 6px 8px;
        font-family: inherit;
        background: white;
        color: var(--ink);
      }
      .row strong {
        font-weight: 600;
      }
      button {
        border: none;
        border-radius: 10px;
        padding: 8px 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .accept {
        background: var(--ok);
        color: white;
      }
      .reject {
        background: var(--bad);
        color: white;
      }
      .badge {
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: var(--accent);
      }
      .muted {
        color: var(--muted);
      }
      .empty {
        border: 1px dashed #d9c8b6;
        padding: 16px;
        border-radius: 12px;
        text-align: center;
        color: var(--muted);
        font-size: 13px;
      }
      @media (max-width: 640px) {
        header {
          flex-direction: column;
          gap: 8px;
        }
      }
    </style>
  </head>
  <body>
    <header>
      <h1>Trading Desk</h1>
      <div class="node-id">Node: <span id="nodeId">loading</span></div>
    </header>
    <main>
      <section>
        <h2>Create Order</h2>
        <form id="orderForm" class="card">
          <div class="row">
            <label>
              <span class="muted">Host</span>
              <input name="host" placeholder="http://localhost:3000" />
            </label>
          </div>
          <div class="row">
            <label>
              <span class="muted">Side</span>
              <select name="side">
                <option value="buy">Buy</option>
                <option value="sell">Sell</option>
              </select>
            </label>
            <label>
              <span class="muted">Asset</span>
              <input name="asset" value="BTC" />
            </label>
          </div>
          <div class="row">
            <label>
              <span class="muted">Price</span>
              <input name="price" type="number" min="0" step="0.0001" value="42000" />
            </label>
            <label>
              <span class="muted">Amount</span>
              <input name="amount" type="number" min="0" step="0.0001" value="0.05" />
            </label>
          </div>
          <div class="row">
            <button class="accept" type="submit">Broadcast Order</button>
            <span id="orderStatus" class="muted"></span>
          </div>
        </form>
      </section>
      <section>
        <h2>Activity</h2>
        <div id="activity"></div>
      </section>
    </main>
    <script>
      async function fetchJson(path, options) {
        const res = await fetch(path, options);
        return res.json();
      }

      function renderActivity(list) {
        const root = document.getElementById("activity");
        if (!list.length) {
          root.innerHTML = '<div class="empty">No activity yet</div>';
          return;
        }
        root.innerHTML = list.map((item) => {
          if (item.type === "order") {
            const actions = item.role === "incoming" && item.status === "active"
              ? \`
                <div class="row">
                  <button class="accept" data-action="accept-order" data-id="\${item.id}">Accept Order</button>
                </div>
              \`
              : '';
            return \`
              <div class="card">
                <div class="row"><strong>\${item.side.toUpperCase()}</strong><span class="badge">\${item.asset}</span></div>
                <div class="row muted"><span>Type</span><span>Order</span></div>
                <div class="row muted"><span>Status</span><span>\${item.status}</span></div>
                <div class="row muted"><span>Role</span><span>\${item.role}</span></div>
                <div class="row muted"><span>Price</span><span>\${item.price}</span></div>
                <div class="row muted"><span>Amount</span><span>\${item.amount}</span></div>
                <div class="row muted"><span>Order</span><span>\${item.id}</span></div>
                \${actions}
              </div>
            \`;
          }
          const actions = item.role === "incoming" && item.status === "pending"
            ? \`
              <div class="row">
                <button class="accept" data-action="accept" data-id="\${item.id}">Accept</button>
                <button class="reject" data-action="reject" data-id="\${item.id}">Reject</button>
              </div>
            \`
            : '';
          return \`
            <div class="card">
              <div class="row"><strong>\${item.side.toUpperCase()}</strong><span class="badge">\${item.asset}</span></div>
              <div class="row muted"><span>Type</span><span>Offer</span></div>
              <div class="row muted"><span>Status</span><span>\${item.status}</span></div>
              <div class="row muted"><span>Role</span><span>\${item.role}</span></div>
              <div class="row muted"><span>Price</span><span>\${item.price}</span></div>
              <div class="row muted"><span>Amount</span><span>\${item.amount}</span></div>
              <div class="row muted"><span>Counterparty</span><span>\${item.counterpartyNodeId}</span></div>
              \${actions}
            </div>
          \`;
        }).join("");
      }

      async function refresh() {
        const state = await fetchJson("/api/state");
        document.getElementById("nodeId").textContent = state.nodeId;
        const activity = await fetchJson("/api/activity");
        renderActivity(activity.items || []);
      }

      document.addEventListener("click", async (event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        const action = target.dataset.action;
        const itemId = target.dataset.id;
        if (!action || !itemId) return;
        if (action === "accept" || action === "reject") {
          await fetchJson(\`/api/offers/\${itemId}/\${action}\`, { method: "POST" });
          await refresh();
          return;
        }
        if (action === "accept-order") {
          await fetchJson(\`/api/orders/\${itemId}/accept\`, { method: "POST" });
          await refresh();
        }
      });

      document.getElementById("orderForm").addEventListener("submit", async (event) => {
        event.preventDefault();
        const form = event.target;
        if (!(form instanceof HTMLFormElement)) return;
        const data = new FormData(form);
        const host = (data.get("host") || "").toString().trim();
        const payload = {
          side: data.get("side"),
          asset: data.get("asset"),
          price: data.get("price"),
          amount: data.get("amount"),
        };
        const status = document.getElementById("orderStatus");
        status.textContent = "sending...";
        const target = host ? host.replace(/\\/$/, "") + "/api/orders" : "/api/orders";
        const result = await fetchJson(target, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        status.textContent = result.created ? "sent" : "failed";
        await refresh();
        setTimeout(() => {
          status.textContent = "";
        }, 1500);
      });

      refresh();
      setInterval(refresh, 3000);
    </script>
  </body>
</html>`;
  }

  private connectToPeers(): void {
    for (const peer of this.knownPeers) {
      this.connectToPeer(peer);
    }
  }

  private connectToPeer(url: string): void {
    if (!url || this.peerUrls.has(url)) {
      return;
    }
    this.peerUrls.add(url);
    const ws = new WebSocket(url);
    this.outgoingUrls.set(ws, url);
    ws.addEventListener("open", () => {
      void this.handleOpen(ws);
    });
    ws.addEventListener("message", (event) => {
      void this.handleMessage(ws, event.data);
    });
    ws.addEventListener("close", () => this.handleClose(ws));
  }

  private async handleOpen(ws: WebSocket): Promise<void> {
    const peerId = randomId();
    const localEcdh = await generateEcdhKeyPair();
    const url = this.outgoingUrls.get(ws);
    const peer: PeerInfo = {
      id: peerId,
      ws,
      localEcdh,
      url,
      ready: false,
    };
    this.peers.set(ws, peer);

    const payload = {
      nodeId: this.identity.nodeId,
      time: Date.now(),
      nonce: buildNonce(),
      identityPub: this.identity.publicKeyDer,
      ecdhPub: localEcdh.publicJwk,
    };
    const signature = await signPayload(this.identity, payload);
    const message: HelloMessage = {
      type: "hello",
      payload,
      signature,
    };
    ws.send(JSON.stringify(message));
  }

  private async handleMessage(
    ws: WebSocket,
    message: string | ArrayBuffer | Uint8Array
  ): Promise<void> {
    const peer = this.peers.get(ws);
    if (!peer) {
      return;
    }

    const text = this.decodeMessage(message);
    if (!text) {
      return;
    }

    let parsed: WireMessage;
    try {
      parsed = JSON.parse(text) as WireMessage;
    } catch {
      return;
    }

    if (parsed.type === "hello") {
      await this.handleHello(peer, parsed);
      return;
    }

    if (parsed.type === "secure") {
      await this.handleSecure(peer, parsed);
      return;
    }

    await this.handlePlain(parsed);
  }

  private handleClose(ws: WebSocket): void {
    const peer = this.peers.get(ws);
    if (peer?.url) {
      this.peerUrls.delete(peer.url);
    }
    this.outgoingUrls.delete(ws);
    this.peers.delete(ws);
  }

  private decodeMessage(
    message: string | ArrayBuffer | Uint8Array
  ): string | null {
    if (typeof message === "string") {
      return message;
    }
    if (message instanceof ArrayBuffer) {
      return new TextDecoder().decode(message);
    }
    if (message instanceof Uint8Array) {
      return new TextDecoder().decode(message);
    }
    return null;
  }

  private isHelloFresh(payload: HelloMessage["payload"]): boolean {
    const skew = Math.abs(Date.now() - payload.time);
    return skew <= this.maxHelloSkewMs;
  }

  private isNonceSeen(nodeId: string, nonce: string): boolean {
    const now = Date.now();
    const key = `${nodeId}:${nonce}`;
    const existing = this.recentNonces.get(key);
    if (existing) {
      return true;
    }
    this.recentNonces.set(key, now);
    for (const [storedKey, storedAt] of this.recentNonces.entries()) {
      if (now - storedAt > this.maxHelloSkewMs) {
        this.recentNonces.delete(storedKey);
      }
    }
    return false;
  }

  private async handleHello(peer: PeerInfo, message: HelloMessage): Promise<void> {
    const payload = message.payload;
    if (!this.isHelloFresh(payload)) {
      console.warn("Rejected stale hello from peer", peer.id);
      return;
    }
    const validSignature = await verifyPayload(
      payload.identityPub,
      payload,
      message.signature
    );
    const hashedNodeId = await hashPublicKey(payload.identityPub);

    if (!validSignature || hashedNodeId !== payload.nodeId) {
      console.warn("Rejected hello from peer", peer.id);
      return;
    }
    if (payload.nodeId === this.identity.nodeId) {
      console.warn("Rejected self-hello from peer", peer.id);
      return;
    }
    if (this.isNonceSeen(payload.nodeId, payload.nonce)) {
      console.warn("Rejected replayed hello from peer", peer.id);
      return;
    }

    peer.remoteNodeId = payload.nodeId;
    peer.remotePublicKey = payload.identityPub;
    peer.sessionKey = await deriveSessionKey(
      peer.localEcdh.privateKey,
      payload.ecdhPub
    );
    peer.ready = true;
    if (peer.url) {
      this.knownPeers.add(peer.url);
    }
    console.log(`Secure session established with ${payload.nodeId}`);
    await this.sharePeerList(peer);
  }

  private async sharePeerList(peer: PeerInfo): Promise<void> {
    if (!peer.ready) {
      return;
    }
    const peers = Array.from(this.knownPeers).slice(0, this.maxPeerListSize);
    if (!peers.length) {
      return;
    }
    const signature = await signPayload(this.identity, { peers });
    const message: PeerListMessage = {
      type: "peer_list",
      peers,
      signature,
      publicKey: this.identity.publicKeyDer,
    };
    await this.sendToPeer(peer, message, "peer_list");
  }

  private async handleSecure(
    peer: PeerInfo,
    message: SecureEnvelope
  ): Promise<void> {
    if (!peer.sessionKey) {
      return;
    }
    try {
      const decrypted = await decryptJson<WireMessage>(
        peer.sessionKey,
        message.payload,
        message.kind
      );
      await this.handlePlain(decrypted);
    } catch {
      console.warn("Failed to decrypt secure payload from peer", peer.id);
    }
  }

  private async handlePlain(message: WireMessage): Promise<void> {
    switch (message.type) {
      case "order":
        await this.handleOrder(message);
        return;
      case "cancel":
        await this.handleCancel(message);
        return;
      case "peer_list":
        await this.handlePeerList(message);
        return;
      case "trade_offer":
        await this.handleTradeOffer(message);
        return;
      case "trade_accept":
        await this.handleTradeAccept(message);
        return;
      case "trade_complete":
        await this.handleTradeComplete(message);
        return;
      default:
        return;
    }
  }

  private async handleOrder(message: OrderMessage): Promise<void> {
    const valid = await verifyPayload(
      message.publicKey,
      message.order,
      message.signature
    );
    if (!valid) {
      return;
    }
    const signerNodeId = await hashPublicKey(message.publicKey);
    if (signerNodeId !== message.order.nodeId) {
      return;
    }
    this.orderBook.add(message.order);
    this.recordOrder(message.order, "active");
    console.log(`Order ${message.order.id} added from ${message.order.nodeId}`);
    await this.maybeMatch(message.order);
  }

  private async handleCancel(message: CancelMessage): Promise<void> {
    const valid = await verifyPayload(
      message.publicKey,
      { orderId: message.orderId },
      message.signature
    );
    if (!valid) {
      return;
    }
    const signerNodeId = await hashPublicKey(message.publicKey);
    const existing = this.orderBook.find(message.orderId);
    if (!existing || existing.nodeId !== signerNodeId) {
      return;
    }
    this.orderBook.cancel(message.orderId);
    this.recordOrder(existing, "canceled");
    this.releaseOrder(message.orderId);
    this.cleanupOffersForOrder(message.orderId);
    console.log(`Order ${message.orderId} canceled`);
  }

  private async handlePeerList(message: PeerListMessage): Promise<void> {
    const valid = await verifyPayload(
      message.publicKey,
      { peers: message.peers },
      message.signature
    );
    if (!valid) {
      return;
    }
    const signerNodeId = await hashPublicKey(message.publicKey);
    if (this.isInvalidPeerListSender(signerNodeId)) {
      return;
    }
    const peers = this.sanitizePeerList(message.peers);
    if (!peers.length) {
      return;
    }
    for (const peer of peers) {
      if (!this.knownPeers.has(peer)) {
        this.knownPeers.add(peer);
        this.connectToPeer(peer);
      }
    }
  }

  private sanitizePeerList(peers: string[]): string[] {
    if (!Array.isArray(peers)) {
      return [];
    }
    const filtered = peers
      .map((peer) => peer.trim())
      .filter((peer) => peer.startsWith("ws://") || peer.startsWith("wss://"));
    return filtered.slice(0, this.maxPeerListSize);
  }

  private isInvalidPeerListSender(nodeId: string): boolean {
    if (!nodeId || nodeId === this.identity.nodeId) {
      return true;
    }
    if (!this.findPeerByNodeId(nodeId)) {
      return true;
    }
    return false;
  }

  private async handleTradeOffer(message: TradeOfferMessage): Promise<void> {
    const valid = await verifyPayload(
      message.publicKey,
      message.offer,
      message.signature
    );
    if (!valid) {
      return;
    }
    if (this.offers.has(message.offer.id)) {
      return;
    }
    const offererNodeId = await hashPublicKey(message.publicKey);
    if (message.offer.counterparty !== this.identity.nodeId) {
      return;
    }
    const localOrder = this.orderBook.find(message.offer.orderId);
    if (!localOrder || localOrder.nodeId !== this.identity.nodeId) {
      return;
    }
    if (this.reservedOrderIds.has(localOrder.id)) {
      return;
    }
    const priceOk =
      localOrder.side === "buy"
        ? message.offer.price <= localOrder.price
        : message.offer.price >= localOrder.price;
    if (!priceOk || message.offer.amount > localOrder.amount) {
      return;
    }
    this.reserveOrder(localOrder.id);
    this.recordOrder(localOrder, "pending");
    this.offers.set(message.offer.id, {
      offer: message.offer,
      localOrderId: localOrder.id,
      offererNodeId,
      counterpartyNodeId: this.identity.nodeId,
      status: "pending",
    });
    console.log(`Trade offer ${message.offer.id} received`);
    if (this.autoAcceptTrades) {
      await this.acceptOffer(message.offer.id, offererNodeId);
    }
  }

  private async handleTradeAccept(message: TradeAcceptMessage): Promise<void> {
    const valid = await verifyPayload(
      message.publicKey,
      { offerId: message.offerId },
      message.signature
    );
    if (!valid) {
      return;
    }
    const offerState = this.offers.get(message.offerId);
    if (!offerState || offerState.offererNodeId !== this.identity.nodeId) {
      return;
    }
    const senderNodeId = await hashPublicKey(message.publicKey);
    if (senderNodeId !== offerState.counterpartyNodeId) {
      return;
    }
    if (offerState.status !== "pending") {
      return;
    }
    offerState.status = "accepted";
    if (offerState.localOrderId) {
      const localOrder = this.orderBook.find(offerState.localOrderId);
      if (localOrder) {
        this.recordOrder(localOrder, "accepted");
      } else {
        this.updateOrderStatus(offerState.localOrderId, "accepted");
      }
    }
    console.log(`Trade offer ${message.offerId} accepted`);
    await this.completeOffer(offerState);
  }

  private async handleTradeComplete(message: TradeCompleteMessage): Promise<void> {
    const valid = await verifyPayload(
      message.publicKey,
      { offerId: message.offerId, txId: message.txId },
      message.signature
    );
    if (!valid) {
      return;
    }
    const offerState = this.offers.get(message.offerId);
    if (!offerState || offerState.status === "completed") {
      return;
    }
    const senderNodeId = await hashPublicKey(message.publicKey);
    if (senderNodeId !== offerState.offererNodeId) {
      return;
    }
    offerState.status = "completed";
    this.finalizeOffer(offerState);
    console.log(`Trade offer ${message.offerId} completed`);
  }

  private async maybeMatch(order: Order): Promise<void> {
    const match = this.orderBook.findMatch(order, this.reservedOrderIds);
    if (!match) {
      return;
    }
    const localOrder =
      order.nodeId === this.identity.nodeId
        ? order
        : match.nodeId === this.identity.nodeId
          ? match
          : null;
    if (!localOrder) {
      return;
    }
    const remoteOrder = localOrder.id === order.id ? match : order;
    if (remoteOrder.nodeId === this.identity.nodeId) {
      return;
    }
    if (this.reservedOrderIds.has(localOrder.id)) {
      return;
    }
    const peer = this.findPeerByNodeId(remoteOrder.nodeId);
    if (!peer || !peer.ready) {
      return;
    }
    const offer = {
      id: randomId(),
      orderId: remoteOrder.id,
      counterparty: remoteOrder.nodeId,
      price: this.resolveTradePrice(localOrder, remoteOrder),
      amount: Math.min(localOrder.amount, remoteOrder.amount),
      timestamp: Date.now(),
    };
    this.reserveOrder(localOrder.id);
    this.reserveOrder(remoteOrder.id);
    this.offers.set(offer.id, {
      offer,
      localOrderId: localOrder.id,
      offererNodeId: this.identity.nodeId,
      counterpartyNodeId: remoteOrder.nodeId,
      status: "pending",
    });
    const signature = await signPayload(this.identity, offer);
    const message: TradeOfferMessage = {
      type: "trade_offer",
      offer,
      signature,
      publicKey: this.identity.publicKeyDer,
    };
    await this.sendToPeer(peer, message, "trade_offer");
  }

  private resolveTradePrice(orderA: Order, orderB: Order): number {
    if (orderA.timestamp === orderB.timestamp) {
      return orderA.side === "buy" ? orderB.price : orderA.price;
    }
    const maker = orderA.timestamp < orderB.timestamp ? orderA : orderB;
    return maker.price;
  }

  private reserveOrder(orderId: string): void {
    if (orderId) {
      this.reservedOrderIds.add(orderId);
    }
  }

  private releaseOrder(orderId: string): void {
    if (orderId) {
      this.reservedOrderIds.delete(orderId);
    }
  }

  private cleanupOffersForOrder(orderId: string): void {
    for (const [offerId, offerState] of this.offers) {
      if (offerState.offer.orderId === orderId || offerState.localOrderId === orderId) {
        this.offers.delete(offerId);
      }
    }
  }

  private async acceptOffer(offerId: string, offererNodeId: string): Promise<void> {
    const offerState = this.offers.get(offerId);
    if (!offerState || offerState.status !== "pending") {
      return;
    }
    const peer = this.findPeerByNodeId(offererNodeId);
    if (!peer || !peer.ready) {
      return;
    }
    const signature = await signPayload(this.identity, { offerId });
    const message: TradeAcceptMessage = {
      type: "trade_accept",
      offerId,
      signature,
      publicKey: this.identity.publicKeyDer,
    };
    offerState.status = "accepted";
    if (offerState.localOrderId) {
      const localOrder = this.orderBook.find(offerState.localOrderId);
      if (localOrder) {
        this.recordOrder(localOrder, "accepted");
      } else {
        this.updateOrderStatus(offerState.localOrderId, "accepted");
      }
    }
    await this.sendToPeer(peer, message, "trade_accept");
  }

  private async completeOffer(offerState: OfferState): Promise<void> {
    const peer = this.findPeerByNodeId(offerState.counterpartyNodeId);
    if (!peer || !peer.ready) {
      return;
    }
    const txId = randomId();
    const signature = await signPayload(this.identity, {
      offerId: offerState.offer.id,
      txId,
    });
    const message: TradeCompleteMessage = {
      type: "trade_complete",
      offerId: offerState.offer.id,
      txId,
      signature,
      publicKey: this.identity.publicKeyDer,
    };
    await this.sendToPeer(peer, message, "trade_complete");
    offerState.status = "completed";
    this.finalizeOffer(offerState);
  }

  private finalizeOffer(offerState: OfferState): void {
    const orderIds = new Set<string>();
    if (offerState.offer.orderId) {
      orderIds.add(offerState.offer.orderId);
    }
    if (offerState.localOrderId) {
      orderIds.add(offerState.localOrderId);
    }
    for (const orderId of orderIds) {
      const order = this.orderBook.find(orderId);
      if (order) {
        this.recordOrder(order, "completed");
      } else {
        this.updateOrderStatus(orderId, "completed");
      }
      this.orderBook.cancel(orderId);
      this.releaseOrder(orderId);
    }
    this.offers.delete(offerState.offer.id);
  }

  private async acceptOrder(orderId: string): Promise<boolean> {
    const order = this.orderBook.find(orderId);
    if (!order || order.nodeId === this.identity.nodeId) {
      return false;
    }
    if (this.reservedOrderIds.has(orderId) || this.hasOfferForOrder(orderId)) {
      return false;
    }
    const peer = this.findPeerByNodeId(order.nodeId);
    if (!peer || !peer.ready) {
      return false;
    }
    const offer = {
      id: randomId(),
      orderId: order.id,
      counterparty: order.nodeId,
      price: order.price,
      amount: order.amount,
      timestamp: Date.now(),
    };
    this.reserveOrder(order.id);
    this.offers.set(offer.id, {
      offer,
      localOrderId: undefined,
      offererNodeId: this.identity.nodeId,
      counterpartyNodeId: order.nodeId,
      status: "pending",
    });
    this.recordOrder(order, "pending");
    const signature = await signPayload(this.identity, offer);
    const message: TradeOfferMessage = {
      type: "trade_offer",
      offer,
      signature,
      publicKey: this.identity.publicKeyDer,
    };
    await this.sendToPeer(peer, message, "trade_offer");
    return true;
  }

  private hasOfferForOrder(orderId: string): boolean {
    for (const offerState of this.offers.values()) {
      if (offerState.offer.orderId === orderId) {
        return true;
      }
    }
    return false;
  }

  private recordOrder(order: Order, status: OrderStatus): void {
    this.orderHistory.set(order.id, {
      order,
      status,
      updatedAt: Date.now(),
    });
  }

  private updateOrderStatus(orderId: string, status: OrderStatus): void {
    const entry = this.orderHistory.get(orderId);
    if (!entry) {
      return;
    }
    this.orderHistory.set(orderId, {
      ...entry,
      status,
      updatedAt: Date.now(),
    });
  }

  private async acceptIncomingOffer(offerId: string): Promise<boolean> {
    const offerState = this.offers.get(offerId);
    if (!offerState) {
      return false;
    }
    if (offerState.counterpartyNodeId !== this.identity.nodeId) {
      return false;
    }
    if (offerState.status !== "pending") {
      return false;
    }
    await this.acceptOffer(offerId, offerState.offererNodeId);
    return true;
  }

  private rejectIncomingOffer(offerId: string): boolean {
    const offerState = this.offers.get(offerId);
    if (!offerState) {
      return false;
    }
    if (offerState.counterpartyNodeId !== this.identity.nodeId) {
      return false;
    }
    if (offerState.localOrderId) {
      this.releaseOrder(offerState.localOrderId);
      const localOrder = this.orderBook.find(offerState.localOrderId);
      if (localOrder) {
        this.recordOrder(localOrder, "active");
      } else {
        this.updateOrderStatus(offerState.localOrderId, "active");
      }
    }
    this.releaseOrder(offerState.offer.orderId);
    this.offers.delete(offerId);
    return true;
  }

  async publishOrder(order: Omit<Order, "id" | "nodeId" | "timestamp">): Promise<void> {
    const fullOrder: Order = {
      ...order,
      id: randomId(),
      nodeId: this.identity.nodeId,
      timestamp: Date.now(),
    };
    const signature = await signPayload(this.identity, fullOrder);
    const message: OrderMessage = {
      type: "order",
      order: fullOrder,
      signature,
      publicKey: this.identity.publicKeyDer,
    };
    this.orderBook.add(fullOrder);
    this.recordOrder(fullOrder, "active");
    await this.maybeMatch(fullOrder);
    await this.broadcast(message, "order");
  }

  private findPeerByNodeId(nodeId: string): PeerInfo | undefined {
    for (const peer of this.peers.values()) {
      if (peer.remoteNodeId === nodeId) {
        return peer;
      }
    }
    return undefined;
  }

  private async sendToPeer(
    peer: PeerInfo,
    message: WireMessage,
    kind?: string
  ): Promise<void> {
    const payload = JSON.stringify(message);
    if (peer.ready && peer.sessionKey && kind) {
      const encrypted = await encryptJson(peer.sessionKey, message, kind);
      const envelope: SecureEnvelope = {
        type: "secure",
        kind,
        payload: encrypted,
      };
      peer.ws.send(JSON.stringify(envelope));
      return;
    }
    peer.ws.send(payload);
  }

  private async broadcast(message: WireMessage, kind?: string): Promise<void> {
    const payload = JSON.stringify(message);
    const peers = Array.from(this.peers.values());
    await Promise.all(
      peers.map(async (peer) => {
        if (peer.ready && peer.sessionKey && kind) {
          const encrypted = await encryptJson(peer.sessionKey, message, kind);
          const envelope: SecureEnvelope = {
            type: "secure",
            kind,
            payload: encrypted,
          };
          peer.ws.send(JSON.stringify(envelope));
          return;
        }
        peer.ws.send(payload);
      })
    );
  }

}
