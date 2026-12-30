/** Scripts that are written without spaces are compared letter by letter. */
const WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]|[\p{L}\p{N}\p{M}]+/gu;
export const wordsOf = (text: string): string[] => text.normalize("NFKC").toLowerCase().match(WORD) ?? [];
/** About 50 ms. Longer texts are not compared, because the daemon answers nobody else in the meantime. */
const MAX_STEPS = 20_000_000;

/** ROUGE-L with equal weights: twice the longest run of common words in the same order, over the words of both. From 0 to 100, or null when the texts are too long. */
export function similarity(a: string, b: string): number | null {
  const [long, short] = [wordsOf(a), wordsOf(b)].sort((x, y) => y.length - x.length);
  if (!short.length) return long.length ? 0 : 100;
  if (long.length * short.length > MAX_STEPS) return null;
  const ids = new Map<string, number>(), numbered = (words: string[]) => Uint32Array.from(words, word => { const id = ids.get(word) ?? ids.size; ids.set(word, id); return id; });
  const rows = numbered(long), columns = numbered(short), best = new Uint32Array(columns.length + 1);
  for (const word of rows) {
    let diagonal = 0;
    for (let index = 0; index < columns.length; index++) {
      const above = best[index + 1];
      best[index + 1] = word === columns[index] ? diagonal + 1 : Math.max(above, best[index]);
      diagonal = above;
    }
  }
  return 200 * best[columns.length] / (long.length + short.length);
}
