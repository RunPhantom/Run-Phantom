import { getDrizzleDb } from "../../src/db";
import { callCounter, consentedJudge } from "../../src/evaluations/judge-consent";
import { createSpendLedger } from "../../src/evaluations/spend";
import { INPUT, rule, snapshot } from "./evaluation-w3-b";

// Never answers, so the parent can kill this process while the call is open.
globalThis.fetch = (() => { console.log("sent"); return new Promise<Response>(() => {}); }) as unknown as typeof fetch;
const spend = createSpendLedger(getDrizzleDb().$client, { providerCeilings: { openai: 0, anthropic: 0 } });
await consentedJudge({ spend, consent: { maxCalls: 1, maxCostUsd: 1 }, operationId: "crash", purpose: "judge", calls: callCounter(getDrizzleDb().$client) })(rule(), snapshot(), INPUT);
