import { Order } from "./protocol";

export class OrderBook {
  private orders = new Map<string, Order>();

  add(order: Order): void {
    this.orders.set(order.id, order);
  }

  cancel(orderId: string): boolean {
    return this.orders.delete(orderId);
  }

  list(): Order[] {
    return Array.from(this.orders.values()).sort(
      (a, b) => a.timestamp - b.timestamp
    );
  }

  find(orderId: string): Order | undefined {
    return this.orders.get(orderId);
  }

  findMatch(order: Order, reserved: Set<string> = new Set()): Order | undefined {
    let best: Order | undefined;
    for (const candidate of this.orders.values()) {
      if (candidate.id === order.id) {
        continue;
      }
      if (reserved.has(candidate.id) || reserved.has(order.id)) {
        continue;
      }
      if (candidate.asset !== order.asset) {
        continue;
      }
      if (candidate.side === order.side) {
        continue;
      }
      const priceOk =
        order.side === "buy"
          ? candidate.price <= order.price
          : candidate.price >= order.price;
      if (!priceOk) {
        continue;
      }
      if (!best) {
        best = candidate;
        continue;
      }
      const betterPrice =
        order.side === "buy"
          ? candidate.price < best.price
          : candidate.price > best.price;
      if (betterPrice) {
        best = candidate;
        continue;
      }
      if (candidate.price === best.price && candidate.timestamp < best.timestamp) {
        best = candidate;
      }
    }
    return best;
  }
}
