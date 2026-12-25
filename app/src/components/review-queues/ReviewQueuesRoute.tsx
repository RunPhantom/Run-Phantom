import { useState } from "react";
import { useBlocker, useSearchParams } from "react-router-dom";
import * as Dialog from "@radix-ui/react-dialog";
import { Button } from "../ui/button";
import { useReturnFocus } from "../ui/confirm-dialog";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { plural } from "../../utils/helpers";
import { ReviewQueues, type PendingWork } from "./ReviewQueues";

export function ReviewQueuesRoute() {
  const [params] = useSearchParams();
  const [generation, setGeneration] = useState(0);
  useRunPhantomEvent("clear", () => setGeneration(value => value + 1));
  const [id] = params.getAll("runId");
  const linkedRunId = id && params.getAll("runId").length === 1 && id.length <= 128 && !id.includes(String.fromCharCode(0)) ? id : "";
  const [pending, setPending] = useState<PendingWork>({ retained: 0, inFlight: 0, adding: false, notAdded: 0 });
  const onlyAdding = pending.adding && !pending.retained, done = !pending.retained && !pending.inFlight;
  const blocker = useBlocker(pending.retained > 0 || pending.inFlight > 0), focus = useReturnFocus();
  return <>
    <ReviewQueues key={JSON.stringify([generation, params.toString()])} linkedRunId={linkedRunId} initialQueueId={params.get("queueId") ?? ""} initialItemId={params.get("itemId") ?? ""} onRetainedChange={setPending} />
    <Dialog.Root open={blocker.state === "blocked"} onOpenChange={open => { if (!open && blocker.state === "blocked") blocker.reset(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-[rgb(14_18_27/0.32)] data-[state=open]:animate-in data-[state=open]:fade-in-0 motion-reduce:animate-none" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100%-32px)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-rp-line bg-rp-surface p-6 shadow-e4 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-[0.98] motion-reduce:animate-none" onOpenAutoFocus={focus.capture} onCloseAutoFocus={focus.restore}>
          <Dialog.Title className="font-display text-[17px] font-semibold leading-6 tracking-[-0.02em] text-rp-ink">{done ? pending.notAdded ? `${plural(pending.notAdded, "run")} could not be added` : "Everything is saved" : onlyAdding ? "Runs are still being added" : "Retained drafts on this page"}</Dialog.Title>
          <Dialog.Description className="mt-3 text-sm leading-6 text-rp-ink-muted">{done ? pending.notAdded ? "Stay on this page to see which ones and why. The message is lost when you leave." : "You can leave this page now." : onlyAdding ? "Stay until every run is in the queue. No draft is unsaved." : "Stay to save, retry or discard your drafts. Leaving discards local drafts; saved server edits remain. Wait for current save acknowledgments before leaving."}</Dialog.Description>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <Button variant="outline" className="min-h-10" onClick={() => { if (blocker.state === "blocked") blocker.reset(); }}>Stay on this page</Button>
            <Button variant={done ? "primary" : "destructive"} className="min-h-10" disabled={pending.inFlight > 0} onClick={() => { if (blocker.state === "blocked") blocker.proceed(); }}>{onlyAdding || done ? "Leave this page" : "Discard local drafts and leave"}</Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>;
}
