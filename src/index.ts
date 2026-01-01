import { P2PNode } from "./p2p";

function parsePeers(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? "3000");
  const dataDir = process.env.DATA_DIR ?? "data";
  const peers = parsePeers(process.env.PEERS);
  const autoAcceptTrades = process.env.AUTO_ACCEPT_TRADES !== "false";

  const node = await P2PNode.create({ port, peers, dataDir, autoAcceptTrades });

  if (process.env.SEED_ORDER === "true") {
    await node.publishOrder({
      side: "sell",
      asset: "BTC",
      price: 42000,
      amount: 0.05,
    });
  }

  process.on("SIGINT", () => {
    console.log("Shutting down");
    process.exit(0);
  });
}

void main();
