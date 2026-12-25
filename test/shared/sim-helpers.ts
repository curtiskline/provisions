import type { Op } from "../../shared/ops.ts";

// Seeded PRNG (mulberry32).
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    chance: (p: number) => next() < p,
    pick<T>(items: T[]): T {
      return items[Math.floor(next() * items.length)] as T;
    },
    subset<T>(items: T[]): T[] {
      const chosen = items.filter(() => next() < 0.5);
      return chosen.length > 0 ? chosen : [items[Math.floor(next() * items.length)] as T];
    },
  };
}

/** An operation, and how many of the other device's operations its device had received when it made it. */
export type Made = { op: Op; seenOther: number };

/**
 * Orders that keep each device's own order and never deliver an op before the other-device ops
 * it had seen. This holds by construction in the real system: a phone only names adds it created
 * itself (earlier in its own ordered queue) or received from the server.
 */
export function orders(seqs: Made[][], r: ReturnType<typeof rng>): Op[][] {
  const total = (seqs[0] as Made[]).length + (seqs[1] as Made[]).length;
  const canTake = (pos: number[], who: number) => {
    const seq = seqs[who] as Made[];
    const item = seq[pos[who] as number];
    return item !== undefined && (pos[1 - who] as number) >= item.seenOther;
  };

  // Enumerate everything while that stays small, otherwise sample.
  const all: Op[][] = [];
  const LIMIT = 150;
  let overflow = false;
  const pos = [0, 0];
  const cur: Op[] = [];
  const walk = () => {
    if (overflow) return;
    if (cur.length === total) {
      all.push([...cur]);
      if (all.length > LIMIT) overflow = true;
      return;
    }
    for (const who of [0, 1]) {
      if (!canTake(pos, who)) continue;
      cur.push(((seqs[who] as Made[])[pos[who] as number] as Made).op);
      pos[who] = (pos[who] as number) + 1;
      walk();
      pos[who] = (pos[who] as number) - 1;
      cur.pop();
    }
  };
  walk();
  if (!overflow) return all;

  const sampled: Op[][] = [];
  for (let n = 0; n < 60; n++) {
    const p = [0, 0];
    const order: Op[] = [];
    while (order.length < total) {
      const options = [0, 1].filter((who) => canTake(p, who));
      const who = r.pick(options);
      order.push(((seqs[who] as Made[])[p[who] as number] as Made).op);
      p[who] = (p[who] as number) + 1;
    }
    sampled.push(order);
  }
  return sampled;
}
