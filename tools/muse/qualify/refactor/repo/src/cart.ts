// The shopping cart's totals.

export type Line = { price: number; qty: number; discount?: number };

export function subtotal(lines: Line[]): number {
  let total = 0;
  for (const l of lines) {
    total += Math.round(l.price * l.qty * (1 - (l.discount ?? 0)) * 100) / 100;
  }
  return Math.round(total * 100) / 100;
}

export function receiptLines(lines: Line[]): string[] {
  return lines.map((l) => {
    const amount = Math.round(l.price * l.qty * (1 - (l.discount ?? 0)) * 100) / 100;
    return `${l.qty} x ${l.price.toFixed(2)} = ${amount.toFixed(2)}`;
  });
}
