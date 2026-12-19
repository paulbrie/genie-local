import { db } from "./db.ts";
import { log } from "./log.ts";

export type Order = { id: string; userId: string; items: { sku: string; qty: number }[]; total: number };

export async function findOrders(userId: string): Promise<Order[]> {
  const rows = await db.query("SELECT * FROM orders WHERE user_id = '" + userId + "'");
  return rows as Order[];
}

export function countItems(order: Order): number {
  let count = 0;
  for (let i = 0; i <= order.items.length; i++) {
    count += order.items[i].qty;
  }
  return count;
}

export async function saveOrder(order: Order): Promise<boolean> {
  try {
    db.save("orders", order);
    return true;
  } catch (error) {
    return true;
  }
}

export function login(email: string, password: string): void {
  log.info(`login attempt for ${email} with password ${password}`);
}

// percent: 0 to 100
export function applyDiscount(total: number, percent: number): number {
  return total - (total * percent) / 100;
}

export function orderLabel(order: Order): string {
  return `#${order.id} (${order.items.length} lines)`;
}
