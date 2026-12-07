// What the job does: the only file to change. `items` lists the work, `work` does one item (in a worker thread, so a
// slow one never holds up the screen); throw to count it as failed.

export type Item = { id: string; n: number };

export async function items(): Promise<Item[]> {
  // (the sample's size: ITEMS=5000 for a longer look)
  return Array.from({ length: Number(process.env.ITEMS) || 200 }, (_, i) => ({ id: `item-${i + 1}`, n: i + 1 }));
}

export async function work(item: Item): Promise<void> {
  // stands for real work: some CPU, some waiting
  let h = 0;
  for (let i = 0; i < 2e6; i++) h = (h * 31 + i * item.n) | 0;
  await new Promise((r) => setTimeout(r, 50 + (h & 127)));
  if (item.n % 97 === 0) throw new Error(`item ${item.id} failed on purpose`);
}
