import { describe, expect, test } from "bun:test";
import { redactTeamText } from "../src/team/ingest";
import { scrubKnownSecrets, scrubSecretText } from "../src/verification/redaction";
import { redactText } from "../src/verification/serialization";

// Invented values, joined here so that no scanner takes this file for a leak.
const invented = (...parts: string[]) => parts.join("");
const BODY = invented("MIIEvQIBADANBgkqh", "kiG9w0BAQEFAASC", "BKcwggSjAgEAAoIB"), PASSWORD = invented("Tr0ub4dor", "-synthetic");
const BEGIN = (kind: string) => invented("-----BEGIN ", kind, "PRIVATE KEY-----"), DATABASE = invented("postgres:", "//admin", `:${PASSWORD}`, "@db.internal/app");
const key = (kind: string, line = "\n") => [BEGIN(kind), BODY, BODY, `-----END ${kind}PRIVATE KEY-----`].join(line);

describe("a credential inside a sentence", () => {
  test.each([
    ["a private key", `Use ${key("")} now`, BODY], ["an RSA key in escaped lines", `{"pem":"${key("RSA ", "\\n")}"}`, BODY], ["a private key that was cut", `Use ${key("").slice(0, 60)}`, BODY.slice(0, 20)],
    ["a JSON field", `Login with {"user":"ada","password":"${PASSWORD}"} please`, PASSWORD], ["a JSON field with escaped quotes", `body "{\\"password\\": \\"${PASSWORD}\\"}"`, PASSWORD],
    ["a field inside the value of another one", `sent {"body":"{\\"password\\":\\"${PASSWORD}\\"}"}`, PASSWORD], ["a value that holds a quote", `sent {"password":"a\\"${PASSWORD}"}`, PASSWORD],
    ["an escaped value that holds a quote", `sent {\\"password\\": \\"a\\\\\\"${PASSWORD}\\", \\"id\\": 1}`, PASSWORD], ["a field that was escaped twice", `x \\\\\\"password\\\\\\":\\\\\\"${PASSWORD}\\\\\\" y`, PASSWORD],
    ["a Python dict", `sent {'user': 'ada', 'password': "it's ${PASSWORD}"}`, PASSWORD], ["a value over two lines", `sent {"password":"a\n${PASSWORD}"}`, PASSWORD], ["a short name", `DB_PASS=${PASSWORD}`, PASSWORD], ["a private name", `_password=${PASSWORD}`, PASSWORD],
    ["a shell variable", `export AWS_SECRET_ACCESS_KEY=${PASSWORD}`, PASSWORD], ["a shell variable in quotes", `DB_PASSWORD="x ${PASSWORD}" run`, PASSWORD],
    ["a database address", `connect ${DATABASE}`, PASSWORD],
  ])("%s is removed before a shared trace is stored and from a search result", (_name, text, secret) => {
    for (const scrub of [scrubSecretText, redactTeamText]) {
      expect(scrub(text)).not.toContain(secret);
      expect(scrub(text)).toContain("REDACTED");
    }
  });
  test("the text around it stays readable", () => {
    expect(scrubSecretText(`Login with {"user":"ada","password":"${PASSWORD}"} please`)).toBe('Login with {"user":"ada","password":"[REDACTED]"} please');
    expect(scrubSecretText(`connect ${DATABASE}`)).toBe("connect postgres://[REDACTED]@db.internal/app");
    for (const plain of ['{"orderId":"4471","status":"paid"}', "max_tokens=256 and input_tokens=12", "max_tokens=null, token_count=9, if (token==null)", "see http://localhost:5947/runs and a:b@c", "The password was reset.", "docker://reg:5000/app@sha256:1f", "git+ssh://host:22/repo@v1.2", "tests_pass=12", "ratio=3, key=order"]) expect(scrubSecretText(plain)).toBe(plain);
  });
});

test("keys of more providers are known", () => {
  const letters = "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7cDe0fGh3iJk6l";
  for (const secret of [`sk-${letters}`, `sk-or-v1-${letters}`, `gsk_${letters}`, `xai-${letters}`, `glpat-${letters.slice(0, 20)}`, `SG.${letters.slice(0, 22)}.${letters.slice(0, 43)}`, `SK${"0123456789abcdef".repeat(2)}`]) {
    expect(scrubKnownSecrets(`refused ${secret}.`)).toBe("refused [REDACTED].");
    expect(redactText(`refused ${secret}.`)).not.toContain(secret);
    expect(scrubSecretText(`refused ${secret}.`)).not.toContain(secret);
  }
  for (const plain of ["sk-learn", "task-management-for-everyone", "ask-1234567890", "SG.1", "disk-0123456789abcdef0123456789abcdef0123", "SKU0123456789"]) expect(scrubKnownSecrets(plain)).toBe(plain);
});

test("time grows in step with the length of the text", () => {
  for (const text of ['"password":"a'.repeat(80_000), '\\"a\\":\\"'.repeat(150_000), "password=".repeat(100_000), `"password":"${"\\\\".repeat(300_000)}`, `"password":"a\\"`.repeat(80_000), "a://b:".repeat(150_000), BEGIN("").repeat(30_000)]) {
    const startedAt = performance.now();
    scrubSecretText(text);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  }
});
