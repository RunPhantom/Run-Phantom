import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useBlocker, useLocation } from "react-router-dom";
import { useRunPhantomMessage } from "../../hooks/use-runphantom-ws";
import type { DatasetRevision } from "../../api/evaluations";
import { ConfirmDialog } from "../ui/confirm-dialog";

export type BeforeDatasetChange = (action: () => void) => void;

export function useDatasetDraftGuard(open: DatasetRevision, dirty: boolean, saving: boolean, returnFocus: () => HTMLElement | null) {
  const { key } = useLocation();
  const cache = useQueryClient();
  const [pending, setPending] = useState<{ action: () => void; caseOnly: boolean } | null>(null);
  // A successful save or privacy clear may navigate in the same tick, before guard effects run again.
  const released = useRef<"confirmed" | "left" | "cleared" | null>(null);
  // Refresh may keep the same editor mounted after a pending save settles.
  useLayoutEffect(() => {
    if (released.current !== "cleared") released.current = null;
    return () => { if (released.current !== "cleared") released.current = "left"; };
  }, [key, saving]);
  // Unsaved edits hold their revision open for links that name it, follow its latest version or name no revision.
  // A page whose path names the dataset has no `datasetId` in its query.
  function selection(search: string) {
    const params = new URLSearchParams(search);
    const ids = params.getAll("datasetId"), versions = params.getAll("version");
    const same = !ids.length || ids.length === 1 && ids[0] === open.datasetId;
    const held = same && (!versions.length || versions.length === 1 && versions[0] === "latest");
    return JSON.stringify([same ? [open.datasetId] : ids, held ? [String(open.version)] : versions]);
  }
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (released.current || !dirty) return false;
    // Hashes and other query values keep this editor mounted.
    return currentLocation.pathname !== nextLocation.pathname || selection(currentLocation.search) !== selection(nextLocation.search);
  });
  // The broker dispatches raw messages before event listeners, including the workspace URL reset.
  useRunPhantomMessage<{ event?: string }>(message => {
    if (message?.event !== "clear") return;
    released.current = "cleared";
    setPending(null);
    if (blocker.state === "blocked") blocker.reset();
    cache.setQueryData(["evaluations", "datasets"], []);
  });
  useEffect(() => {
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent) {
      if (released.current) return;
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function confirm(action: () => void, caseOnly = false) {
    if (dirty) setPending({ action, caseOnly });
    else action();
  }
  function saved(datasetId: string, action: () => void) {
    if (released.current === "cleared") return;
    if (released.current === "left") {
      // Read the revision again instead of caching the response: this editor no longer hears a privacy clear.
      void cache.invalidateQueries({ queryKey: ["evaluations", "datasets"] });
      void cache.resetQueries({ queryKey: ["evaluations", "revision", datasetId] });
      return;
    }
    released.current = "confirmed";
    action();
  }
  const leaving = blocker.state === "blocked";
  const caseOnly = !leaving && pending?.caseOnly;
  const dialog = <ConfirmDialog
    open={leaving || !!pending}
    returnFocus={returnFocus}
    title={saving ? "Leave while saving?" : caseOnly ? "Discard case edits?" : "Discard dataset changes?"}
    description={saving ? "The save is still in progress. Leaving won’t cancel it. Check the revision when you return."
      : caseOnly ? "You’ll lose your changes to this case. Other cases in this revision will stay as they are."
        : "You have unsaved changes to this dataset. Cancel to keep editing, or discard the changes to continue."}
    confirmLabel={saving ? "Leave anyway" : "Discard changes"}
    onOpenChange={open => {
      if (open) return;
      setPending(null);
      if (leaving && !released.current) blocker.reset();
    }}
    onConfirm={() => {
      if (leaving) {
        released.current = "left";
        blocker.proceed();
      } else {
        if (saving) released.current = "confirmed";
        pending?.action();
      }
    }}
  />;
  return { confirm, saved, dialog };
}
