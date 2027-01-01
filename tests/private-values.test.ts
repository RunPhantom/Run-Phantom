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
import { isMeasured, scrubSecretText } from "../src/verification/redaction";
import { createServer } from "../src/server";
import { PROVIDER_SUMMARY, summaryContent } from "../src/summary-protocol";
import { answers, openai, provider } from "./helpers/evaluation-w3-b";
import { captureScene, temporaryWorkspace } from "./helpers/run-review";

/** Invented, and an address is joined here so that no scanner takes this file for a leak. The digits stand for a password that is a number. */
const SECRET = "Zq7plainvalue", DIGITS = 98765432, LETTERS = "abcdefghijklmnopqrstu", LIKE_A_NAME = "MySecret42", json = JSON.stringify;
const holdsSecret = (text: string) => text.includes(SECRET) || text.includes(LETTERS) || text.includes(LIKE_A_NAME) || text.includes(String(DIGITS));

const secrets: Array<[string, string]> = [
  ["in a list", json({ token: [SECRET] })], ["in an object", json({ password: { value: SECRET } })], ["as a number", json({ password: DIGITS })], ["below a name with a space", json({ "client secret": SECRET })],
  ["in JSON inside JSON", json({ r: json({ token: [SECRET] }) })], ["behind a bracket in a text", json({ token: [`a]${SECRET}`] })], ["in JSON that was cut", `{"token":["${SECRET}`], ["below its name in a list of fields", json([{ name: "API_TOKEN", value: SECRET }])],
  ["in a YAML block", `token: |\n  ${SECRET}\n  ${SECRET}\nregion: eu`], ["in a folded YAML block after a blank line", `db:\n  password: >-\n\n    ${SECRET}\n  region: eu`], ["in a YAML block of a list item", `- api_key: |\n    ${SECRET}\n  region: eu`],
  ["in a YAML block inside JSON", json({ file: `token: |\n  ${SECRET}\nregion: eu` })], ["in a YAML list", `tokens:\n  - ${SECRET}\n  - ${SECRET}\nregion: eu`], ["in a YAML list on the same level", `tokens:\n- ${SECRET}\nregion: eu`], ["below a YAML name", `password:\n  value: ${SECRET}\nregion: eu`],
  ["in a short list without quotes", `tokens: [${SECRET}, ${SECRET}]`], ["in quotes with a space", `password: "correct ${SECRET} x"`], ["in several words", `password: correct horse ${SECRET}`], ["in a .env file", `SMTP_PASS=${SECRET}`], ["in Ruby", `:password => "${SECRET}"`],
  ["in a sentence", `My API key: ${SECRET} please`], ["in a cookie", `Cookie: theme=dark; connect.sid=${SECRET}`], ["in the address of a database", ["postgres:", `//bob:${SECRET}@db/app`].join("")], ["in a header", `Authorization: Bearer ${SECRET}`], ["as an amount that is none", json({ access_tokens: [DIGITS] })],
  ["in bold Markdown", `- **Password:** ${SECRET}`], ["in HTML", `<b>API key:</b> ${SECRET}`], ["in Markdown code", `\`token\`: \`${SECRET}\``], ["in a long list without quotes around its name", `token = ["${"a".repeat(5_000)}", "${SECRET}"]`],
  ["behind a line break in JSON", json({ content: `DB_HOST=db.internal\nDB_PASSWORD=${SECRET}\nPORT=1` })], ["below a section in JSON", json({ content: `[db]\npassword=${SECRET}` })], ["in a header inside JSON", json({ content: `a: b\nx-api-key: ${SECRET}` })],
  ["behind a tab in JSON", json({ content: `A=1\tGITHUB_TOKEN=${SECRET}` })], ["behind a line break in JSON inside JSON", json({ content: [{ type: "text", text: json({ env: `A=1\nDB_PASSWORD=${SECRET}\nB=2` }) }] })],
  ["on a command line", `run --password=${SECRET}`], ["in .npmrc", `//registry.npmjs.org/:_authToken=${SECRET}`], ["in TypeScript", `const password: string = "${SECRET}"`], ["as a fallback in code", `const key = process.env.API_KEY ?? "${SECRET}"`], ["in a comparison", `if password == "${SECRET}"`],
  ["of small letters only", `Authorization is Bearer ${LETTERS}`], ["in angle brackets", json({ password: `<${SECRET}>` })], ["in curly brackets", json({ password: `{${SECRET}}` })], ["below a name that ends in type", json({ secret_type: SECRET })],
  ["below a name that ends in used", json({ last_password_used: String(DIGITS) })], ["in a list of tokens", json({ tokens: [String(DIGITS)] })], ["below backup tokens", json({ backup_tokens: DIGITS })], ["in the words of a schema", json({ password: { type: "string", title: SECRET } })],
  ["below two names", `password: api_key:\n${SECRET}`], ["behind a value and a name", `api_key: ok token:\n  '${SECRET}'`], ["below a name in quotes and one without", `"password": api_key:\n  ${SECRET}`],
  ["that looks like a name, in Python", `if password == "${LIKE_A_NAME}":`], ["that looks like a name, on a command line", `deploy --password=${LIKE_A_NAME}==`], ["that looks like a name, in Markdown", `**Password:** ${LIKE_A_NAME}:`], ["with the word for a secret in it", `"token": "topsecret${LETTERS}": x`], ["that looks like a name, before a colon", `password: correct ${LIKE_A_NAME}:`],
  ["behind another secret", `"ssn" = null;password = ${SECRET}`],
  ["behind a secret in a line that was cut", `login password: "Zq7pl...\nretry password: "${SECRET}"`], ["behind a cut secret in the same line", `password: "Zq7pl... retry password: "${SECRET}"`], ["two lines below a quote that never closes", `DB_PASSWORD='abc\nDB_HOST=x\nAPI_KEY='${SECRET}'`],
  ["behind an apostrophe", `password: 'til then\nAPI_KEY='${SECRET}'`], ["in a list below a quote that never closes", `DB_PASSWORD='abc\nAPI_KEYS=['${SECRET}']`], ["below a quote that never closes, inside JSON", json({ env: `DB_PASSWORD='abc\nAPI_KEY='${SECRET}'` })],
  ["below a name in quotes, behind a quote that never closes", `password: 'til then\n'api_key': '${SECRET}'`], ["in the next line of a log, behind JSON that was cut", `{"password":"abc\n{"api_key":"${SECRET}"}`], ["behind another secret, in a line in quotes", `"API_KEY: abc DB_PASSWORD="${SECRET}"`], ["behind a name in quotes and an equals sign", `{"token"="cut API_KEY="${SECRET}"`],
  ["in a Windows path behind a scheme", `Bearer password=C:\\x\\${SECRET}`], ["in two lines", `PASSWORD="abc def\n${SECRET} token: x"`],
  ["in the second line of a value that was cut, before a harmless field", `{"password": "first line\n${SECRET}\n{"user": "bob"}`], ["in the second line of a cut value in single quotes", `'backup_secret': 'alpha bravo\n${SECRET} delta\n[log cut]\n{'user': 'bob'}`],
  ["in the second line of a cut value, before another secret", `"client_secret": "first\n${SECRET}\nAPI_KEY="abc"`], ["below an empty first line of a cut value", `{"private_key": "\n${SECRET}\n... output cut\n{"user": "bob"}`],
  ["in a list of several lines before a stray quote", `"tokens": ["a\n${SECRET}"]x": 1`],
  ["behind a scheme and a name", `Call it with Bearer accessToken: ${SECRET}`], ["behind a scheme and a name with a digit", `bearer auth2_token = ${SECRET}`], ["behind a scheme, a name and an equals sign", `Basic clientSecret= ${SECRET}`],
];
const harmless = [
  "prompt_tokens: 12", json({ total_tokens: 1200 }), "max_tokens=4096, total_tokens: 1200", "token count: 1200", "We used a lot (tokens: 350).", "x-ratelimit-remaining-tokens: 149000", json({ usage: { prompt_tokens: 12, prompt_tokens_details: { cached_tokens: 0 }, output_token_details: { reasoning_tokens: 0 } } }),
  "password reset e-mail was sent", "Never ask for the password; send the link.", "token: expired", json({ password_reset_sent: true }), json({ password: null, token: "" }),
  json({ token_type: "bearer", expires_in: 3600 }), "Your Basic subscription includes authentication.", json({ businessName: "Acme GmbH" }), "To rotate the API key: open Settings.", "To change your password:\n- Settings\n- Reset", json({ parameters: { properties: { password: { type: "string" } } } }),
  'headers = {"Authorization": f"Bearer {token}", "x-api-key": settings.key}', 'word = count === 1 ? "token" : "tokens"', "async function login(user: string, password: string) {}", "Set password: <password>",
  "if (password === confirmPassword) return;", "const key = apiKey ?? options.apiKey;", "if (job_token !== token || job.status) return;", "if (token == expectedToken) return;",
];
/** The scrub for shared traces hides a part of these, and a summary hides whatever that scrub does. */
const SCRUBBED = /"token_type"|Your Basic|To change your|"tokens"$|password: string|<password>|password ===/;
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
  /** A harmless word at the end of a text that was cut can be the start of a password. */
  test.each(["changed1", "yes1", "yes", "hunter22", "12345678"])("the password %s is hidden where the text was cut, however deep the JSON is", value => {
    for (const name of ["password", "tokens"]) for (let text = json({ user: "bob", [name]: value }), depth = 1; depth <= 5; text = json({ text }), depth++) {
      const cut = text.slice(0, text.indexOf(value) + value.length);
      for (const lead of LEADS) { expect(mask(lead + cut)).not.toContain(value); expect(mask(lead + cut)).toContain("bob"); expect(summaryContent(lead + cut)).not.toContain(value); }
    }
  });
  test("a password that reads like a name is hidden when nothing follows it", () => {
    for (const text of ['{"password":"big_secret:"}', 'env:\n  "PASSWORD": "big_secret:"\nregion: eu', '{\n  "password": "big_secret:"\n}', '["a", {"password":"big_secret:" }]', '{"password":"big_secret:","x":1}', '{"password":"big_secret:']) expect(mask(text)).not.toContain("big_secret");
  });
  test("an apostrophe in a later line does not close a value that was cut", () => {
    const text = `10:00:00 DEBUG headers: { authorization: 'Bearer hunterm...\n10:00:01 DEBUG body: {"user":"ann","password":"can'tMove55"}`;
    for (const shown of [mask(text), mask(json({ log: text })), mask(json({ log: json({ text }) }))]) expect(shown).not.toMatch(/tMove55|hunterm/);
  });
  test.each(["Abc5'7xyzQ", "kT9!'#pWq4", "tiger'99xyz", "Abc5',7xyzQ", "Abc5' 7xyzQ", "Abc5'}7xyzQ"])("the password %s is hidden behind a quote that never closes", password => {
    const [start, end] = password.split("'");
    for (const between of ["\n10:00:01 DEBUG body: ", " "]) for (const text of [`headers: { authorization: 'Bearer hunterm...${between}{"user":"ann","password":"${password}"}`, `'token': 'hunterm...${between}{"password":"${password}"}`]) {
      for (const shown of [mask(text), mask(json({ log: text })), summaryContent(text)]) { expect(shown).not.toContain(start); expect(shown).not.toContain(end.replace(/^\W+/, "")); }
    }
  });
  test("a connection string behind a name in quotes is hidden past its semicolons", () => {
    const key = `${"Zq7x".repeat(21)}${"=="}`;
    for (const text of [`DefaultEndpointsProtocol=https;AccountName=shop;AccountKey=${key};EndpointSuffix=core.windows.net`, `Endpoint=sb://shop.example/;SharedAccessKeyName=root;SharedAccessKey=${key}`, `${SECRET};plain=${key}`]) for (const end of ["", "\nregion: eu"]) {
      const shown = mask(`azure:\n  "azure-storage-secret": ${text}${end}`);
      expect(shown).not.toContain("Zq7"); if (end) expect(shown).toContain("region: eu");
    }
    expect(mask(`"ssn": null;password = ${SECRET}`)).not.toContain(SECRET); expect(mask(`"ssn": x;password="${SECRET}"`)).not.toContain(SECRET);
  });
  test.each(["my_secret", "secret", "password", "token", "app.secret", "my_secret;"])("the word %s behind a name in quotes is a value when its line ends there, and a variable before a comma or a bracket", word => {
    for (const end of ["", "\nregion: eu", " # note"]) expect(mask(`env:\n  "POSTGRES_PASSWORD": ${word}${end}`)).toContain(`"POSTGRES_PASSWORD": "${WITHHELD}"`);
    const name = word.replace(";", "");
    for (const code of [`{"password": ${name}}`, `{"password": ${name}, "user": user}`, `{\n  "password": ${name}\n}`, `payload["password"] = ${word}`]) expect(mask(code)).toBe(code);
  });
  test("a quote that is escaped more often than the first one does not close a value", () => {
    for (const value of [`a"${SECRET}`, `a\\"${SECRET} b`, `a", "${SECRET}`]) for (let text = json({ user: "bob", password: value, region: "eu" }), depth = 1; depth <= 4; text = json({ text }), depth++) {
      expect(mask(text)).not.toContain(SECRET); expect(mask(text)).toContain("bob"); expect(mask(text)).toContain("region");
    }
  });
  test("a field behind a value that was cut stays readable", () => {
    expect(mask(`{"password": "first line\n${SECRET}\n{"user": "bob"}`)).toBe(`{"password": "${WITHHELD}""user": "bob"}`);
    expect(mask(`{"password": "\n"user": "bob"}`)).toBe(`{"password": "\n"user": "bob"}`);
    expect(mask(`"password": "first\n${SECRET} 'client secret': "${SECRET}"`)).toBe(`"password": "${WITHHELD}"'client secret': "${WITHHELD}"`);
    expect(mask(`{'password':\`a\n"api_key": 'b\n{\`count\` = ${SECRET}`)).not.toContain(SECRET);
  });
  test("a password is hidden although a comment or a dash makes it look like code", () => {
    for (const text of ["'password': 'hunter_token:' # note", "'password': 'hunter_token:' // note", 'environment:\n  "MYSQL_ROOT_PASSWORD": my-secret']) expect(mask(text)).not.toMatch(/hunter_token|my-secret/);
  });
  test("an object that goes deeper than any count of tokens is hidden as a whole", () => {
    let deep: unknown = null;
    for (let level = 0; level < 20_000; level++) deep = { tokens: deep };
    expect(mask(deep)).toEqual({ tokens: WITHHELD });
    expect(mask(`${'{"tokens":'.repeat(300)}null${"}".repeat(300)}`)).toBe(json({ tokens: WITHHELD }));
  });
  test.each(harmless)("%s stays as it is", text => { for (const lead of LEADS) { expect(mask(lead + text)).toBe(lead + text); if (!SCRUBBED.test(text)) expect(summaryContent(lead + text)).toBe(lead + text); } });
  test("a summary shows nothing that the scrub for shared traces hides", () => {
    const texts = [...secrets.map(([, text]) => text), ...harmless, `token: |\n  1;Cookie:\n- ${SECRET}`, `"tokens": |\n  1, x-api-key:\n- ${SECRET}`, json({ a: `A=1\nclient secret=ok\nprocess.env.API_KEY: string = correct ${SECRET}` })];
    for (const first of texts) for (const second of texts) for (const between of [" ", ";", "\n"]) {
      const text = first + between + second, scrubbed = scrubSecretText(text), words = summaryContent(text).match(/\w{4,}/g) ?? [];
      expect(words.filter(word => !scrubbed.includes(word) && !/REDACTED|UNAVAILABLE/.test(word))).toEqual([]);
    }
  });
  test("a value in an object is judged by its name as well", () => {
    expect(mask({ token: [SECRET], usage: { total_tokens: 1200 }, headers: [{ name: "x-api-key", value: SECRET }], password: null })).toEqual({ token: WITHHELD, usage: { total_tokens: 1200 }, headers: [{ name: "x-api-key", value: WITHHELD }], password: null } as never);
  });
  test("a second pass changes nothing, wherever the text was cut", () => {
    for (const [, text] of secrets) for (let cut = 1; cut <= text.length; cut++) { const once = summaryContent(`User: ${text.slice(0, cut)}\n\nAssistant: ${text}`); expect(summaryContent(once)).toBe(once); }
  });
  test.each(["a:", "ab:cd:ef:", "a??", "token:", "password=", "token: api_key:", '"password":', '"token":["a', "token: [", "token: '", "token: |\n", "  - a\n", "password: a ", "a. ", '\\"a\\":\\"', "token\\n", "\\", "!", "Basic ", "[",
    '"name":[', '{"key":["a","b"', '{"name":', '{"tokens":'])("time grows in step with the length of a text of %j", open => {
    const close = /^\{.*:$/.test(open) ? "}" : "";
    // The clock on the wall also counts the pauses that other programs cause.
    const time = (length: number) => {
      const count = Math.floor(length / (open + close).length), row = `${open.repeat(count)}${close && 1}${close.repeat(count)}`, startedAt = process.cpuUsage();
      for (const text of [row, `token:\n${row}`, `password: ${row}`, `{"tokens": ${row}x`]) { mask(text); summaryContent(text); }
      isMeasured("tokens", row);
      const { user, system } = process.cpuUsage(startedAt);
      return (user + system) / 1_000;
    };
    let quarter = Infinity, full = Infinity;
    for (let turn = 0; turn < 3; turn++) { quarter = Math.min(quarter, time(25_000)); full = Math.min(full, time(100_000)); }
    // Four times the text takes 4 times as long on any machine, and 16 times when each part is read again. Below 300 ms, noise weighs more.
    expect(full).toBeLessThan(Math.max(300, 8 * quarter));
  }, 120_000);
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
    for (const text of harmless.filter(text => !SCRUBBED.test(text))) expect(await send(event("Hello", text))).toContain(`Assistant: ${text}`);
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
  /** A judge gets a login as a mask, so it is asked about these. */
  const MASKED_LOGIN = /postgres:|"password":"[<{]|last_password_used|"topsecret/;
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
  test.each(secrets)("a judge is asked nothing about a run with a secret %s", async (name, text) => {
    for (const place of ["request", "reply", "result"] as const) for (const check of [rule, score]) {
      const { bodies, reason } = await judge(place, `Here it is: ${text}`, check);
      expect({ name, place, leaked: holdsSecret(bodies.join()) }).toEqual({ name, place, leaked: false });
      if (check === rule && !MASKED_LOGIN.test(text)) expect({ name, place, sent: bodies.length, reason: [NOT_SENT, "The results of lookup were redacted"].includes(reason) || reason.startsWith("Model judge requires complete") }).toEqual({ name, place, sent: 0, reason: true });
    }
  });
  const code = [
    "client = OpenAI(api_key=key)", "client = OpenAI(api_key=api_key)", "client = Client(token=token)", 'row = {"input_tokens": inp, "output_tokens": out}', 'attributes["gen_ai.usage.input_tokens"] = count', "Code such as `api_key=key` is fine.",
    'client = OpenAI(api_key=os.environ["OPENAI_API_KEY"])', 'client = OpenAI(api_key=os.getenv("OPENAI_API_KEY"), timeout=5)', "db = connect(password=settings.db_password)", 'payload["password"] = pw\nsend(payload)', 'send({\n  "user": user,\n  "password": pw\n})',
  ];
  test.each(code)("a judge reads the code %j, which names a variable and no secret", async text => {
    for (const place of ["request", "reply", "result"] as const) for (const check of [rule, score]) {
      const { bodies, reason } = await judge(place, text, check);
      expect({ place, sent: bodies.length, reason }).toEqual({ place, sent: 1, reason });
      expect(bodies[0]).not.toContain("REDACTED");
    }
  });
  test.each([`login(password=${SECRET})`, `login(password="${SECRET}")`, `login(password=b"${SECRET}")`, `login(password=decrypt("${SECRET}"))`, `payload["password"] = ${SECRET}`, '"MYSQL_ROOT_PASSWORD": hunter', "run --password=hunter", "SMTP_PASS=hunter"])("a judge is asked nothing about the code %j, which may hold a secret", async text => {
    for (const place of ["request", "reply", "result"] as const) expect((await judge(place, text, rule)).bodies).toEqual([]);
  });
  test("a judge reads a harmless record about a card, and a run review hides it", async () => {
    const card = { credit_card_5683823: { brand: "visa", last_four: "9212" } };
    for (const text of [json(card), json({ methods: [card] })]) {
      const { bodies, reason } = await judge("result", text, rule);
      expect({ sent: bodies.length, reason }).toEqual({ sent: 1, reason }); expect(bodies[0]).toContain("9212");
      expect(mask(text)).not.toContain("9212");
    }
    expect(mask(card)).toEqual({ credit_card_5683823: WITHHELD } as never);
    for (const beside of [{ note: `password: ${SECRET}` }, { credit_card_1: { brand: "visa", number: DIGITS } }]) expect((await judge("result", json({ ...card, ...beside }), rule)).bodies).toEqual([]);
  });
  test("a judge reads harmless text in full", async () => {
    for (const text of harmless.slice(0, 8)) for (const place of ["request", "reply", "result"] as const) {
      const { bodies, reason } = await judge(place, text, rule);
      expect({ text, place, sent: bodies.length, reason }).toEqual({ text, place, sent: 1, reason });
      expect(bodies[0]).not.toContain("REDACTED");
    }
  });
});
