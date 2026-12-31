import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import type { Server } from "node:http";
import type { SavedEvent } from "../app/src/api/saved-runs";
import { localRunSummary } from "../app/src/utils/run-summary";
import { evaluateRubric } from "../src/evaluations/judge";
import { NOT_SENT } from "../src/evaluations/judge-request";
import { loadSnapshot } from "../src/evaluations/loader";
import type { RubricRule } from "../src/evaluations/protocol";
import { mask, WITHHELD } from "../src/evaluations/run-review/private";
import { createServer } from "../src/server";
import { PROVIDER_SUMMARY, summaryContent } from "../src/summary-protocol";
import { answers, openai, provider } from "./helpers/evaluation-w3-b";
import { captureScene, temporaryWorkspace } from "./helpers/run-review";

/** Invented, and an address is joined here so that no scanner takes this file for a leak. The digits stand for a password that is a number. */
const SECRET = "Zq7plainvalue", DIGITS = 98765432, json = JSON.stringify;
const holdsSecret = (text: string) => text.includes(SECRET) || text.includes(String(DIGITS));

const secrets: Array<[string, string]> = [
  ["in a list", json({ token: [SECRET] })], ["in an object", json({ password: { value: SECRET } })], ["as a number", json({ password: DIGITS })], ["below a name with a space", json({ "client secret": SECRET })],
  ["in JSON inside JSON", json({ r: json({ token: [SECRET] }) })], ["behind a bracket in a text", json({ token: [`a]${SECRET}`] })], ["in JSON that was cut", `{"token":["${SECRET}`], ["below its name in a list of fields", json([{ name: "API_TOKEN", value: SECRET }])],
  ["in a YAML block", `token: |\n  ${SECRET}\n  ${SECRET}\nregion: eu`], ["in a folded YAML block after a blank line", `db:\n  password: >-\n\n    ${SECRET}\n  region: eu`], ["in a YAML block of a list item", `- api_key: |\n    ${SECRET}\n  region: eu`],
  ["in a YAML block inside JSON", json({ file: `token: |\n  ${SECRET}\nregion: eu` })], ["in a YAML list", `tokens:\n  - ${SECRET}\n  - ${SECRET}\nregion: eu`], ["in a YAML list on the same level", `tokens:\n- ${SECRET}\nregion: eu`], ["below a YAML name", `password:\n  value: ${SECRET}\nregion: eu`],
  ["in a short list without quotes", `tokens: [${SECRET}, ${SECRET}]`], ["in quotes with a space", `password: "correct ${SECRET} x"`], ["in several words", `password: correct horse ${SECRET}`], ["in a .env file", `SMTP_PASS=${SECRET}`], ["in Ruby", `:password => "${SECRET}"`],
  ["in a sentence", `My API key: ${SECRET} please`], ["in a cookie", `Cookie: theme=dark; connect.sid=${SECRET}`], ["in the address of a database", ["postgres:", `//bob:${SECRET}@db/app`].join("")], ["in a header", `Authorization: Bearer ${SECRET}`], ["as an amount that is none", json({ access_tokens: [DIGITS] })],
  ["in bold Markdown", `- **Password:** ${SECRET}`], ["in HTML", `<b>API key:</b> ${SECRET}`], ["in Markdown code", `\`token\`: \`${SECRET}\``], ["in a long list without quotes around its name", `token = ["${"a".repeat(5_000)}", "${SECRET}"]`],
];
const harmless = [
  "prompt_tokens: 12", json({ total_tokens: 1200 }), "max_tokens=4096, total_tokens: 1200", "token count: 1200", "We used a lot (tokens: 350).", "x-ratelimit-remaining-tokens: 149000", json({ usage: { prompt_tokens: 12, prompt_tokens_details: { cached_tokens: 0 }, output_token_details: { reasoning_tokens: 0 } } }),
  "password reset e-mail was sent", "Never ask for the password; send the link.", "token: expired", json({ password_reset_sent: true, password_changed_at: "2026-12-01T10:00:00Z", failed_password_attempts: 3 }), json({ password: null, token: "" }),
  json({ token_type: "bearer", expires_in: 3600 }), "Your Basic subscription includes authentication.", json({ businessName: "Acme GmbH" }), "To rotate the API key: open Settings.", "To change your password:\n- Settings\n- Reset", json({ parameters: { properties: { password: { type: "string", description: "The new one" } } } }),
  'headers = {"Authorization": f"Bearer {token}", "x-api-key": settings.key}', 'const usage = { "output_tokens": usage.outputTokens };', 'word = count === 1 ? "token" : "tokens"', "async function login(user: string, password: string) {}", "Set password: <password>",
];
const LEADS = ["", "Here it is: "];

describe("one masking for everything that is sent to a model", () => {
  test.each(secrets)("a secret %s is hidden", (_name, text) => {
    for (const lead of LEADS) {
      const reviewed = mask(lead + text), summarized = summaryContent(lead + text);
      expect(holdsSecret(reviewed)).toBe(false); expect(reviewed).toContain(WITHHELD);
      expect(holdsSecret(summarized)).toBe(false); expect(summarized).toContain("[REDACTED]"); expect(summarized).not.toContain("review");
      if (!lead && text.includes("region: eu")) expect(summarized).toContain("region: eu");
    }
  });
  test.each(harmless)("%s stays as it is", text => { for (const lead of LEADS) { expect(mask(lead + text)).toBe(lead + text); expect(summaryContent(lead + text)).toBe(lead + text); } });
  test("a value in an object is judged by its name as well", () => {
    expect(mask({ token: [SECRET], usage: { total_tokens: 1200 }, headers: [{ name: "x-api-key", value: SECRET }], password: null })).toEqual({ token: WITHHELD, usage: { total_tokens: 1200 }, headers: [{ name: "x-api-key", value: WITHHELD }], password: null } as never);
  });
  test("a second pass changes nothing, wherever the text was cut", () => {
    for (const [, text] of secrets) for (let cut = 1; cut <= text.length; cut++) { const once = summaryContent(`User: ${text.slice(0, cut)}\n\nAssistant: ${text}`); expect(summaryContent(once)).toBe(once); }
  });
  test("time grows in step with the length of the text", () => {
    for (const text of ['"token":["a'.repeat(20_000), "token: [".repeat(25_000), "token: '".repeat(25_000), "token: |\n".repeat(20_000), `token:\n${"  - a\n".repeat(37_000)}`, "password: a ".repeat(20_000), `password: ${"a. ".repeat(75_000)}`, '\\"a\\":\\"'.repeat(30_000), "token\\n".repeat(37_000), "Basic ".repeat(37_000), `{"tokens":${"[".repeat(125_000)}`]) {
      const startedAt = performance.now(); mask(text);
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    }
  });
});

describe("what leaves this machine", () => {
  const saved = { fetch: globalThis.fetch, keys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"].map(name => [name, process.env[name]] as const) };
  let close: () => void, server: Server, sent: string[], app: typeof import("../app/src/api/saved-runs");
  beforeAll(async () => {
    close = temporaryWorkspace(); for (const [name] of saved.keys) process.env[name] = "synthetic-key";
    ({ server } = await createServer(0)); server.listen(0, "127.0.0.1"); await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://")) return saved.fetch(new URL(url, origin), init);
      sent.push(JSON.parse(String(init?.body)).messages[0].content);
      // Without a summary, nothing is stored on the saved run.
      return Response.json({ content: [{ type: "text", text: "" }] });
    }) as typeof fetch;
    // The module loads the saved runs at once and tells the window.
    Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
    app = await import("../app/src/api/saved-runs"); await app.retrySavedRunsLoad();
  });
  afterAll(async () => {
    Reflect.deleteProperty(globalThis, "window"); globalThis.fetch = saved.fetch; for (const [name, value] of saved.keys) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await new Promise<void>(resolve => server.close(() => resolve())); close();
  });
  const event = (user_input: string, assistant_output: string): SavedEvent => {
    const summary = localRunSummary({ name: "Support agent", userInput: user_input, spans: [] });
    return { id: "run", event_name: "Support agent", user_input, assistant_output, summary, properties: { summary_source: "local", local_summary: summary } } as unknown as SavedEvent;
  };
  async function send(run: SavedEvent) {
    sent = []; const shown = app.providerSummaryContent(run); await app.requestProviderSummary(run);
    expect(sent).toEqual([shown]);
    return shown;
  }
  test("the dialog shows the text that the provider receives", async () => {
    for (const [, text] of secrets) expect(holdsSecret(await send(event(text, `Here it is: ${text}`)))).toBe(false);
    for (const text of harmless) expect(await send(event("Hello", text))).toContain(`Assistant: ${text}`);
    await send(event("🙂".repeat(3_000), `${"line \n\n\t".repeat(2_000)}token: |\n  ${SECRET}`));
  });
  test("a key does not escape because the text is cut in the middle of it", async () => {
    const keys = [`sk-proj-${"A1b2C3d4".repeat(6)}`, `eyJhbGciOiJIUzI1NiJ9.${"eyJzdWIiOiIx".repeat(4)}.c2lnbmF0dXJl`, `{"password":"${"Zq7 ".repeat(20)}"}`];
    for (const key of keys) for (const room of [4, 12, 30]) for (const limit of [90, PROVIDER_SUMMARY.maxFieldChars]) {
      const text = `${"x".repeat(limit - room - 1)} ${key}`, shown = await send(event(text, text));
      for (const part of ["A1b2", "hbGci", "Zq7"]) expect(shown).not.toContain(part);
    }
  });

  const rule: RubricRule = { kind: "rubric", provider: "openai", model: "gpt-6-luna", rubric: "Is it right?", threshold: 1, evidence: { toolPath: true, toolResults: true }, requirements: [{ id: "right", text: "Is it right?" }] };
  const score: RubricRule = { kind: "rubric", provider: "openai", model: "gpt-4.1-mini", rubric: "Is it right?", threshold: .5 };
  let runs = 0;
  async function judge(place: "request" | "reply" | "result", text: string, check: RubricRule) {
    const id = `judged-${runs++}`, spare = temporaryWorkspace();
    try {
      captureScene({ id, system: "Be brief.", user: place === "request" ? text : "Renew L1", steps: [{ tool: "lookup", args: { loan: "L1" }, result: place === "result" ? text : { ok: true } }], reply: place === "reply" ? text : "It is renewed." });
      const run = loadSnapshot(id), { sent: bodies, fetch } = provider(() => openai(answers("yes")));
      const { reason } = await evaluateRubric(check, run, run.input, { fetch });
      return { bodies: bodies.map(({ raw }) => raw), reason };
    } finally { spare(); }
  }
  test("a judge is asked nothing about a run with a secret", async () => {
    for (const [name, text] of secrets) for (const place of ["request", "reply", "result"] as const) for (const check of [rule, score]) {
      const { bodies, reason } = await judge(place, `Here it is: ${text}`, check);
      expect({ name, place, leaked: holdsSecret(bodies.join()) }).toEqual({ name, place, leaked: false });
      if (check === rule && !text.includes("postgres:")) expect({ name, place, sent: bodies.length, reason: [NOT_SENT, "The results of lookup were redacted"].includes(reason) || reason.startsWith("Model judge requires complete") }).toEqual({ name, place, sent: 0, reason: true });
    }
  });
  test("a judge reads harmless text in full", async () => {
    for (const text of harmless.slice(0, 8)) for (const place of ["request", "reply", "result"] as const) {
      const { bodies, reason } = await judge(place, text, rule);
      expect({ text, place, sent: bodies.length, reason }).toEqual({ text, place, sent: 1, reason });
      expect(bodies[0]).not.toContain("REDACTED");
    }
  });
});
