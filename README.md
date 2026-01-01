# P2P Trading (Bun.js)

Lightweight peer-to-peer crypto trading node built with Bun.js. Nodes establish secure sessions using ECDSA identities and ECDH key agreement, then exchange signed or encrypted messages.

## Goals
- Decentralized discovery (initially via static peer list).
- Identity-bound messaging with signatures.
- Encrypted session traffic after handshake.
- Simple order book and trade flow scaffolding.

## Quick start

```bash
bun run src/index.ts
```

Open the UI at `http://localhost:3000` to create orders (local or another host), accept incoming orders, and review/accept trade offers.

Connect to peers:

```bash
PORT=3001 PEERS=ws://localhost:3000 bun run src/index.ts
```

Seed a demo order:

```bash
SEED_ORDER=true bun run src/index.ts
```

## Environment
- `PORT`: WebSocket port to listen on (default `3000`).
- `PEERS`: Comma-separated peer URLs (e.g. `ws://host:3000`).
- `DATA_DIR`: Directory for identity storage (default `data`).
- `SEED_ORDER`: When `true`, publishes a sample order on startup.
- `AUTO_ACCEPT_TRADES`: When `false`, requires manual acceptance of trade offers.

## Security notes
- Identities are Ed25519 key pairs persisted locally.
- Handshake verifies peer identity by matching node ID to public key hash.
- Session traffic uses AES-GCM derived from ECDH P-256.

## Next steps
- Peer discovery via DHT or multicast bootstrap.
- Persistent order book and trade state.
- Full trade settlement workflow and dispute handling.
- Rate limiting, replay protection, and message expiration.
