/** Secret redaction for captured evidence.
 *
 * Runs before anything is persisted or transported. Values matching sensitive
 * key names are replaced wholesale rather than masked, and URLs are rewritten
 * so a credential in a query string cannot survive into a stored report.
 */
export const REDACTED_VALUE = "[REDACTED]";

/**
 * Wire redaction rules — which field names carry credentials, and which VALUE shapes are secrets
 * regardless of the field they sit in.
 *
 * These live in core because they are a property of the wire, not of one side of it. They were
 * implemented in the browser SDK, which was the only consumer until the driven path began capturing
 * request bodies straight from the network stack — those are raw and unscrubbed, and duplicating a
 * security regex to redact them would be the worst possible place to have two copies drift.
 */
// `token` must match auth CREDENTIALS, not compound design fields. Bare/separated `token(s)` and
// auth-prefixed tokens (accessToken, auth_token, sessionToken, …) are redacted; `colorToken`,
// `backgroundToken`, `tokenCount`, `designToken` are NOT — they were false-positives that redacted
// legitimate inspect/state output.
// `token` must match auth CREDENTIALS, not compound design fields (see note above). `cookie` is
// boundary-anchored the same way: it targets the `Cookie` / `Set-Cookie` HTTP HEADER names (which
// bundle the session credential and were the one wire payload reaching the journal + the agent
// unredacted), NOT any key that merely contains the substring — `scopecookie`, `cookieConsent`,
// `cookiePolicy` are legitimate app values an agent may need to read, and stay visible.
const SENSITIVE_KEY =
  /password|passwd|passcode|secret|(?:(?:access|refresh|auth|bearer|api|id|session|csrf|client)[-_]?tokens?|(?:^|[-_])tokens?(?=$|[-_]))|session[-_]?id|(?:^|[-_])(?:sid|pwd|jwt)(?=$|[-_])|authorization|(?:^|[-_])(?:set[-_])?cookie(?=$|[-_])|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|credit[-_]?card|card[-_]?number|cvv|cvc|ssn|(?:^|[-_])(?:signature|sig)$|(?:^|[-_])credential$|x-(?:amz|goog)-(?:signature|credential|security-token)$/i;

/**
 * The built-in rule, always available and never configurable.
 *
 * Separate from `isSensitiveKey` on purpose: the driven path needs a floor that no page-supplied
 * config can lower, and the conformance test needs something to compare an unconfigured policy
 * against. Every existing caller wants `isSensitiveKey`.
 */
export function defaultIsSensitiveKey(key: string): boolean {
  // The "ssn" inside businessName and className is no number of a person.
  return SENSITIVE_KEY.test(key.replace(/(?<=[a-z])ssN(?=[a-z])/g, 'ss_N'));
}

/**
 * An app's additions to (and subtractions from) the default rule.
 *
 * Additive by construction: `keys` can only ever redact MORE, and `allow` only exempts from the
 * DEFAULT rule. There is deliberately no way to replace the default set — a user who could would
 * eventually ship an app that leaks, and the runtime verification module would be the thing that recorded it.
 */
export interface RedactionConfig {
  /**
   * Extra keys to redact. A string matches a key name EXACTLY (case-insensitively) — `'code'` does
   * not redact `codeOwner` — and a RegExp is tested against the key. Use a string unless you need a
   * pattern: only strings cross the bridge (see `wireRedactionKeys`).
   */
  keys?: ReadonlyArray<string | RegExp>;
  /**
   * Keys to exempt from the DEFAULT rule, for the false positives every app has its own version of
   * (`designToken`, an internal `sessionId` that is not a credential). Exact, case-insensitive.
   * Loses to `keys`: an explicit redact instruction beats an exemption.
   */
  allow?: readonly string[];
}

/** A resolved rule. An object rather than a bare function so a caller can hold one per session. */
export interface RedactionPolicy {
  isSensitiveKey: (key: string) => boolean;
}

function normalizeNames(values: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const value of values ?? []) {
    const trimmed = value.trim().toLowerCase();
    if (trimmed.length > 0) out.add(trimmed);
  }
  return out;
}

/**
 * Resolve a config into a rule.
 *
 * `onWarn` fires ONCE here, at build time, rather than per key: the check runs on every serialized
 * key of every event, so a per-key warning would flood the console of the app it is trying to help.
 */
export function buildRedactionPolicy(
  config?: RedactionConfig,
  onWarn?: (message: string) => void,
): RedactionPolicy {
  const literalKeys = normalizeNames(
    config?.keys?.filter((k): k is string => 'string' === typeof k),
  );
  const patterns = (config?.keys ?? []).filter((k): k is RegExp => k instanceof RegExp);
  const allowed = normalizeNames(config?.allow);
  // Exempting a key the default rule calls a credential is a deliberate choice with a real blast
  // radius: that value now reaches the agent transcript and the on-disk journal. Say it once, name
  // the keys, and say nothing about the ordinary case — an exemption for a key the rule never
  // matched is the false-positive fix this option exists for, and warning about it would train
  // people to ignore the warning that matters.
  const exemptedCredentials = [...allowed].filter(
    (key) => defaultIsSensitiveKey(key) && !literalKeys.has(key),
  );
  if (exemptedCredentials.length > 0 && onWarn !== undefined) {
    onWarn(
      `[Run Phantom] redact.allow is exempting ${exemptedCredentials.join(', ')} from redaction. The ` +
        `default rule treats ${1 === exemptedCredentials.length ? 'that key' : 'those keys'} as a ` +
        `credential, so ${1 === exemptedCredentials.length ? 'its value' : 'their values'} will now ` +
        `reach the agent transcript and the on-disk journal in cleartext.`,
    );
  }
  return {
    isSensitiveKey: (key: string): boolean => {
      const normalized = key.toLowerCase();
      if (literalKeys.has(normalized)) return true;
      for (const pattern of patterns) {
        // `test` on a /g regex advances lastIndex between calls, so the same key alternates
        // true/false. Reset it rather than trusting every caller to omit the flag.
        pattern.lastIndex = 0;
        if (pattern.test(key)) return true;
      }
      if (allowed.has(normalized)) return false;
      return defaultIsSensitiveKey(key);
    },
  };
}

/**
 * The rule in force for THIS process.
 *
 * Ambient rather than threaded through the ~10 call sites that redact, so configuring it changes
 * every one of them at once and adding a new one cannot accidentally opt out. Set by `connect()` in
 * the browser, where one page means one config.
 *
 * The server deliberately does NOT set this. A daemon serves many sessions in one process, so an
 * ambient policy there would let one app's config decide another app's redaction; the driven path
 * holds its own policy per daemon instead, built only from what sessions declared as EXTRA keys.
 */
let activePolicy: RedactionPolicy | undefined;

export function setActiveRedactionPolicy(policy: RedactionPolicy): void {
  activePolicy = policy;
}

export function resetActiveRedactionPolicy(): void {
  activePolicy = undefined;
}

/** Whether a key carries a credential, under the policy in force. */
export function isSensitiveKey(key: string): boolean {
  return activePolicy === undefined ? defaultIsSensitiveKey(key) : activePolicy.isSensitiveKey(key);
}

/** Names that count the tokens of a model. The word before `tokens` has to be known, because `backup_tokens` and `api_tokens` open something. */
const TOKEN_COUNT = /(?:^|\.|(?:^|[_.-])(?:input|output|prompt|completion|candidates|total|max|min|cached?|reasoning|thinking|read|write|creation|audio|text|image|num|new|budget|prediction|used|remaining|context|estimated)[_.-])tokens(?:$|[_.-](?:count|details?|usage|used|left|remaining|limit|budget|per_(?:second|minute|hour|day))$)|(?:^|[_.-])token_(?:count|details?|usage|limit|budget)$/i;
const COUNT = /^~?(?:\d{1,7}|\d{1,3}(?:[,_]\d{3}){1,3})$/;
/** Without the marks behind a word in a sentence. A pattern for this takes quadratic time on a long row of marks. */
export function withoutEndMarks(text: string): string {
  let end = text.length;
  while (end > 0 && '.!?:;)]*`'.includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}
/** Whether this counts the tokens of a model, as `total_tokens: 1200` does. Inside an object, every field has to. No model nests them deeper than this, and a hostile object could go on until the stack ends. */
export const isMeasured = (key: string, value: unknown, depth = 0): boolean => depth < 8 && TOKEN_COUNT.test(key) && (value === null || typeof value === 'number' && COUNT.test(String(value)) || typeof value === 'string' && COUNT.test(withoutEndMarks(value))
  || !!value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([name, inner]) => isMeasured(name, inner, depth + 1)));
/** Whether a field holds a credential, under the policy in force. */
export const isSensitiveField = (key: string, value?: unknown): boolean => isSensitiveKey(key) && !isMeasured(key, value);

/** A path segment name that is typically followed by a single-use secret token in the NEXT segment. */
const SENSITIVE_PATH_SEGMENT =
  /^(reset|verify|verification|confirm|activate|invite|magic|magiclink|token|key|oauth|unsubscribe|password)$/i;
/** Only mask a following segment that looks token-like — short ids/words (`reset/form`) are left alone. */
const PATH_TOKEN_MIN_LENGTH = 12;

/** Decode names only for matching; keep their original spelling in the returned URL. */
function decodedUrlName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    // Malformed escapes are observable input, not a reason to interrupt the host app.
    return name;
  }
}

/**
 * Redact credential-bearing values in a URL so they don't leak into the agent transcript / flow / run
 * artifacts: query params (`?access_token=…`, signed-URL keys), the authority's userinfo, path-embedded
 * tokens (`/reset/<token>`, `/invite/<token>`), and the fragment an OAuth implicit flow uses. The URL is
 * returned byte-for-byte when nothing matched.
 *
 * Lives in core, beside the key rule, because it is a property of the WIRE rather than of one side of
 * it. It was implemented in the browser SDK, which was the only consumer until the driven path began
 * building NET_DETAIL straight from the network stack: those URLs are raw, and a second copy of this
 * heuristic is the worst possible thing to let drift.
 *
 * `isSensitive` defaults to the ambient rule, which is what the browser wants. The server passes its
 * own session policy explicitly, because a daemon serves many apps in one process and has no ambient
 * rule to consult.
 */
export function redactUrl(
  raw: string,
  isSensitive: (key: string) => boolean = isSensitiveKey,
): string {
  const hashStart = raw.indexOf('#');
  const hash = -1 === hashStart ? '' : raw.slice(hashStart);
  const beforeHash = -1 === hashStart ? raw : raw.slice(0, hashStart);
  const queryStart = beforeHash.indexOf('?');
  const pathPart = -1 === queryStart ? beforeHash : beforeHash.slice(0, queryStart);
  const query = -1 === queryStart ? '' : beforeHash.slice(queryStart + 1);

  let changed = false;

  // Credentials in the authority (`scheme://user:pass@host`) never belong in a transcript.
  // Match to the LAST `@` before the path (`[^/]*@`, greedy), not the first — a password containing
  // `@` (`user:p@ss@host`) otherwise left its tail (`ss@host`) in the clear.
  let authority = pathPart;
  const userinfo = /^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i.exec(pathPart);
  if (userinfo !== null) {
    authority = `${userinfo[1] ?? ''}${REDACTED_VALUE}@${pathPart.slice(userinfo[0].length)}`;
    changed = true;
  }

  let newQuery = query;
  if (query !== '') {
    // One pass: URLSearchParams.set rescans every parameter, which is quadratic in a captured query.
    const params = new URLSearchParams();
    const redacted = new Set<string>();
    for (const [key, value] of new URLSearchParams(query)) {
      if (!isSensitive(key)) {
        params.append(key, value);
      } else if (!redacted.has(key)) {
        redacted.add(key);
        params.append(key, REDACTED_VALUE);
      }
    }
    if (redacted.size > 0) {
      newQuery = params.toString();
      changed = true;
    }
  }

  const segments = authority.split('/');
  for (let i = 0; i + 1 < segments.length; i++) {
    const name = segments[i];
    const next = segments[i + 1];
    if (
      name !== undefined &&
      next !== undefined &&
      next.length >= PATH_TOKEN_MIN_LENGTH &&
      SENSITIVE_PATH_SEGMENT.test(decodedUrlName(name))
    ) {
      segments[i + 1] = REDACTED_VALUE;
      changed = true;
    }
  }

  // OAuth implicit flow puts the access_token in the FRAGMENT (`#access_token=…`), and hash-routers carry
  // `?token=…` in the hash — redact sensitive params there too, leaving plain anchors (`#section`) alone.
  //
  // The key is anchored to the delimiter that must precede it rather than being allowed to start
  // anywhere. Unanchored, `([A-Za-z0-9_.-]+)=` can begin at every index of a long run of `-` and
  // rescan the rest of it each time, which is quadratic in the length of the fragment. That was
  // harmless while this only ever ran in the page on the app's own URLs; it runs in the daemon now,
  // over URLs read off the network stack, so the input is no longer the app's to vouch for.
  // Anchoring costs nothing: `#`, `&`, `?` and `/` are already outside the key character class, so
  // every key this matched before began right after one of them.
  let newHash = hash;
  if (hash.length > 1) {
    newHash = hash.replace(
      /(^|[#&?/])([A-Za-z0-9_.%-]+)=([^&\s]+)/g,
      (m: string, delimiter: string, key: string) =>
        isSensitive(decodedUrlName(key)) ? `${delimiter}${key}=${REDACTED_VALUE}` : m,
    );
    if (newHash !== hash) changed = true;
  }

  if (!changed) return raw;
  const queryOut = -1 === queryStart ? '' : `?${newQuery}`;
  return `${segments.join('/')}${queryOut}${newHash}`;
}

/** Cap on how many declared keys travel in a hello — a bound, not a limit anyone should reach. */
export const MAX_WIRE_REDACT_KEYS = 64;
/** Cap on one declared key's length, so a hello cannot be inflated by a pathological name. */
export const MAX_WIRE_REDACT_KEY_LENGTH = 128;

/**
 * The part of a config that may cross the bridge, so the server redacts an app's own credentials on
 * the driven path too — where request bodies are captured raw from the network stack and never pass
 * through the SDK at all.
 *
 * Two deliberate exclusions, and both are the safe direction of the asymmetry:
 *
 *  - **RegExp entries do not travel.** Compiling a pattern that arrived over a socket and running it
 *    against every key of every request body is a ReDoS surface handed to whatever is on the page.
 *    A dropped pattern means the driven path over-redacts relative to the config, never under.
 *  - **`allow` never travels.** It is the only part of the config that REMOVES redaction, so a page
 *    able to send it could quietly un-redact `password` in the daemon's journal for every session.
 *    The driven path keeps the default floor.
 *
 * Both limitations are documented for users in docs/usage.md ("Extending the redaction rules").
 */
export function wireRedactionKeys(config?: RedactionConfig): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of config?.keys ?? []) {
    if (typeof key !== 'string') continue;
    const trimmed = key.trim();
    if (0 === trimmed.length || trimmed.length > MAX_WIRE_REDACT_KEY_LENGTH) continue;
    const normalized = trimmed.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(trimmed);
    if (out.length >= MAX_WIRE_REDACT_KEYS) break;
  }
  return out;
}

// High-confidence credential SHAPES, redacted regardless of key name — for scanning body/value text where
// a secret can sit under a benign key (`{"note":"<jwt>"}`, `<meta content="sk_live_…">`). Deliberately
// narrow (JWT, known provider prefixes) so it never corrupts legitimate prose the way a broad
// entropy/length heuristic would.
//
// Every entry is a vendor-RESERVED prefix plus a length floor, which is the property that makes the
// rule safe to widen: `github_pattern_matching`, `ASIAN_MARKETS`, and `AIzawa` are all prose that
// starts with one of these prefixes and none of them reaches the floor. A vendor that ships a new
// prefix belongs here; a shape recognisable only by entropy does not.
//
//  - `AKIA` / `ASIA` are both AWS access key ids: long-term and STS-temporary. They are the same 20
//    characters and leak from the same places, so covering one and not the other was an accident of
//    which one got written down first.
//  - `github_pat_` is GitHub's fine-grained token, now the default a user is handed. It does not
//    share the `gh[pousr]_` shape of the classic tokens.
//  - `AIza` is the Google API key handed out for Maps/Firebase/YouTube, the one credential most
//    likely to sit in a front-end request this SDK is watching.
//  - `sk-<product>-` covers the LLM-provider keys (OpenAI `sk-proj-`, Anthropic `sk-ant-`). The
//    product segment is required, or 32 letters and digits without a break as in the older OpenAI
//    keys: bare `sk-` is two characters and would catch prose.
const PREFIXED_SECRET =
  /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|sk-(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|\bsk-(?:or-v1-)?[A-Za-z0-9]{32,}|\bgsk_[A-Za-z0-9]{32,}|\bxai-[A-Za-z0-9]{40,}|\bglpat-[A-Za-z0-9_-]{20,}|\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|\bSK[0-9a-f]{32}\b|(?:AKIA|ASIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,}|ya29\.[A-Za-z0-9._-]{20,}|\bnpm_[A-Za-z0-9_-]{30,}|\bhf_[A-Za-z0-9_-]{20,}/g;
// A missing terminator is still credential content. Withhold the remainder
// instead of letting a transport cap publish the beginning of a private key.
const PRIVATE_KEY_BLOCK = /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;

const JWT_PREFIX = 'eyJ';
const JWT_SEGMENT_MIN_LENGTH = 4;

/**
 * Finds `eyJ<segment>.<segment>.<segment>`, each segment being 4 or more of [A-Za-z0-9_-].
 *
 * As a regular expression this restarts at every `eyJ` in a long run and rescans the rest of the run
 * each time, which is quadratic, and captured text can be megabytes long. A segment always extends to
 * the end of its run, so once one `eyJ` in a run has no valid tail, no later one in that run has either.
 */
function jwtFinder(text: string): (from: number) => { start: number; end: number } | null {
  const run = /[A-Za-z0-9_-]*/y;
  const runEnd = (from: number): number => {
    run.lastIndex = from;
    run.exec(text);
    return run.lastIndex;
  };
  const segmentEnd = (dot: number): number => {
    if (text[dot] !== '.') return -1;
    const end = runEnd(dot + 1);
    return end - dot - 1 >= JWT_SEGMENT_MIN_LENGTH ? end : -1;
  };
  let headEnd = -1;
  let tailEnd = -1;
  return (from) => {
    let start = text.indexOf(JWT_PREFIX, from);
    while (start !== -1) {
      if (start >= headEnd) {
        headEnd = runEnd(start);
        const payloadEnd = segmentEnd(headEnd);
        tailEnd = payloadEnd === -1 ? -1 : segmentEnd(payloadEnd);
      }
      if (tailEnd !== -1 && headEnd - start - JWT_PREFIX.length >= JWT_SEGMENT_MIN_LENGTH) {
        return { start, end: tailEnd };
      }
      start = text.indexOf(JWT_PREFIX, headEnd);
    }
    return null;
  };
}

/** Redact high-confidence secret shapes anywhere in a text/value, independent of any surrounding key. */
export function scrubKnownSecrets(text: string): string {
  const source = text.replace(PRIVATE_KEY_BLOCK, REDACTED_VALUE);
  if (!source.includes(JWT_PREFIX)) return source.replace(PREFIXED_SECRET, REDACTED_VALUE);

  const nextJwt = jwtFinder(source);
  const nextPrefixed = (from: number): { start: number; end: number } | null => {
    PREFIXED_SECRET.lastIndex = from;
    const match = PREFIXED_SECRET.exec(source);
    return match === null ? null : { start: match.index, end: match.index + match[0].length };
  };
  let out = '';
  let position = 0;
  let jwt = nextJwt(0);
  let prefixed = nextPrefixed(0);
  while (jwt !== null || prefixed !== null) {
    const next = prefixed === null || (jwt !== null && jwt.start < prefixed.start) ? jwt! : prefixed;
    out += source.slice(position, next.start) + REDACTED_VALUE;
    position = next.end;
    if (jwt !== null && jwt.start < position) jwt = nextJwt(position);
    if (prefixed !== null && prefixed.start < position) prefixed = nextPrefixed(position);
  }
  return out + source.slice(position);
}

/** The start of a text field, as in JSON or Python, also with quotes that were escaped again, and of `NAME=value`, as in a shell. */
const FIELD = /(\\{0,7}["'])([A-Za-z_][A-Za-z0-9_.-]{0,63})\1\s{0,8}:\s{0,8}(\\{0,7}["'])|(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]{0,63})=(?!=)(\\{0,7}["']|)/g;
const BARE_VALUE = /[^\s,;&"'<>\\]*/y;
const REST_OF_LINE = /[^\r\n]*/y;
const QUOTED_VALUE_LENGTH = 4096;
export const namesCredential = (key: string): boolean => defaultIsSensitiveKey(key) || /[-_]pass$/i.test(key);
export const isCount = (key: string, value: unknown): boolean => isMeasured(key, value) || /[-_]pass$/i.test(key) && /^\d{1,4}$/.test(String(value));

/**
 * Where a quoted value ends. Its own quotes carry `escapes` backslashes, and one inside it carries more: `"` holds `\"`, and `\"` holds
 * `\\\"`. A value that does not end soon was cut, and then the rest of its line belongs to it.
 */
function quotedValueEnd(text: string, start: number, delimiter: string): number {
  const quote = delimiter.slice(-1);
  const escapes = delimiter.length - 1;
  for (let at = text.indexOf(quote, start); at !== -1 && at - start <= QUOTED_VALUE_LENGTH; at = text.indexOf(quote, at + 1)) {
    let before = at;
    while (before > start && text[before - 1] === '\\') before--;
    if ((at - before) % (2 * (escapes + 1)) === escapes) return at - escapes;
  }
  REST_OF_LINE.lastIndex = start;
  return start + (REST_OF_LINE.exec(text)?.[0].length ?? 0);
}

/** `n === 1 ? "token" : "tokens"` is a choice and no field. */
export const AFTER_QUESTION_MARK = /\?\s{0,8}$/;
/** These name a credential and hold none: a kind, the place on a list, or what happened to it. */
const NO_LOGIN = /type$|(?:next|prev(?:ious)?)[-_]?page[-_]?token$/i;
export const STATE = /^(?:true|false|yes|no|none|sent|done|pending|requested|required|completed?|succeeded|success|failed|expired|changed|updated)$/i;
/** Only the start of a field is matched first, so a credential inside the value of another field is found as well. */
function scrubNamedFields(text: string, onlyData = false): string {
  let out = '';
  let position = 0;
  FIELD.lastIndex = 0;
  for (let field = FIELD.exec(text); field !== null; field = FIELD.exec(text)) {
    const [whole, , quotedKey, valueQuote, assignedKey, assignedQuote] = field;
    const key = quotedKey ?? assignedKey;
    if (!namesCredential(key) || (onlyData && (assignedKey !== undefined || AFTER_QUESTION_MARK.test(text.slice(Math.max(0, field.index - 9), field.index))))) {
      // The quote before the value can also be the one that opens the next key.
      FIELD.lastIndex = Math.max(field.index + 1, FIELD.lastIndex - (valueQuote ?? assignedQuote).length);
      continue;
    }
    const start = field.index + whole.length;
    const delimiter = valueQuote ?? assignedQuote;
    BARE_VALUE.lastIndex = start;
    const end = delimiter ? quotedValueEnd(text, start, delimiter) : start + (BARE_VALUE.exec(text)?.[0].length ?? 0);
    const value = text.slice(start, end);
    if (value === '' || isCount(key, value) || (onlyData && (NO_LOGIN.test(key) || STATE.test(value))) || (!delimiter && /^(?:null|none|true|false)$/i.test(value))) continue;
    out += text.slice(position, start) + REDACTED_VALUE;
    position = end;
    FIELD.lastIndex = position;
  }
  return out + text.slice(position);
}
/** The name and password in an address of any kind, such as that of a database. A number and a slash are a port. */
export const URL_LOGIN = /\b(?!(?:https?|wss?):)([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@:"'<>]{0,256}:(?!\d{1,5}\/)[^\s"'<>]{1,256}@/gi;

/** Logins in data: a field of JSON or of a dictionary, or in an address. Code such as `api_key=key` stays whole, because a reader could take a mark in it for a fault. */
export const scrubLogins = (text: string): string => scrubNamedFields(text, true).replace(URL_LOGIN, `$1${REDACTED_VALUE}@`);

/**
 * Free-text credential scrub shared by team ingest and the provider summary
 * excerpt: known secret shapes, sensitive URL parts, auth schemes and
 * `key: value` credential headers.
 */
export function scrubSecretText(text: string): string {
  // The JWT recognizer backtracks on long base64 runs without dots.
  // Bound ambiguous tokens before invoking it, keeping their loss explicit.
  // They also read one word at a time, and a private key spans many.
  let safe = text.replace(PRIVATE_KEY_BLOCK, REDACTED_VALUE).replace(/[A-Za-z0-9_.-]+/g, token => token.length > 256 && token.includes("eyJ") ? "[UNAVAILABLE]" : scrubKnownSecrets(token));
  safe = safe.replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, url => redactUrl(url, defaultIsSensitiveKey));
  safe = safe.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]{8,}/gi, "[REDACTED]");
  safe = scrubNamedFields(safe).replace(URL_LOGIN, `$1${REDACTED_VALUE}@`);
  return safe.replace(/\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|password|cookie|set-cookie)\s*[:=]\s*[^\r\n,;]+/gi, "[REDACTED]");
}
