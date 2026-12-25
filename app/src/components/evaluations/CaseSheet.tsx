import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { CircleCheck } from "lucide-react";
import type { DatasetRevision } from "../../../../src/evaluations/protocol";
import { evaluationsApi } from "../../api/evaluations";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { datasetPath, RUN_AND_COMPARE } from "../../pages/evaluations/legacy-path";
import { Button } from "../ui/button";
import { Sheet, SheetContent } from "../ui/sheet";
import { CaseEditor } from "./CaseEditor";
import { LeaveGuard } from "./leave-guard";
import { useConfirmLoss } from "./unsaved-work";
import "./styles";

export function CaseSheet(props: { runId: string; toolSpanId: string; onClose: () => void }) { return <LeaveGuard title="Discard this case?"><OpenSheet {...props} /></LeaveGuard>; }

function OpenSheet({ runId, toolSpanId, onClose }: { runId: string; toolSpanId: string; onClose: () => void }) {
  const confirmLoss = useConfirmLoss(), cache = useQueryClient(), opener = useRef(document.activeElement as HTMLElement | null), done = useRef<HTMLDivElement>(null);
  const [saved, setSaved] = useState<DatasetRevision | null>(null);
  const datasets = useQuery({ queryKey: ["evaluations", "datasets"], queryFn: evaluationsApi.datasets });
  useRunPhantomEvent("clear", onClose);
  useEffect(() => { if (saved) done.current?.focus(); }, [saved]);
  const close = () => confirmLoss(["case"], onClose);
  return <Sheet open onOpenChange={open => { if (!open) close(); }}>
    <SheetContent side="right" title="Create regression case" description="Turn this run into a test, so the same mistake is caught next time." className="case-sheet w-full sm:max-w-[1040px]"
      onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement | null)?.focus(); }} onCloseAutoFocus={event => { event.preventDefault(); opener.current?.focus(); }}
      onInteractOutside={event => { if ((event.target as HTMLElement | null)?.closest('[role="alertdialog"], [role="dialog"]')) event.preventDefault(); }}>
      <div className="evaluation-workspace case-sheet-body">
        <header className="case-sheet-head"><h2>Create regression case</h2><p className="evaluation-meta">Turn this run into a test, so the same mistake is caught next time.</p></header>
        {saved ? <div ref={done} tabIndex={-1} role="status" className="case-saved"><CircleCheck aria-hidden="true" /><h3>Saved in {saved.datasetName}, revision {saved.version}.</h3>
          <p className="evaluation-meta">Fix the problem, then run your agent on this case to see whether it is gone.</p>
          <div className="flex flex-wrap gap-2"><Button asChild className="min-h-10"><Link to={datasetPath(saved.datasetId, "latest")} state={RUN_AND_COMPARE}>Run and compare</Link></Button><Button asChild variant="outline" className="min-h-10"><Link to={datasetPath(saved.datasetId, "latest")}>Open dataset</Link></Button><Button variant="ghost" onClick={onClose}>Back to the run</Button></div></div>
          : datasets.isLoading ? <p role="status" className="evaluation-meta">Loading datasets…</p>
            : datasets.isError && !datasets.data ? <div role="alert" className="evaluation-alert"><span>Your datasets could not be read. {datasets.error.message}</span><Button variant="outline" size="sm" onClick={() => void datasets.refetch()}>Try again</Button></div>
              : <CaseEditor source={{ kind: "new", runId, toolSpanId, datasetId: "" }} datasets={datasets.data ?? []} onCancel={close}
                onSaved={revision => { void cache.invalidateQueries({ queryKey: ["evaluations", "datasets"] }); cache.setQueryData(["evaluations", "revision", revision.datasetId, revision.version], revision); setSaved(revision); }} />}
      </div>
    </SheetContent>
  </Sheet>;
}
