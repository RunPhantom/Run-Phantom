import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { MAX_TRIALS } from "../../../../src/evaluations/trials-protocol";
import { evaluationsApi } from "../../api/evaluations";
import { EXPERIMENTS_PATH } from "../../pages/evaluations/legacy-path";
import { Button } from "../ui/button";
import { downloadReport } from "./Experiments";
import { TrialMatrix } from "./TrialMatrix";

/** The experiments are chosen in the experiment list, so a link always shows its own analysis. */
export function RepeatedTrials({ selected, onOpen }: { selected: string[]; onOpen: (id: string, caseId?: string) => void }) {
  const enough = selected.length >= 2 && selected.length <= MAX_TRIALS;
  const analysis = useQuery({ queryKey: ["evaluations", "repeats", ...selected], queryFn: async ({ signal }) => {
    const result = await evaluationsApi.analyzeTrials(selected, signal);
    if (!result.patterns || !result.reviews) throw new Error("Update the Run Phantom daemon and analyze again to see case and review details.");
    return result;
  }, enabled: enough, retry: false });
  return <section aria-label="Repeated trial analysis" className="col-span-full space-y-4">
    <p className="text-13 text-rp-ink-soft">Compares finished experiments on the same revision and check versions. Each one needs its own run of every case.</p>
    {!enough && <div className="evaluation-empty"><p>{selected.length > MAX_TRIALS ? `Choose at most ${MAX_TRIALS} experiments.` : "Choose at least two finished experiments in the list, then View as repeats."}</p><Button asChild variant="outline"><Link to={EXPERIMENTS_PATH}>Choose experiments</Link></Button></div>}
    {analysis.isLoading && <p role="status" className="evaluation-meta">Comparing {selected.length} experiments…</p>}
    {analysis.error && <div role="alert" className="evaluation-alert"><span>{analysis.error.message}</span><span className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={() => void analysis.refetch()}>Try again</Button><Button asChild size="sm" variant="outline"><Link to={EXPERIMENTS_PATH}>Choose experiments</Link></Button></span></div>}
    {analysis.data && !analysis.error && <><Button variant="outline" size="sm" onClick={() => downloadReport(new Blob([JSON.stringify(analysis.data)], { type: "application/json" }), "repeated-trial-analysis.json")}>Download trial analysis JSON</Button><TrialMatrix analysis={analysis.data} onOpen={onOpen} /></>}
  </section>;
}
