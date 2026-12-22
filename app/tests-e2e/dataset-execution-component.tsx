// Controlled transport states complement the real daemon journeys in registered-execution.spec.ts.
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "@fontsource-variable/inter/wght.css";
import "../src/index.css";
import "../src/components/evaluations/evaluation-workspace.css";
import { DatasetExecution, type DatasetExecutionClient } from "../src/components/evaluations/DatasetExecution";
import type { ExperimentCandidates } from "../src/components/evaluations/experiment-candidates";
import type { DatasetRevision } from "../../src/evaluations/protocol";
import type { DatasetExecution as Execution } from "../../src/evaluations/execution-protocol";

const query = new URLSearchParams(location.search);
const scenario = query.get("captures");
const revision: DatasetRevision = {
  datasetId: "fixture", datasetName: "Checkout regression", version: 2, hash: "a".repeat(64), createdAt: 1,
  cases: ["First", "Second", "Third"].map((name, index) => ({
    id: `case-${index}`, name, input: "<img src=x onerror=alert(1)> ${literal}",
    sourceRunId: index === 0 && scenario === "source" ? "prior-source" : null,
    sourceSpanId: null, sourceOutput: null, tags: [], rules: [{ kind: "output", operation: "equals", value: "ok" }],
    sourceCapturedAt: null, sourceRedacted: false, sourceTruncated: false, sourceSnapshotVersion: null,
  })),
};

function qualify(record: Execution) {
  if (!scenario) return;
  for (const [index, item] of record.cases.entries()) {
    const attempt = item.attempts[0];
    const runId = `captured-${scenario === "duplicate" ? 0 : index}`;
    const status = index === 1 ? "fail" : "pass";
    const reason = "Checked the attributed capture against the frozen rule.";
    attempt.runId = runId;
    attempt.completedAt = record.completedAt;
    item.grading = {
      status, runId, reason, checks: [{
        status, reason, source: "code", evaluatorVersion: "fixture", score: status === "pass" ? 1 : 0,
        expected: "ok", actual: status === "pass" ? "ok" : "different", spanIds: [], redacted: false, truncated: false,
      }],
    };
  }
  const first = record.cases[0];
  if (scenario === "missing") record.cases.pop();
  if (scenario === "partial") { first.grading.runId = null; first.attempts[0].runId = null; }
  if (scenario === "conflicting") first.grading.runId = "other";
  if (scenario === "wrong-revision") record.request.datasetHash = "d".repeat(64);
  if (scenario === "source") first.attempts[0].runId = first.grading.runId = "prior-source";
  // Completion order must not decide the assignment for any case.
  record.cases.reverse();
}

let calls = 0, starts = 0;
let current: Execution | null = null;
const count = () => { document.documentElement.dataset.fixtureCalls = String(++calls); };
const client: DatasetExecutionClient = {
  async capabilities() {
    count();
    return {
      enabled: query.get("disabled") !== "1", reason: "Controlled policy.",
      endpoints: [{ name: "Controlled local endpoint", available: true, reason: "Synthetic component transport.", maximumAttemptCostUsd: 0, policyDigest: "b".repeat(64) }],
      retained: {
        executions: { used: query.get("retained") === "executions" ? 200 : 3, limit: 200 },
        attempts: { used: query.get("retained") === "attempts" ? 4995 : 9, limit: 5000 },
      },
    };
  },
  async history() {
    const items = current ? [{
      id: current.id, endpointName: current.request.endpointName, createdAt: current.createdAt, completedAt: current.completedAt, status: current.status,
    }] : [];
    return { items, truncated: false };
  },
  async start(request) {
    count();
    document.documentElement.dataset.fixtureStarts = String(++starts);
    current = {
      format: "runphantom-dataset-execution/v1", kind: "registered_endpoint_execution", id: crypto.randomUUID(), requestDigest: "b".repeat(64),
      dataset: { id: revision.datasetId, name: revision.datasetName, version: revision.version, hash: revision.hash },
      request, createdAt: Date.now(), completedAt: null, status: "running", reservedCostUsd: 0,
      cases: revision.cases.map(item => ({
        case: item, grading: { status: "inconclusive", checks: [], runId: null, reason: "Complete attributed capture is unavailable." },
        attempts: Array.from({ length: request.maxAttempts }, (_, index) => ({
          id: crypto.randomUUID(), index, status: index === 0 ? "running" : "not_started",
          startedAt: index === 0 ? Date.now() : null, completedAt: null, runId: null, actualCostUsd: null,
          reason: index === 0 ? "Controlled pending transport" : "Not dispatched",
          sideEffects: index === 0 ? "may_have_occurred" : "not_dispatched",
        })),
      })),
    };
    return structuredClone(current);
  },
  async get() {
    count();
    if (!current) throw new Error("Synthetic result missing");
    if (scenario === "complete" && current.status === "completed") {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    }
    if (scenario === "changed" && current.status === "completed") {
      const item = current.cases[0];
      item.grading.runId = item.attempts[0].runId = "different-capture";
    }
    if (current.status !== "running" || current.request.maxAttempts > 1) return structuredClone(current);
    current.status = "completed";
    current.completedAt = Date.now();
    for (const item of current.cases) {
      item.attempts[0].status = "transport_success";
      item.attempts[0].reason = "HTTP transport completed. Captured grading is separate.";
    }
    qualify(current);
    return structuredClone(current);
  },
  async cancel() {
    count();
    if (!current) throw new Error("Synthetic result missing");
    current.status = "cancelled";
    current.completedAt = Date.now();
    for (const item of current.cases) for (const attempt of item.attempts) {
      attempt.status = "cancelled";
      attempt.reason = "Stopped. External side effects may have occurred.";
    }
    return structuredClone(current);
  },
};
const proposals: ExperimentCandidates[] = [];
function propose(candidates: ExperimentCandidates) {
  proposals.push(candidates);
  document.documentElement.dataset.fixtureProposals = JSON.stringify(proposals);
}

document.documentElement.dataset.fixtureCalls = "0";
createRoot(document.getElementById("root")!).render(<MemoryRouter>
  <main className="evaluation-workspace mx-auto max-w-6xl space-y-5 p-5 text-[color:var(--rp-ink)]">
    <h1 style={{ fontFamily: "var(--font-display)" }} className="text-xl font-semibold">Dataset execution component</h1>
    <p className="text-xs">Controlled synthetic UI states. No real endpoint is used.</p>
    <DatasetExecution revision={revision} client={client} onUseCaptures={scenario && scenario !== "no-callback" ? propose : undefined} />
  </main>
</MemoryRouter>);
