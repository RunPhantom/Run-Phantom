/** Runs at most `free` pieces of work at once, in the order in which they came. Work that is `next` goes before all that waits. */
export function limit(free: number): (work: () => Promise<void>, next?: boolean) => Promise<void> {
  const waiting: Array<() => void> = [];
  return async (work, next = false) => {
    if (free > 0) free--; else await new Promise<void>(resolve => { if (next) waiting.unshift(resolve); else waiting.push(resolve); });
    try { await work(); } finally { const first = waiting.shift(); if (first) first(); else free++; }
  };
}
