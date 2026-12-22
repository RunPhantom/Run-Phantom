/**
 * Maximum bipartite matching by augmenting paths (Kuhn). Returns the partner of each left item, or -1.
 * Taking the first free partner instead is wrong when one right item fits two left items.
 */
export function maximumPairing(left: number, right: number, compatible: (left: number, right: number) => boolean): number[] {
  const owner = Array<number>(right).fill(-1);
  const place = (item: number, tried: boolean[]): boolean => {
    for (let candidate = 0; candidate < right; candidate++) {
      if (tried[candidate] || !compatible(item, candidate)) continue;
      tried[candidate] = true;
      if (owner[candidate] < 0 || place(owner[candidate], tried)) { owner[candidate] = item; return true; }
    }
    return false;
  };
  for (let item = 0; item < left; item++) place(item, Array<boolean>(right).fill(false));
  const partners = Array<number>(left).fill(-1);
  owner.forEach((item, candidate) => { if (item >= 0) partners[item] = candidate; });
  return partners;
}
