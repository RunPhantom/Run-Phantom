import { describe, expect, test } from "bun:test";
import { failureSignature, HIDDEN, runFailureSignature, SIGNATURE_LIMITS, type Failure, type FailureSignature, type TraceStep } from "../src/evaluations/failure-signature";

/** The module must stand on its own, so most tests use a redaction that finds nothing. */
const same = (text: string) => text;
const failure = (message: string | null, changes: Partial<Failure> = {}): Failure =>
  ({ source: "error", agent: "support-agent", step: "issue_refund", errorClass: null, errorCode: null, httpStatus: null, message, ...changes });
const sign = (message: string | null, changes: Partial<Failure> = {}) => failureSignature(failure(message, changes), same);
const FIELDS = { errorClass: "LedgerError", errorCode: "ECONNRESET", httpStatus: 500 };
const keyOf = (result: FailureSignature) => { if (!result.grouped) throw new Error(`ungrouped: ${result.reason}`); return result.key; };
const pattern = (message: string) => { const result = sign(message); return result.grouped ? result.pattern : result.reason; };
const ID = ["550e8400-e29b-41d4-a716-446655440000", "123e4567-e89b-42d3-a456-426614174000"];

describe("structured fields", () => {
  test("each field keeps groups apart, and text cannot move between them", () => {
    const changes: Array<Partial<Failure>> = [{}, { agent: "billing-agent" }, { step: "lookup" }, { source: "standingCheck" }, { errorClass: "LedgerError" }, { errorCode: "LedgerError" }, { errorCode: 404 }, { httpStatus: 404 }];
    expect(new Set(changes.map(change => keyOf(sign("Order not found", change)))).size).toBe(changes.length);
    expect(keyOf(sign("x y", { agent: "a", step: 'b","c' }))).not.toBe(keyOf(sign("x y", { agent: 'a","b', step: "c" })));
  });
  test("a number and the same number as text are one code, and a blank field is absent", () => {
    expect(keyOf(sign("Closed", { errorCode: -32000 }))).toBe(keyOf(sign("Closed", { errorCode: "-32000" })));
    expect(keyOf(sign("Closed", { errorCode: " ", errorClass: "" }))).toBe(keyOf(sign("Closed")));
  });
  test("with no message, a specific error code is needed", () => {
    for (const message of [null, "", " \n ", ID[0]]) {
      for (const change of [{}, { errorClass: "TypeError" }, { httpStatus: 500 }, { errorClass: "APIError", httpStatus: 500 }, { errorCode: 500, httpStatus: 500 }]) expect(sign(message, change)).toEqual({ grouped: false, reason: "tooFewFields" });
      expect(sign(message, { errorCode: "ECONNRESET" })).toMatchObject({ grouped: true, messageUse: "absent", pattern: null });
    }
  });
  test("a code that only repeats the status or class, or says nothing, cannot group a missing or withheld message", () => {
    const codes = [400, "400", "HTTP_400", "400 ", "400.0", "BAD_REQUEST", "bad_request", "ERR_BAD_REQUEST", "invalid_request_error", "BadRequestError", "error", "Error", "unknown", "0", "1", "500", "E_WRITE", "ENOENT", "card_declined", "ECONNRESET "];
    for (const errorCode of codes) for (const httpStatus of [null, 400, 502]) for (const message of [null, "Unsupported parameter: max_tokens", "This model's maximum context length is 8192 tokens"])
      expect({ errorCode, result: sign(message, { errorClass: "BadRequestError", errorCode, httpStatus }) }).toEqual({ errorCode, result: { grouped: false, reason: "tooFewFields" } });
  });
  test("a status outside 100 to 999 is refused", () => {
    for (const httpStatus of [99, 1000, 0, -1, 404.5, NaN, Infinity]) expect(sign("Order not found", { httpStatus })).toEqual({ grouped: false, reason: "unclearField" });
    for (const httpStatus of [100, 999]) expect(sign("Order not found", { httpStatus })).toMatchObject({ httpStatus });
  });
  test("an agent or step name that may carry a value is compared but not shown, and ordinary names are shown", () => {
    for (const part of ["agent", "step"]) {
      for (const name of [" ", "[REDACTED]", "Charge ***", "x".repeat(SIGNATURE_LIMITS.MAX_NAME + 1)]) expect({ part, name, result: sign("Order not found", { [part]: name }) }).toEqual({ part, name, result: { grouped: false, reason: "unclearField" } });
      const hiddenNames = ["login (password: hunter)", "login pass=hunter", "session_id:Paris", "lookup sam@example.com", "lookup https://x.example.com", `run ${ID[0]}`, "run 123e4567-e89b-12d3-a456-426614174000", "lookup aB3dE6gH9jK2mN5p", "charge 4242.4242.4242.4242", "a\nb", "a\u200bb",
        "sshpass -p swordfish ssh deploy", "mysql -uroot -pswordfish", "curl -u sam:swordfish", "password swordfish", "Bearer swordfish", "unlock code swordfish", "PIN 4821", "PIN-4821", "token sk-abcdefgh", "swordfish password", "ledgerctl --with swordfish", "ledgerctl \u2014with swordfish", "fetch sam:swordfish", "echo swordfish | ledgerctl", "password/swordfish", "password\u00a0swordfish"];
      for (const name of hiddenNames) expect({ name, result: sign("Order not found", { [part]: name }) }).toMatchObject({ name, result: { grouped: true, [part]: HIDDEN } });
      expect(new Set(hiddenNames.map(name => keyOf(sign("Order not found", { [part]: name })))).size).toBe(hiddenNames.length);
      for (const name of ["reset_password", "Ledger::write", "chat gpt-4o", "tool:search", "Search & summarise", "Refund - retry", "auth.login", "POST /api/orders", "mcp__linear-server__list_issue_comments_for_project", "検索"]) expect(sign("Order not found", { [part]: name })).toMatchObject({ grouped: true, [part]: name });
    }
  });
  test("an error class or code is always compared, and shown only when it is safe", () => {
    const shown = { errorClass: ["TypeError", "S3UploadFailedError", "Web3ValidationError", "Http2Exception", "KeyError", "Error"], errorCode: ["ECONNREFUSED", "E_WRITE", "card_declined", "rate_limit_exceeded", "invalid_api_key", "-32000", "51", "ERR_INVALID_ARGUMENT"] };
    const secret = ["password swordfish", "Invalid password swordfish", "sshpass -p swordfish", "sam:swordfish", "swordfish", "PasswordError: swordfish", "swordfish.Error", "4242 4242 4242 4242", "4821", "482913", "qWeRtYuIoPaSdFgH", "hunter2pass", "hunter2pass_error", ID[0], "sam@example.com", "a\nb", "検索"];
    for (const part of ["errorClass", "errorCode"] as const) {
      for (const value of shown[part]) expect(sign("Order lost", { [part]: value })).toMatchObject({ grouped: true, [part]: value });
      for (const value of secret) {
        const result = sign("Order lost", { [part]: value });
        expect({ value, result }).toMatchObject({ value, result: { grouped: true } });
        expect(JSON.stringify(result)).not.toContain(value === "swordfish.Error" ? "swordfish" : value);
        expect((result as Record<string, unknown>)[part]).toContain(HIDDEN);
      }
      expect(new Set([...shown[part], ...secret].map(value => keyOf(sign("Order lost", { [part]: value })))).size).toBe(shown[part].length + secret.length);
      for (const value of ["[REDACTED]", "Card dec...", "Card\ufffd", "x".repeat(SIGNATURE_LIMITS.MAX_NAME + 1)]) expect(sign("Order lost", { [part]: value })).toEqual({ grouped: false, reason: "unclearField" });
    }
    expect(sign("Order lost", { errorClass: "openai.RateLimitError" })).toMatchObject({ errorClass: `${HIDDEN}RateLimitError` });
    const redact = (text: string) => text.replace("plainword", "[REDACTED]");
    for (const part of ["agent", "step", "errorClass", "errorCode"]) expect(failureSignature(failure("Order not found", { [part]: "plainword" }), redact)).toEqual({ grouped: false, reason: "unclearField" });
  });
  test("a key is stable", () => {
    const result = sign("Order not found", FIELDS);
    expect(result).toEqual({ grouped: true, key: "3bc578c55bbd12842f0c0248048f4d9ac1c5f66cd2ebd0a22831ba87d5e165b1", signatureVersion: 1, source: "error", agent: "support-agent", step: "issue_refund", ...FIELDS, messageUse: "compared", pattern: "Order not found" });
  });
});

describe("message text", () => {
  test("only unmistakable identifiers are replaced", () => {
    for (const [frame, kind, values] of [
      ["Order X not found", "uuid", ID], ["Order X not found", "hex", ["507f1f77bcf86cd799439011", "64b7f0c2a1e9d83f5c6b7a90"]],
      ["Stopped at X.", "time", ["2026-12-22T10:00:00Z", "2024-02-29T23:59:59Z"]], ["Stopped at X.", "time", ["2026-12-22 11:30:59.123+05:30", "2025-01-02 00:00:00.999+05:30"]],
    ] as const) {
      const results = values.map(value => sign(frame.replace("X", value)));
      expect(new Set(results.map(keyOf)).size).toBe(1);
      for (const result of results) expect(result).toMatchObject({ pattern: frame.replace("X", `{${kind}}`) });
    }
  });
  test("the traceback behind an error is not part of the message", () => {
    const said = "RateLimitError('Error code: 429 - Rate limit reached')", trace = (line: number) => `Traceback (most recent call last):\n\n  File "/app/auth/keys.py", line ${line}, in post\n    return self.request(\n    ...<53 lines>...\n    )\n`;
    expect(keyOf(sign(said + trace(12)))).toBe(keyOf(sign(said)));
    expect(keyOf(sign(`${said}\n${trace(90)}`))).toBe(keyOf(sign(said)));
    expect(keyOf(sign("RateLimitError('Error code: 429 - Quota reached')" + trace(12)))).not.toBe(keyOf(sign(said)));
    // The error that the traceback ends with can be the cause, so another one is another failure.
    const caused = (cause: string) => keyOf(sign(`Tool refund failed\n${trace(12)}${cause}\n`));
    expect(caused("ValueError: order is frozen")).toBe(caused("ValueError: order is frozen"));
    expect(caused("ValueError: order is frozen")).not.toBe(caused("ConnectionError: bank refused"));
    const grouped = (cause: string) => keyOf(sign(`Tools failed (1 sub-exception)\n${trace(12)}    | Traceback (most recent call last):\n    |   File "/app/shop.py", line 3, in run\n    | ${cause}\n    +------------------------------------\n`));
    expect(grouped("ValueError: order is frozen")).not.toBe(grouped("ConnectionError: bank refused"));
    // Without the error in front of it, the traceback is all that is known, and this one has a gap.
    expect(sign(trace(12)).grouped).toBe(false);
    expect(sign(`RateLimitError('Error code: 429 - Rate ...')${trace(12)}`)).toEqual({ grouped: false, reason: "cutShort" });
  });
  test("a URL is hidden but still compared", () => {
    const [declined, duplicate] = ["declined", "duplicate"].map(reason => sign(`Refund failed, see https://x.example.com/errors/${reason}`));
    expect(declined).toMatchObject({ pattern: `Refund failed, ${HIDDEN}` });
    expect(keyOf(declined)).not.toBe(keyOf(duplicate));
    const [one, two] = ID.map(id => sign(`GET https://x.example.com/orders/${id} was refused`));
    expect(keyOf(one)).toBe(keyOf(two));
  });
  test("everything else is compared exactly, so these stay apart", () => {
    for (const [left, right] of [["Order 249 not found", "Order 18 not found"], ["Order not found", "order not found"], ["Order not found", "Order  not found"], ["Order not found", "Order not found "], ["Order {uuid} lost", `Order ${ID[0]} lost`],
      ["Issuer replied 39:51", "Issuer replied 39:05"], ["Bank DEC 51", "Bank DEC 05"], ["Stopped 2026-13-22 10:00:00", "Stopped 2026-14-22 10:00:00"], ["Due 2026-12-22", "Due 2026-12-23"], ["Ledger 0xffffffff80070005", "Ledger 0xffffffff80070002"], ["Ledger 00000000C0000005", "Ledger 00000000C0000006"], ["51", "05"],
      ["Failed to start postgresql@main.service", "Failed to start redis@cache.service"], ["No matching version found for left@1.0.0-rc.beta", "No matching version found for right@2.0.0-rc.beta"], ["Refund failed: card.declined@visa.issuer", "Refund failed: card.expired@visa.issuer"], ["Mail to sam@example.com lost", "Mail to ana@example.com lost"],
      ["Ledger replied ffffffffffffffff80070005", "Ledger replied ffffffffffffffff80070002"], ["Ledger replied 000000000000000080070005", "Ledger replied 0000000000000000800700ab"], ["No class {00024500-0000-0000-C000-000000000046}", "No class {0002DF01-0000-0000-C000-000000000046}"],
      ["注文が見つかりません", "支払いが見つかりません"], ["Ledger \0uuid\0 rejected", `Ledger ${ID[0]} rejected`], ["Ledger\u200brejected", "Ledgerrejected"]]) {
      expect({ left, apart: apart(left, right) && apart(left, right, FIELDS) }).toEqual({ left, apart: true });
    }
  });
  test("a code after a time, and the form of an identifier, are compared", () => {
    const at = "2026-12-22 10:00:00";
    for (const [left, right] of [[`${at}-5001 rejected`, `${at}-4042 rejected`], [`${at}-2002 rejected`, `${at}-2025 rejected`], [`Refund failed: ${at},51`, `Refund failed: ${at},05`], [`${at},404,GET /orders failed`, `${at},500,GET /orders failed`], [`Refund failed: ${at}.51`, `Refund failed: ${at}.05`],
      ["Invalid datetime 2026-12-22T10:00:00", "Invalid datetime 2026-12-22T10:00:00Z"], ["Invalid datetime 2026-12-22T10:00:00Z", "Invalid datetime 2026-12-22 10:00:00Z"], ["Invalid datetime 2026-12-22T10:00:00Z", "Invalid datetime 2026-02-30T10:00:00Z"], ["Invalid datetime 2026-02-29T10:00:00Z", "Invalid datetime 2024-02-29T10:00:00Z"],
      [`Invalid datetime ${at}+99:99`, `Invalid datetime ${at}+98:99`], [`Zone refused ${at}+05:30`, `Zone refused ${at}+01:00`], ["Starts 0001-01-01T00:00:00Z", "Starts 2026-12-22T10:00:00Z"],
      ["Bank replied 43617264206465636c696e6564", "Bank replied 416c726561647920726566756e646564"], ["Bank replied 4361726420646563", "Bank replied 416c726561647920"], ["Bank replied 436172642064656e6965642e", "Bank replied 4163636f756e74206c6f636b"], ["Bank replied d0bad0b0d180d182d0b020d0", "Bank replied d181d187d0b5d18220d0b7d0"],
      ["Class not registered {9BA05972-F6A8-11CF-A442-00A0C90A8F39}", "Class not registered {72C24DD5-D70A-438B-8A42-98424B88AFB8}"], ["Class not registered {82C24DD5-D70A-438B-8A42-98424B88AFB8}", "Class not registered {72C24DD5-D70A-438B-8A42-98424B88AFB8}"],
      ["No service 0000180d-0000-1000-8000-00805f9b34fb", "No service 0000180f-0000-1000-8000-00805f9b34fb"], [`Order ${ID[0]} lost`, `Order ${ID[0].toUpperCase()} lost`]]) expect({ left, right, apart: apart(left, right) && apart(left, right, FIELDS) }).toEqual({ left, right, apart: true });
  });
  test("text masked or cut by another tool is left ungrouped", () => {
    for (const mark of ["***", "[Filtered]", "[MASKED]", "<hidden>", "(truncated)", "[cut]", "[object Object]", "[Object]", "[Circular *1]", "XXXXXXXX", "\u2022\u2022\u2022\u2022", "(+120 chars)", "<12 bytes>", "__FILTERED__", "{omitted}"]) {
      expect({ mark, result: sign(`Refund failed: ${mark}`, FIELDS) }).toEqual({ mark, result: { grouped: false, reason: "cutShort" } });
      for (const part of ["agent", "step", "errorClass", "errorCode"]) expect(sign("Order lost", { [part]: `Refund ${mark}` })).toEqual({ grouped: false, reason: "unclearField" });
    }
    for (const message of ["Refund failed (execute_refund)", 'Ledger replied {"object":"error","reason":"declined"}', "Amount must be a number (got an array)"]) expect(sign(message)).toMatchObject({ messageUse: "compared" });
    expect(sign("Refund failed: ????", FIELDS)).toEqual({ grouped: false, reason: "unreadable" });
  });
  test("text that cannot be compared is left ungrouped, even with every field", () => {
    for (const [message, reason] of [["Upstream said the ledger is being...", "cutShort"], ["Upstream said the ledger is\u2026", "cutShort"], ['"Internal S"... is not valid JSON', "cutShort"], ["Refund rejected [TRUNCATED]", "cutShort"], ["Ledger rejected \ufffd\ufffd", "unreadable"]] as const) expect(sign(message, FIELDS)).toEqual({ grouped: false, reason });
  });
  test("lengths at, below and above", () => {
    const text = (length: number) => "ledger is ".repeat(2000).slice(0, length - 1) + "x";
    for (const length of [SIGNATURE_LIMITS.MAX_PATTERN - 1, SIGNATURE_LIMITS.MAX_PATTERN, SIGNATURE_LIMITS.MAX_PATTERN + 1, SIGNATURE_LIMITS.MAX_MESSAGE]) {
      const shown = pattern(text(length))!;
      expect(shown.length).toBeLessThanOrEqual(SIGNATURE_LIMITS.MAX_PATTERN);
      expect(shown.endsWith(HIDDEN)).toBe(true);
    }
    for (let extra = 0; extra < 12; extra++) expect(pattern("a ".repeat(extra) + `${ID[0]} `.repeat(200))!.length).toBeLessThanOrEqual(SIGNATURE_LIMITS.MAX_PATTERN);
    // What is not shown is still compared.
    expect(apart(`${text(2000)} a`, `${text(2000)} b`)).toBe(true);
    expect(sign(text(SIGNATURE_LIMITS.MAX_MESSAGE + 1), FIELDS)).toEqual({ grouped: false, reason: "tooLong" });
  });
});

const apart = (left: string, right: string, changes: Partial<Failure> = {}) => {
  const [first, second] = [sign(left, changes), sign(right, changes)];
  return !(first.grouped && second.grouped && first.key === second.key);
};
describe("different failures never share a group", () => {
  const pairs: Array<[what: string, pairs: Array<[string, string]>]> = [
    ["HTTP status", [
      ["Ledger write failed: 404", "Ledger write failed: 500"], ["Ledger responded 404", "Ledger responded 500"], ["Ledger response status is 404", "Ledger response status is 500"],
      ["GET /orders 404", "GET /orders 500"], ["Upstream answered 401 to the refund", "Upstream answered 503 to the refund"], ["Ledger write failed 404", "Ledger write failed 500"],
      ["Ledger write failed, 404", "Ledger write failed, 500"], ["Ledger said 404", "Ledger said 500"], ["Ledger 404", "Ledger 500"], ["Expected 200, got 404", "Expected 200, got 500"],
      ["Received 404 errors from the ledger", "Received 500 errors from the ledger"], ["Ledger 404 blocks refunds", "Ledger 500 blocks refunds"], ["Ledger responded 301", "Ledger responded 302"],
      ["Ledger returned 4xx", "Ledger returned 5xx"], ["Ledger write failed: 401.1", "Ledger write failed: 403.6"], ["POST https://x.example.com/a -> 404", "POST https://x.example.com/a -> 500"], ["400 Bad ledger entry", "409 Bad ledger entry"],
      ["Refund 404 from the ledger", "Refund 500 from the ledger"], ["Payment 402", "Payment 500"], ["Ledger returned 404s", "Ledger returned 500s"], ["Ledger timeout 504", "Ledger timeout 408"], ["Upstream timeout: 504", "Upstream timeout: 524"],
      ["Retry stopped after 404", "Retry stopped after 429"], ["Expected 200 rather than 404", "Expected 200 rather than 500"], ["Request 404 failed", "Request 500 failed"], ["Mail rejected 550", "Mail rejected 554"],
    ]],
    ["error code", [
      ["Ledger write rejected: P2002", "Ledger write rejected: P2025"], ["Ledger write rejected (P2002)", "Ledger write rejected (P2025)"], ["Deploy failed with E1001", "Deploy failed with E2002"],
      ["Refund rejected by bank, reason R01", "Refund rejected by bank, reason R03"], ["Card declined (51)", "Card declined (05)"], ["SMS could not be delivered: 30007", "SMS could not be delivered: 30003"],
      ["Ledger write failed 0x80070005", "Ledger write failed 0x80070002"], ["Ledger write failed: e1001", "Ledger write failed: e2002"], ["Ledger write failed: 42P01", "Ledger write failed: 42703"],
      ["Ledger write failed: ORA-00942", "Ledger write failed: ORA-01017"], ["Ledger write failed: -2147024891", "Ledger write failed: -2147024894"], ["Ledger write rejected: ab12cd", "Ledger write rejected: ef34ab"],
      ["Ledger write rejected: err_9f3kQ2", "Ledger write rejected: err_77aB1z"], ["Bank rejected the order: 51", "Bank rejected the order: 14"], ["Ledger write rejected: 2b", "Ledger write rejected: 3d"],
      ["Refund declined 51/05", "Refund declined 14/05"], ["Expected 00 but got 51", "Expected 00 but got 05"], ["Unsupported TLS 1.2", "Unsupported TLS 1.3"], ["Ledger write rejected by rule 30007-2", "Ledger write rejected by rule 30003-2"],
      ["Ledger read of CVE-2024-1234 blocked", "Ledger read of CVE-2023-9999 blocked"], ["Ledger write rejected #12", "Ledger write rejected #14"],
      ["Refund failed: 51 was given", "Refund failed: 05 was given"], ["Refund failed: 12:51", "Refund failed: 12:05"], ["Refund failed - 12:51", "Refund failed - 12:05"], ["Refund failed after 51", "Refund failed after 14"], ["Bank said 51", "Bank said 05"], ["Refund failed: v1", "Refund failed: v2"], ["Refund failed\n51", "Refund failed\n14"], ["Refund failed because a1b2c3d4", "Refund failed because e5f6a7b8"], ["Ledger write rejected, error_id: 51", "Ledger write rejected, error_id: 14"], ["Ledger write stopped, commander2", "Ledger write stopped, commander3"],
    ]],
    ["reason in quotes", [
      ...["Refund failed Q", "Refund failed (Q)", "Refund failed - Q", "Refund failed, Q", "Refund failed due to Q", "Refund failed. Q", "Refund failed after Q", "Refund failed for Q", "Bank replied to the refund Q", "Q stopped the refund", "Refund failed, Q is all we know", "Refund status Q", "Refund Q", "Refund step Q"]
        .map((frame): [string, string] => [frame.replace("Q", "'card declined'"), frame.replace("Q", "'already refunded'")]),
      ['Refund failed ["card_declined"]', 'Refund failed ["duplicate"]'], ["Refund failed `declined`", "Refund failed `duplicate`"], ["Refund failed “declined”", "Refund failed “duplicate”"], ["Refund 'declined'", "Refund 'duplicate'"], ["Refund failed: '/declined'", "Refund failed: '/duplicate'"], ["Invalid token 'expired'", "Invalid token 'revoked'"],
      ['"Unauthorized" is not valid JSON', '"Forbidden" is not valid JSON'], [`Unexpected token 'T', "Too many requests" is not valid JSON`, `Unexpected token 'I', "Internal Server Error" is not valid JSON`], [`Unexpected token 'T', "Too many r"... is not valid JSON`, `Unexpected token 'I', "Internal S"... is not valid JSON`],
    ]],
    ["reason inside an ID, path or link", [
      ["Ledger write rejected: card_declined_v2", "Ledger write rejected: already_refunded_v2"], ["Ledger write rejected: declined_a1b2c3", "Ledger write rejected: expired_d4e5f6"], ["Ledger write rejected: a1b2c3d4_declined", "Ledger write rejected: a1b2c3d4_expired"],
      ["ERR_HTTP2_STREAM_ERROR on ledger write", "ERR_HTTP2_SESSION_ERROR on ledger write"], ["Refund failed: card/declined/bank", "Refund failed: already/refunded/today"], ["Refund failed: declined/a1b2c3d4", "Refund failed: expired/a1b2c3d4"],
      ["Refund failed: card\\declined", "Refund failed: already\\refunded"], ["Refund failed, see https://x.example.com/errors/card_declined", "Refund failed, see https://x.example.com/errors/duplicate"],
      ["Sent back to /login?error=access_denied", "Sent back to /login?error=server_error"], ["Refund failed: ledger.declined:51", "Refund failed: ledger.duplicate:12"], ["Refund failed **card declined**", "Refund failed **already refunded**"],
      ["Refund failed: pk-card-declined-by-bank", "Refund failed: pk-refund-already-sent"], ["Refund declined_a1b2c3", "Refund expired_d4e5f6"], ["Ledger write stopped: refund_declined2", "Ledger write stopped: refund_expired3"], ["Refund failed: declined@bank1", "Refund failed: expired@bank1"], ["Refund failed: /declined", "Refund failed: /expired"], ["Refund failed - /declined", "Refund failed - /expired"],
      ["Refund failed #https://x.example.com/errors/declined", "Refund failed #https://x.example.com/errors/expired"], ["Refund failed: https://x.example.com/card-declined", "Refund failed: https://x.example.com/already-refunded"],
      ["Refund failed. See https://docs.example.com/card-declined", "Refund failed. See https://docs.example.com/already-refunded"], ["Refund failed, details: https://pay.example.com/docs/error-codes/card-declined", "Refund failed, details: https://pay.example.com/docs/error-codes/expired-card"],
    ]],
    ["dropped line", [
      ["Traceback (most recent call last):\n  File \"/srv/a.py\", line 3, in run\n    Refund(**data)\nValidationError: 1 validation error for Refund\namount\n  Field required [type=missing]", "Traceback (most recent call last):\n  File \"/srv/a.py\", line 3, in run\n    Refund(**data)\nValidationError: 1 validation error for Refund\namount\n  Input should be less than or equal to 500 [type=less_than_equal]"],
      ["Traceback (most recent call last):\n  File \"/srv/a.py\", line 3, in run\n    go()\nLedgerError: rejected\n\n  Card declined", "Traceback (most recent call last):\n  File \"/srv/a.py\", line 3, in run\n    go()\nLedgerError: rejected\n\n  Already refunded"],
      ["Refund is not valid\n  at amount:12", "Refund is not valid\n  at currency:12"], ["Refund is not valid\n  at refund.amount:12:7", "Refund is not valid\n  at refund.currency:12:7"],
    ]],
  ];
  const reviewed: Array<[string, string]> = [
    ["Database ORA-00942 on write", "Database ORA-01017 on write"], ["S3UploadFailedError: ledger export rejected", "S3TransferFailedError: ledger export rejected"], ["Web3ValidationError: refund rejected", "Web3RPCError: refund rejected"], ["Ledger raised OAuth2InvalidGrant", "Ledger raised OAuth2InvalidScope"],
    ["Ledger replied SQL30081N", "Ledger replied SQL30082N"], ["Expected exit code 0, got 137", "Expected exit code 0, got 1"], ["Expected status 200, got 419", "Expected status 200, got 495"], ["Ledger error 1,205 on write", "Ledger error 1,062 on write"], ["Retries returned 502,503", "Retries returned 401,403"],
    ["Vendor 404 blocks refunds", "Vendor 500 blocks refunds"], ["Constraint 23505 violated", "Constraint 23503 violated"], ["Customer card_declined_v2 on refund", "Customer card_expired_v2 on refund"], ["Tool rate_limited_429 while refunding", "Tool unauthorized_401 while refunding"],
  ];
  for (const [what, cases] of [...pairs, ["found by the second review", reviewed] as const]) test(what, () => {
    for (const [left, right] of cases) {
      expect({ left, right, apart: apart(left, right) }).toEqual({ left, right, apart: true });
      // With fields to group on, only a withheld message may share a group, and it must say so and show nothing.
      if (!apart(left, right, FIELDS)) expect(sign(left, FIELDS)).toMatchObject({ messageUse: "withheld", pattern: null });
    }
  });
  test("one changed word in ordinary text is always another group", () => {
    const names = ["declined", "expired", "duplicate", "missing", "locked", "frozen", "closed", "reversed"];
    expect(new Set(names.map(name => keyOf(sign(`Refund ${name} by the bank`, FIELDS)))).size).toBe(names.length);
  });
});

describe("a message that may hold a credential is never shown", () => {
  /** Tried without fields and with them, since fields decide whether a hidden message can group. The key is a hash, so "123" can occur in it by chance. */
  const hidden = (message: string, secret: string) => {
    for (const changes of [{}, FIELDS]) expect({ message, leaked: JSON.stringify({ ...sign(message, changes), key: "" }).includes(secret) }).toEqual({ message, leaked: false });
  };
  const secrets = ["sk-" + "proj-Ab12Cd34Ef56Gh78Ij90Kl", "sk-live-abcdefghijklmnop", "ghp" + "_AbCdEfGhIjKlMnOpQrStUvWxYz012345", "AKIA" + "IOSFODNNEXAMPLE", "xoxb" + "-1234567890-abcdefghij",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", "aGVsbG8gd29ybGQgc2VjcmV0", "Zm9vYmFy+QmF6/cXV4Cg==", "deadbeefcafebabe", "qWeRtYuIoPaSdFgH", "hunter2", "Tr0ub4dor&3", "correct-horse-battery-staple", "hunter"];
  const frames = [
    "Invalid password SECRET", "password: SECRET", "password=SECRET", "Ledger refused sk-ab...SECRET", "password is SECRET", "db_password=SECRET and more", "Login failed (password SECRET)", "Wrong password -> SECRET",
    "Authorization: Bearer SECRET", "Bearer SECRET was rejected", "apiKey=SECRET is not active", "API key SECRET belongs to another project", "Incorrect API key provided: SECRET", "OPENAI_API_KEY=SECRET",
    "accessToken: SECRET expired", "token SECRET SECRET", "The password provided was SECRET", "Password for sam is SECRET", "Expected a token but got SECRET", "Password for sam, SECRET, is wrong", "secret:\nSECRET", 'password "SECRET" rejected', "{\"password\":\"SECRET\"}", "Invalid credentials: sam / SECRET",
    "Cannot open https://sam:SECRET@ledger.example.com/x", "postgres:/" + "/sam:SECRET@db:5432/x refused the login", "Cannot open https://x.example.com/?key=SECRET now",
  ];
  test("groups on the fields alone, and says so", () => {
    const [expired, revoked] = ["Token expired", "Token revoked: hunter"].map(message => sign(message, FIELDS));
    expect(expired).toMatchObject({ grouped: true, messageUse: "withheld", pattern: null, ...FIELDS });
    expect(keyOf(expired)).toBe(keyOf(revoked));
    expect(keyOf(expired)).not.toBe(keyOf(sign(null, FIELDS)));
    expect(sign("Token expired", { errorCode: "invalid_api_key" }).grouped).toBe(true);
    for (const changes of [{}, { errorClass: "TypeError" }, { httpStatus: 401 }]) expect(sign("Token expired", changes)).toEqual({ grouped: false, reason: "tooFewFields" });
  });
  test("a secret in any usual place", () => {
    for (const secret of secrets) for (const frame of frames) hidden(frame.replaceAll("SECRET", () => secret), secret);
  });
  test("cases found by both reviews", () => {
    for (const [message, secret] of [
      ["Password k9!swordfish was rejected", "swordfish"], ["Password !hunter was rejected", "hunter"], ["Bearer k9!swordfish was rejected", "swordfish"], ["Incorrect API key provided: k9!swordfish.", "swordfish"],
      ["The password does not match hunter", "hunter"], ["Password cannot be hunter", "hunter"], ["Password must not be correct-horse-battery-staple", "horse"], ["The password could not be set to hunter", "hunter"],
      ["Password reset to hunter failed", "hunter"], ["The token does not match abcdefghijkl", "abcdefghijkl"], ["Wrong password.\nProvided: hunter", "hunter"], ["Login failed: user=sam pass=hunter", "hunter"],
      ["Ledger write failed (session_id:Paris)", "Paris"], ["Ledger write failed (x-amz-signature: hunter)", "hunter"], ["otp=hunter wrong", "hunter"], ["Invalid mnemonic: witch collapse practice feed shame open despair creek road again ice least", "witch"],
      ["Invalid field 'password': hunter", "hunter"], ['Invalid header "x-api-key", got hunter', "hunter"], ["Could not use /run/secrets/db_password: hunter", "hunter"], ["Invalid password: mypassword", "mypassword"], ["Password summersecret was rejected", "summersecret"],
      ["Password secret was rejected", "Password secret"], ["Password login was rejected", "Password login"], ["The password is set to access", "access"], ["Login failed for sam:hunter", "hunter"], ["Wrong key, got hunter", "hunter"], ["Password 9x!the was rejected", "!the"],
      ["Invalid PAT: hunter", "hunter"], ["csrf=hunter is stale", "hunter"], ["Invalid passkey hunter", "hunter"], ["DBPASS=hunter", "hunter"], ["pswd=hunter", "hunter"], ["Invalid license: hunter", "hunter"], ["Invalid seed: witch collapse", "witch"], ["The nonce hunter was used", "hunter"], ["Session hunter expired", "hunter"],
      ["Cannot open database db2_password=hunter", "hunter"], ["x2-api-key-9: hunter", "hunter"], ["Cannot open https://x.example.com/?password= hunter", "hunter"], ["Unknown field 'key': hunter", "hunter"], ["ＰＡＳＳＷＯＲＤ：hunter", "hunter"], ["hunter/password was rejected", "hunter"], ["password.hunter was rejected", "hunter"],
      ["The passwords are hunter and swordfish", "swordfish"], ["The security answer hunter is wrong", "hunter"], ["Password HUNTER_SECRET was rejected", "HUNTER"], ["PASSWORD_HUNTER is wrong", "HUNTER"], ["Set-Cookie: theme=hunter", "hunter"], ["Unexpected token hunter in JSON", "hunter"],
      ["The value of token hunter is wrong", "hunter"], ["Used token hunter twice", "hunter"], ["Wallet import failed: witch collapse practice feed with open despair creek road again ice least", "witch"], ["Witch Collapse Practice Feed Shame Open Despair Creek Road Again Ice Least", "Witch"],
      ["Got access as the password", "access"], ["Tried account, wrong password", "account"], ["The password for this account, access, is wrong", "access,"],
      ["Contraseña incorrecta: hunter", "hunter"], ["Passwort hunter ist falsch", "hunter"], ["Invalid code: WXAYBE", "WXAYBE"], ["Wallet import failed: witch collapse practice feed shame open despair creek road again ice least", "witch"],
      ["Command failed: sshpass -p swordfish ssh deploy", "swordfish"], ["Unlock code: swordfish", "swordfish"], ["Access code: swordfish", "swordfish"], ["Ledger refused p/w: swordfish", "swordfish"], ["ledgerpass: swordfish", "swordfish"], ["PSK swordfish rejected", "swordfish"], ["Clave incorrecta: swordfish", "swordfish"],
      ["Command failed: mysql -u root -pswordfish refunds", "swordfish"], ["mysql -pswordfish refunds", "swordfish"], ["Command failed: curl -u sam:swordfish --fail", "swordfish"], ["Command failed: ledgerctl swordfish", "swordfish"], ["userPin swordfish", "swordfish"], ["dbPw swordfish", "swordfish"], ["Refused u=sam p=swordfish", "swordfish"],
      ["Card 4242 4242 4242 4242 declined", "4242"], ["Customer 123-45-6789 rejected", "6789"], ["Cannot open https://x.example.com/?a=swordfish", "swordfish"], ["Refused sam:12345 today", "12345"],
    ] as const) hidden(message, secret);
  });
  test("every label, link and place", () => {
    const labels = ["password", "Password", "passwd", "passcode", "passphrase", "pass", "pwd", "db_password", "secret", "client secret", "token", "access token", "accessToken", "API key", "api_key", "apiKey", "private key", "license key", "cookie", "session_id", "sessionId", "jwt", "bearer", "authorization",
      "credential", "credentials", "x-amz-signature", "sig", "otp", "PIN", "cvv", "cvc", "ssn", "mnemonic", "seed phrase", "recovery code", "verification code", "one-time code", "login code", "access code", "card number", "account number"];
    const frames = ["Invalid LABEL SECRET", "Invalid LABEL: SECRET", "Login failed (LABEL=SECRET)", "The LABEL is SECRET", "The LABEL was SECRET", "The LABEL does not match SECRET", "The LABEL cannot be SECRET", "The LABEL must not be SECRET", "The LABEL could not be set to SECRET", "LABEL reset to SECRET failed", "Wrong LABEL.\nProvided: SECRET", "Wrong LABEL! Got SECRET",
      "Wrong LABEL; used SECRET", "Wrong LABEL, got SECRET", "Wrong LABEL -> SECRET", "SECRET is not the right LABEL", "Got SECRET as the LABEL", "The LABEL for this account changed from SECRET", "{LABEL: SECRET}", "[LABEL] SECRET", "LABEL k9!SECRET was rejected", "LABEL SECRET!k9 was rejected", "LABEL k9 SECRET was rejected", "LABEL=\nSECRET"];
    for (const label of labels) for (const frame of frames) for (const secret of ["hunter", "Swordfish", "correct-horse-battery"]) hidden(frame.replace("LABEL", () => label).replace("SECRET", () => secret), secret);
  });
  test("a key with no label, whatever the alphabet", () => {
    let seed = 11; const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (const secret of ["AKIA" + "IOSFODNNEXAMPLE", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", "sk-ab...swordfish", "qWeRtYuIoPaSdFgH", "deadbeefcafe1234", "Tr0ub4dor&3"]) hidden(`Ledger refused ${secret} during the write`, secret);
    for (const alphabet of ["abcdef0123456789", "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"]) for (let round = 0; round < 500; round++) {
      const secret = Array.from({ length: 24 + next(24) }, () => alphabet[next(alphabet.length)]).join("");
      hidden(`Ledger refused ${secret} during the write`, secret);
    }
  });
  test("text the given redaction would change, or already changed, is withheld", () => {
    const redact = (text: string) => text.replace("plainword", "[REDACTED]");
    expect(failureSignature(failure("Ledger refused plainword on write", FIELDS), redact)).toMatchObject({ messageUse: "withheld", pattern: null });
    expect(sign("Ledger refused [REDACTED] on write", FIELDS)).toMatchObject({ messageUse: "withheld", pattern: null });
  });
  test("cases found by the third review", () => {
    const words = "witch, collapse, practice, feed, shame, open, despair, creek, road, again, ice, least";
    for (const message of ["Invalid PHPSESSID=swordfish", "sessid=swordfish", "ldap bind failed: bindpw swordfish", "rootpw swordfish rejected", "dbpw=swordfish is wrong", "userpw: swordfish", "Codeword: swordfish", "PATs swordfish",
      "Invalid pincode: 4821", "Invalid PINCode 4821", "Invalid MPIN 4821", "PINNumber 4821 rejected", "Invalid otpcode: 482913", "Invalid OTPCode 482913", "OTPs 482913 and 111222", "OTPValue 482913", "MFACode 482913", "CVVCode 123", "SSNValue 1234", "Two-factor 482913 was rejected", "Invalid multi-factor value: 482913"]) {
      expect({ message, result: sign(message, FIELDS) }).toMatchObject({ message, result: { messageUse: "withheld", pattern: null } });
    }
    for (const separator of [".", "/", "_", ", ", "-", " ", ""]) hidden(`Card ${Array(4).fill("4242").join(separator)} declined`, "4242");
    for (const [message, secret] of [["Social 123.45.6789 rejected", "6789"], [`Import failed: ${words}`, "witch"], [`Import failed: ${words}`, "open"], [`Import failed: ${words.split(", ").map((word, index) => `${index + 1}. ${word}`).join(" ")}`, "witch"],
      ["Cannot open https://x.example.com/?a='swordfish'", "swordfish"], ['Cannot open https://x.example.com/?p="swordfish"', "swordfish"]] as const) hidden(message, secret);
  });
  test("a secret is hidden with a label nobody listed, or none, and is still compared", () => {
    for (const label of ["Zugangswort", "magic word", "vault combo", "motdepasse", "q", "合言葉", "", "Ledger", "the"]) for (const join of [" ", ": ", "=", " is ", " -> ", "\n", "='", ' "', "/", ", "]) for (const secret of ["swordfish", "Swordfish", "SWORDFISH", "4821", "123", "s3sam3", "rEfUnD", "correct-horse", "!!hunter!!"]) {
      const message = `Import failed ${label}${join}${secret} was rejected`;
      hidden(message, secret);
      expect(apart(message, message.replace(secret, "other"))).toBe(true);
    }
    // Even a listed word stays hidden once something unknown came before it.
    hidden("Zugangswort: timeout", "timeout");
  });
  test("text only shaped like a secret is compared and hidden", () => {
    for (const [message, shown] of [["Ledger failed: -2147024891", "Ledger failed: {number}"], ["S3UploadFailedError: export rejected", HIDDEN], ["Refused sam:swordfish today", `Refused ${HIDDEN}`], ["Command failed: ledgerctl swordfish", `Command failed: ${HIDDEN}`]]) expect(sign(message, FIELDS)).toMatchObject({ messageUse: "compared", pattern: shown });
  });
  test("ordinary failures can still be read", () => {
    for (const [message, shown] of [["Request failed with status code 404", "Request failed with status code {number}"], ["Process exited with exit code 137", "Process exited with exit code {number}"], ["connect ECONNREFUSED 127.0.0.1:5432", `connect ECONNREFUSED ${HIDDEN}`], ["getaddrinfo ENOTFOUND api.example.com", `getaddrinfo ENOTFOUND ${HIDDEN}`], ["Account not found", "Account not found"], ["Refund failed: card declined", "Refund failed: card declined"],
      ["MCP error -32000: Connection closed", "MCP error {number}: Connection closed"], ["getUserById is not a function", `${HIDDEN}`], ["Validation failed:\n- amount too large", "Validation failed: - amount too large"], ["Timed out after 30000ms waiting for the ledger", "Timed out after 30000ms waiting for the ledger"], [`Order '${ID[0]}' not found.`, "Order '{uuid}' not found."], [`Order ${ID[0]} not found.`, "Order {uuid} not found."], ["Request timed out.", "Request timed out."]]) expect({ message, pattern: pattern(message) }).toEqual({ message, pattern: shown });
  });
});

describe("how long something took does not make another failure", () => {
  const key = (message: string) => keyOf(sign(message));
  test.each([
    ["timed out after 31 s", "timed out after 32 s"], ["timed out after 900 ms", "timed out after 1.2 seconds"], ["Timeout of 30000ms exceeded", "Timeout of 5000ms exceeded"], ["Request timed out (31 s).", "Request timed out (45.25 s)."],
    ["Please try again in 6.2s.", "Please try again in 850ms."], ["Deadline exceeded after 1m31.5s", "Deadline exceeded after 59s"], ["Gave up after 1 min 5 s", "Gave up after 48 s"], ["Tool took 31,5 s, over the 30 s limit", "Tool took 40 s, over the 30 s limit"],
    ["No answer within 2 hours", "No answer within 45 minutes"], ["Aborted: 5000 ms timeout exceeded", "Aborted: 8000 ms timeout exceeded"], ["Timed out after 503s", "Timed out after 120s"], ["Cannot connect: timed out in 31 s", "Cannot connect: timed out in 32 s"], ["Connection failed after 3 s", "Connection failed after 4 s"],
  ])("%s | %s", (one, other) => expect(key(one)).toBe(key(other)));
  test.each([
    ["Request failed after status 503", "Request failed after status 504"], ["No handler for 503s", "No handler for 429s"], ["Gave up after 3 attempts", "Gave up after 5 attempts"], ["Gave up after 3 attempts in 31 s", "Gave up after 5 attempts in 31 s"],
    ["Refund of 31 USD failed after 2 s", "Refund of 32 USD failed after 2 s"], ["Order 31 timed out after 9 s", "Order 32 timed out after 9 s"], ["lookup_a timed out after 9 s", "lookup_b timed out after 9 s"], ["Clip 30 s was rejected", "Clip 45 s was rejected"],
    ['Invalid value "30s"', 'Invalid value "31s"'], ["Timeout of 0 ms exceeded", "Timeout of 30000 ms exceeded"], ["Returned after 30 days", "Returned after 14 days"],
    ["Cannot charge for 3 hours", "Cannot charge for 30 hours"], ["Booking of 2 hours was rejected", "Booking of 3 hours was rejected"], ["Refund only within 24 hours of order", "Refund only within 48 hours of order"], ["No refund after 24 hours", "No refund after 48 hours"],
    ["Invalid duration: 30 minutes", "Invalid duration: 90 minutes"], ["Invalid timeout: 30 minutes", "Invalid timeout: 90 minutes"], ["Timeout of 5 min is not allowed", "Timeout of 6 min is not allowed"], ["Timezone offset of 5h30m not supported", "Timezone offset of 2h0m not supported"],
    ["Value must be over 5 min", "Value must be over 6 min"], ["Order quantity of 5 min required", "Order quantity of 9 min required"], ["Quota for 500 us customers reached", "Quota for 900 us customers reached"], ["Speed limit 50 h", "Speed limit 60 h"],
    ["waited for 503s", "waited for 429s"], ["timed out after 503s and 429s", "timed out after 504s and 429s"],
    ["timed out after 503s, 429s", "timed out after 504s, 429s"], ["timed out after 5 s, 503s", "timed out after 5 s, 429s"], ["timed out after 503s from gateway", "timed out after 429s from gateway"],
    ["Timeout of 30 s is too long", "Timeout of 90 s is too long"], ["Timeout of 30 s exceeds the maximum", "Timeout of 90 s exceeds the maximum"], ["Cannot set timeout of 30 s", "Cannot set timeout of 90 s"], ["Do not retry after 24 hours", "Do not retry after 48 hours"],
    [`Invalid order ${ID[0]}: timeout 30 min`, `Invalid order ${ID[0]}: timeout 60 min`], ["Stopped after 5 m", "Stopped after 6 m"], ["Failed after 5 s.mp4", "Failed after 6 s.mp4"],
    ["Timed out after 31 s", "Timed out after 31"], ["Timed out after 31 s", "Timed out"], ["Timed out after {duration}", "Timed out after 31 s"],
  ])("but %s | %s", (one, other) => expect(key(one)).not.toBe(key(other)));
  test("the shown text is what a run said, and only the time itself is let through", () => {
    expect(pattern("Request timed out after 31 s")).toBe("Request timed out after 31 s");
    expect(pattern("Request timed out after 1 min 5 s for order 4471")).toBe("Request timed out after 1 min 5 s for order {number}");
    expect(pattern("swordfish timed out after 31 s")).toBe(HIDDEN);
    expect(sign("PIN 4471 expired after 31 s", FIELDS)).toMatchObject({ messageUse: "withheld", pattern: null });
  });
});

test("hostile text finishes quickly", () => {
  const started = performance.now();
  for (const piece of ["a", "5 s ", "after 5 s, ", "1h2m3s", "1m", "1.", "after (", "5 s and ", "1", "A", "/", "a.", ":", "a:", "1:", "@", "a@", "a@b.", "-", " -", "{", "[more ", "(", "<cut", "507f1f77bcf86cd799439011 ", "2026-12-22T10:00:00Z ", "http://a/", "http://", "a://", "2026-12-22T", "abc ", "aB", "aaaB", "1 ", "1a", "*", "é", "\u0301", "\ufdfa", " ", "code", "%", "f", "0a", "PASSw", "_", "a_", "...", "\n"]) for (const end of ["", "!"]) {
    const result = sign((piece.repeat(SIGNATURE_LIMITS.MAX_MESSAGE)).slice(0, SIGNATURE_LIMITS.MAX_MESSAGE - end.length) + end, FIELDS);
    if (result.grouped) expect((result.pattern ?? "").length).toBeLessThanOrEqual(SIGNATURE_LIMITS.MAX_PATTERN);
  }
  expect(performance.now() - started).toBeLessThan(2000);
});

describe("which step failed", () => {
  const step = (id: string, parentId: string | null, startedAt: number | null, changes: Partial<TraceStep> = {}): TraceStep =>
    ({ id, parentId, name: `step ${id}`, startedAt, failed: true, errorClass: null, errorCode: null, httpStatus: null, message: `Ledger ${id} rejected`, ...changes });
  const run = (steps: TraceStep[]) => runFailureSignature("support-agent", steps, same);
  test("uses the first failing step that has no failing child", () => {
    const steps = [step("root", null, 1), step("early", "root", 5), step("late", "root", 9), step("fine", "root", 2, { failed: false })];
    for (const order of [steps, [...steps].reverse()]) expect(run(order)).toMatchObject({ step: "step early", pattern: `Ledger ${HIDDEN}` });
    expect(run([step("root", null, 1), step("child", "root", 5), step("leaf", "child", 6), step("late", "root", 9)])).toMatchObject({ step: "step leaf" });
  });
  test("a failure below a step that was not marked failed is still used", () => {
    const [declined, offline] = ["Card declined", "Ledger offline"].map(message => run([step("root", null, 1, { message: "Agent run failed" }), step("mid", "root", 2, { failed: false }), step("deep", "mid", 3, { message })]));
    expect(declined).toMatchObject({ step: "step deep", pattern: "Card declined" });
    expect(keyOf(declined)).not.toBe(keyOf(offline));
  });
  test("a deep trace finishes quickly", () => {
    const started = performance.now();
    const chain = Array.from({ length: SIGNATURE_LIMITS.MAX_STEPS }, (_, index) => step(`s${index}`, index ? `s${index - 1}` : null, index, { name: "last", message: "Ledger rejected" }));
    for (const order of [chain, [...chain].reverse()]) expect(run(order)).toMatchObject({ step: "last" });
    expect(performance.now() - started).toBeLessThan(1000);
  });
  test("two steps that could both be first are left ungrouped unless they agree", () => {
    expect(run([step("a", null, 5), step("b", null, 5)])).toEqual({ grouped: false, reason: "unclearStep" });
    expect(run([step("a", null, 5), step("b", null, null)])).toEqual({ grouped: false, reason: "unclearStep" });
    const twin = { name: "write", message: "Ledger rejected" };
    expect(run([step("a", null, 5, twin), step("b", null, 5, twin)])).toMatchObject({ grouped: true, step: "write" });
    expect(run([step("a", null, 5), step("b", null, 5, { message: null })]).grouped).toBe(false);
    expect(run([step("a", null, null)])).toMatchObject({ step: "step a" });
  });
  test("structured fields of the step are used", () => {
    expect(run([step("a", null, 1, { ...FIELDS, message: null })])).toMatchObject({ step: "step a", ...FIELDS, messageUse: "absent" });
    expect(run([step("a", null, 1, { name: "write", message: "Ledger rejected", errorCode: "E1" }), step("b", null, 1, { name: "write", message: "Ledger rejected", errorCode: "E2" })])).toEqual({ grouped: false, reason: "unclearStep" });
  });
  test("a trace that cannot be read is left ungrouped", () => {
    expect(run([])).toEqual({ grouped: false, reason: "unclearStep" });
    expect(run([step("a", null, 1, { failed: false })])).toEqual({ grouped: false, reason: "unclearStep" });
    expect(run([step("a", null, 1), step("a", null, 2)])).toEqual({ grouped: false, reason: "unclearStep" });
    expect(run([step("a", "b", 1), step("b", "a", 2)])).toEqual({ grouped: false, reason: "unclearStep" });
    expect(run([step("a", "a", 1)])).toEqual({ grouped: false, reason: "unclearStep" });
    expect(run([step("a", "b", 1, { failed: false }), step("b", "a", 2, { failed: false }), step("c", null, 3)])).toEqual({ grouped: false, reason: "unclearStep" });
    expect(run([step("root", null, 1), step("leaf", "gone", 5)])).toEqual({ grouped: false, reason: "unclearStep" });
    expect(run([step("a", "gone", 1), step("b", "gone", 2)])).toMatchObject({ step: "step a" });
    expect(run([step("a", null, 1, { message: null })])).toEqual({ grouped: false, reason: "tooFewFields" });
  });
  test("step counts at, below and above", () => {
    const steps = (count: number) => Array.from({ length: count }, (_, index) => step(`s${index}`, null, index, { failed: index === count - 1, name: "last", message: "Ledger rejected" }));
    for (const count of [SIGNATURE_LIMITS.MAX_STEPS - 1, SIGNATURE_LIMITS.MAX_STEPS]) expect(run(steps(count))).toMatchObject({ step: "last" });
    expect(run(steps(SIGNATURE_LIMITS.MAX_STEPS + 1))).toEqual({ grouped: false, reason: "unclearStep" });
    const tied = (count: number) => Array.from({ length: count }, (_, index) => step(`s${index}`, null, 1, { name: "write", message: "Ledger rejected" }));
    for (const count of [SIGNATURE_LIMITS.MAX_FIRST_STEPS - 1, SIGNATURE_LIMITS.MAX_FIRST_STEPS]) expect(run(tied(count)).grouped).toBe(true);
    expect(run(tied(SIGNATURE_LIMITS.MAX_FIRST_STEPS + 1))).toEqual({ grouped: false, reason: "unclearStep" });
  });
});
