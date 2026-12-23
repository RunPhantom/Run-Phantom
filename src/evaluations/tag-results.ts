import { EVALUATION_LIMITS as L, type Status, type TagResult } from "./protocol";

/** The row for cases without a tag, or with none that can be seen. */
export const UNTAGGED = "";
/** `null` tags mean the case never ran, so nothing recorded them. */
export interface TaggedCase { tags: readonly string[] | null; status: Status }

/** The interlinear marks U+FFF9 to U+FFFB are invisible too, but Unicode does not list them as ignorable. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}|[\ufff9-\ufffb]|[^\P{Cc}\p{White_Space}]/gu;
/** Characters that draw nothing but take up room, although Unicode calls them symbols or letters: blank Braille, null notehead, hieroglyph blanks. */
const BLANK = /[\p{White_Space}\u2800\u{1d159}\u{13441}\u{13442}]+/gu;
/**
 * What makes two tags the same. Spacing and the invisible characters above are ignored, or a must-pass rule could
 * miss a case. Look-alike letters, private-use and unassigned characters stay different.
 */
export function tagKey(tag: string): string {
  // Invisible characters go first: removing one can leave two spaces side by side, or let an accent join its letter.
  return tag.replace(INVISIBLE, "").replace(BLANK, " ").trim().normalize("NFC");
}

export function isMustPass(tags: readonly string[], mustPassTags: readonly string[]): boolean {
  const required = new Set(mustPassTags.map(tagKey));
  return tags.some(tag => tagKey(tag) !== UNTAGGED && required.has(tagKey(tag)));
}

/**
 * One row per tag: must-pass tags in policy order, then the rest by name, then untagged cases.
 * A must-pass tag that no case has keeps a row with a total of 0, because the gate fails on it.
 */
export function tagResults(cases: readonly TaggedCase[], mustPassTags: readonly string[]): TagResult[] {
  if (cases.length > L.MAX_CASES || cases.some(item => (item.tags?.length ?? 0) > L.MAX_TAGS)) {
    throw new RangeError("Results by tag cover at most 50 cases with 8 tags each.");
  }
  const rows = new Map<string, TagResult>();
  /** Shows the first spelling, because a key has lost the characters that hold some emoji together. */
  const row = (key: string, spelling: string, mustPass: boolean): TagResult => {
    const existing = rows.get(key);
    if (existing) return existing;
    const created = { tag: key === UNTAGGED ? UNTAGGED : spelling.normalize("NFC").trim(), total: 0, pass: 0, fail: 0, inconclusive: 0, mustPass };
    rows.set(key, created);
    return created;
  };
  for (const tag of mustPassTags) if (tagKey(tag) !== UNTAGGED) row(tagKey(tag), tag, true);
  const required = rows.size;
  for (const { tags, status } of cases) {
    if (!tags) continue;
    const own = new Map(tags.map(tag => [tagKey(tag), tag]));
    own.delete(UNTAGGED);
    for (const [key, spelling] of own.size ? own : [[UNTAGGED, UNTAGGED]]) {
      const counted = row(key, spelling, false);
      counted.total++;
      counted[status]++;
    }
  }
  const all = [...rows.values()];
  return [...all.slice(0, required), ...all.slice(required).sort((a, b) =>
    a.tag === UNTAGGED ? 1 : b.tag === UNTAGGED ? -1 : a.tag < b.tag ? -1 : 1)];
}
