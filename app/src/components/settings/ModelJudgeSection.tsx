import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, X } from "lucide-react";
import { getSecretOverview } from "../../api/secrets";
import { judgesApi, type LocalJudgeProbe } from "../../api/evaluations-b";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { Button } from "../ui/button";
import "../evaluations/styles/judges.css";

const FILE = "~/.runphantom/local-judge.json";
const EXAMPLE = `{
  "version": 1,
  "enabled": true,
  "url": "http://127.0.0.1:11434/v1/chat/completions",
  "model": "llama3.3",
  "maximumOutputTokens": 1024
}`;

function Row({ name, ready, detail }: { name: string; ready: boolean | null; detail: string }) {
  return <div className="judge-settings-row"><dt>{name}</dt><dd><span data-ready={ready === null ? undefined : ready}>{ready === null ? "Unknown" : ready ? "Ready" : "Not ready"}</span><span className="settings-description">{detail}</span></dd></div>;
}

export function ModelJudgeSection() {
  const keys = useQuery({ queryKey: ["evaluations", "judges", "keys"], queryFn: getSecretOverview, retry: false });
  const local = useQuery({ queryKey: ["evaluations", "judges", "local"], queryFn: ({ signal }) => judgesApi.local(signal), retry: false });
  const [probe, setProbe] = useState<{ state: "idle" | "running" } | { state: "done"; result: LocalJudgeProbe } | { state: "failed"; message: string }>({ state: "idle" });
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  useRunPhantomEvent("secrets_updated", () => { void keys.refetch(); });
  async function test() {
    if (pending.current) return;
    const controller = new AbortController(); pending.current = controller;
    setProbe({ state: "running" });
    try { const result = await judgesApi.probe(controller.signal); if (!controller.signal.aborted) setProbe({ state: "done", result }); }
    catch (cause) { if (!controller.signal.aborted) setProbe({ state: "failed", message: cause instanceof Error ? cause.message : "The test could not run." }); }
    finally { pending.current = null; }
  }
  const hosted = (["openai", "anthropic"] as const).map(id => ({ id, name: id === "openai" ? "OpenAI" : "Anthropic", ready: keys.data ? keys.data.keys[id]?.configured === true : null }));
  return <section id="settings-judge" aria-labelledby="settings-judge-heading" className="scroll-mt-6">
    <h3 id="settings-judge-heading" className="rp-subsection-title">Model judge</h3>
    <p className="settings-description mt-1">A judge check asks a model whether a run met your requirements. Opening this page sends nothing.</p>
    <dl className="mt-3 divide-y divide-rp-line-muted rounded-lg border border-rp-line bg-rp-surface px-5">
      {hosted.map(({ id, name, ready }) => <Row key={id} name={name} ready={ready} detail={ready === null ? keys.isError ? "The key status could not be loaded." : "Checking…" : ready ? "Uses the key above. Requirements and general rubrics ask for a cost limit first. A score from 0 to 1 shows an estimate instead." : "Add a key above to use it."} />)}
      <Row name="Local model" ready={local.data ? local.data.available : null} detail={local.isLoading ? "Checking…" : local.isError ? "The local judge could not be checked." : local.data?.available ? `${local.data.model}. Runs on this machine. Not priced.` : `${local.data?.reason}.`} />
    </dl>
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" variant="outline" loading={local.isFetching} onClick={() => { setProbe({ state: "idle" }); void local.refetch(); }}>Check again</Button>
      {local.data?.available && <Button type="button" size="sm" variant="outline" loading={probe.state === "running"} aria-describedby="settings-judge-probe" onClick={() => void test()}>Try 3 examples</Button>}
    </div>
    {local.data?.available && <p id="settings-judge-probe" className="settings-description mt-2">Sends three invented booking conversations to the local model, and nothing of yours.</p>}
    <div role="status">{probe.state === "running" ? <p className="settings-description mt-2">Waiting for the local model. This can take a few minutes.</p> : probe.state === "done" && <div className="mt-3 text-13">
      <p className="font-medium">{probe.result.correct} of {probe.result.total} right{probe.result.correct === probe.result.total ? "" : ". This model may miss real mistakes"}</p>
      <ul className="mt-2 space-y-1">{probe.result.results.map(row => { const right = row.actual === row.expected; return <li key={row.example} className="judge-probe-row" data-right={right}>{right ? <Check aria-hidden="true" /> : <X aria-hidden="true" />}<span>{row.example}: {right ? "right" : row.actual === "inconclusive" ? "no usable answer" : `wrong, it said ${row.actual}`}</span></li>; })}</ul>
    </div>}</div>
    {probe.state === "failed" && <p role="alert" className="mt-2 text-13 text-rp-danger">{probe.message}</p>}
    <details className="mt-3 text-13"><summary className="cursor-pointer font-medium">{local.data?.available ? "Change the local judge" : "Set up a local judge"}</summary>
      <div className="mt-2 space-y-2"><p className="settings-description">Write this file yourself. Run Phantom never changes it. Only you may have access to it (<code>chmod 600</code>), and the address must start with <code>http://127.0.0.1</code> or <code>http://[::1]</code>. The model must answer in the OpenAI chat format.</p>
        <p className="font-mono text-12">{FILE}</p><pre tabIndex={0} aria-label="Example local judge file" className="judge-code">{EXAMPLE}</pre></div>
    </details>
  </section>;
}
