// The spec answers every request, so states that a real daemon passes through in a moment can be looked at.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "@fontsource-variable/inter/wght.css";
import "../src/index.css";
import { ExperimentCodeChange } from "../src/components/fix-loop/CodeChange";
import { CopyFixBrief } from "../src/components/fix-loop/CopyFixBrief";
import { FixCheckButton } from "../src/components/fix-loop/FixCheckButton";

const query = new URLSearchParams(location.search);
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
createRoot(document.getElementById("root")!).render(<QueryClientProvider client={client}><MemoryRouter>
  <main className="min-h-screen bg-rp-canvas p-5 text-rp-ink"><h1 className="mb-4 text-xl font-semibold">Refund order 4471</h1>
    <div className="flex flex-wrap items-start gap-3"><FixCheckButton runId="run-1" runFailed={query.get("failed") !== "0"} /><CopyFixBrief experimentId="experiment-1" caseId="case-1" /></div>
    <div className="mt-6 max-w-2xl"><ExperimentCodeChange baselineId="baseline" candidateId="candidate" /></div></main>
</MemoryRouter></QueryClientProvider>);
