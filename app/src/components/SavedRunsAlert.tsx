import { useSyncExternalStore } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { dismissSavedChangeError, getSavedChangeError, subscribeSavedRuns } from "../api/saved-runs";

/** Runs are saved, moved and removed from several pages, so a refused change is reported above all of them. */
export function SavedRunsAlert() {
  const error = useSyncExternalStore(subscribeSavedRuns, getSavedChangeError);
  if (!error) return null;
  return (
    <div role="alert" data-saved-runs-alert className="flex shrink-0 items-start justify-between gap-3 border-b border-rp-danger-border bg-rp-danger-soft px-4 py-2 text-13 text-rp-danger lg:px-6">
      <p className="min-w-0 break-words py-1">{error}</p>
      <Button type="button" variant="ghost" size="icon-sm" className="shrink-0" aria-label="Dismiss" onClick={() => {
        dismissSavedChangeError();
        document.getElementById("runphantom-main")?.focus({ preventScroll: true });
      }}><X aria-hidden="true" /></Button>
    </div>
  );
}
