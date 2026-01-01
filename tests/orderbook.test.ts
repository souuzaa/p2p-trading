import { describe, expect, it } from "bun:test";
import { OrderBook } from "../src/orderbook";
import { Order } from "../src/protocol";

function buildOrder(overrides: Partial<Order>): Order {
  return {
    id: overrides.id ?? "order",
    side: overrides.side ?? "buy",
    asset: overrides.asset ?? "BTC",
    price: overrides.price ?? 100,
    amount: overrides.amount ?? 1,
    nodeId: overrides.nodeId ?? "node",
    timestamp: overrides.timestamp ?? Date.now(),
  };
}

describe("OrderBook matching", () => {
  it("matches best price for buy orders", () => {
    const book = new OrderBook();
    const sellA = buildOrder({
      id: "sell-a",
      side: "sell",
      price: 95,
      timestamp: 1,
    });
    const sellB = buildOrder({
      id: "sell-b",
      side: "sell",
      price: 90,
      timestamp: 2,
    });
    book.add(sellA);
    book.add(sellB);

    const buy = buildOrder({
      id: "buy",
      side: "buy",
      price: 100,
      timestamp: 3,
    });
    const match = book.findMatch(buy);
    expect(match?.id).toBe("sell-b");
  });

  it("matches best price for sell orders", () => {
    const book = new OrderBook();
    const buyA = buildOrder({
      id: "buy-a",
      side: "buy",
      price: 101,
      timestamp: 1,
    });
    const buyB = buildOrder({
      id: "buy-b",
      side: "buy",
      price: 110,
      timestamp: 2,
    });
    book.add(buyA);
    book.add(buyB);

    const sell = buildOrder({
      id: "sell",
      side: "sell",
      price: 100,
      timestamp: 3,
    });
    const match = book.findMatch(sell);
    expect(match?.id).toBe("buy-b");
  });

  it("skips reserved orders", () => {
    const book = new OrderBook();
    const sell = buildOrder({
      id: "sell",
      side: "sell",
      price: 90,
      timestamp: 1,
    });
    book.add(sell);

    const buy = buildOrder({
      id: "buy",
      side: "buy",
      price: 100,
      timestamp: 2,
    });
    const reserved = new Set<string>(["sell"]);
    const match = book.findMatch(buy, reserved);
    expect(match).toBeUndefined();
  });
});
