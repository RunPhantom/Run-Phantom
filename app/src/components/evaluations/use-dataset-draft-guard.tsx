import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useBlocker, useLocation } from "react-router-dom";
import { useRunPhantomMessage } from "../../hooks/use-runphantom-ws";
import type { Dataset } from "../../api/evaluations";
import { ConfirmDialog } from "../ui/confirm-dialog";

export type BeforeDatasetChange = (action: () => void) => void;

export function useDatasetDraftGuard(dirty: boolean, saving: boolean, returnFocus: () => HTMLElement | null) {
  const { key } = useLocation();
  const cache = useQueryClient();
  const [pending, setPending] = useState<{ action: () => void; caseOnly: boolean } | null>(null);
  // A successful save or privacy clear may navigate in the same tick, before guard effects run again.
  const released = useRef(false);
  // Refresh may keep the same editor mounted after a pending save settles.
  useLayoutEffect(() => {
    released.current = false;
    return () => { released.current = true; };
  }, [key, saving]);
  // Without a selection the page follows the first dataset, so naming it keeps the same live revision open.
  function selection(params: URLSearchParams) {
    const ids = params.getAll("datasetId"), versions = params.getAll("version");
    if (ids.length || versions.length) return JSON.stringify([ids, versions]);
    return JSON.stringify([[cache.getQueryData<Dataset[]>(["evaluations", "datasets"])?.[0]?.id], ["latest"]]);
  }
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (released.current || !dirty) return false;
    if (currentLocation.pathname !== nextLocation.pathname) return true;
    const from = new URLSearchParams(currentLocation.search);
    const to = new URLSearchParams(nextLocation.search);
    // Hashes, result selections and section jumps keep this editor mounted.
    return JSON.stringify(from.getAll("view")) !== JSON.stringify(to.getAll("view")) || selection(from) !== selection(to);
  });
  // The broker dispatches raw messages before event listeners, including the workspace URL reset.
  useRunPhantomMessage<{ event?: string }>(message => {
    if (message?.event !== "clear") return;
    released.current = true;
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
  function saved(action: () => void) {
    if (released.current) return;
    released.current = true;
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
        released.current = true;
        blocker.proceed();
      } else {
        if (saving) released.current = true;
        pending?.action();
      }
    }}
  />;
  return { confirm, saved, dialog };
}
