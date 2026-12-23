import { lazy, Suspense, useState } from "react";
import { ListChecks } from "lucide-react";
import { Button, type ButtonProps } from "../ui/button";

// The editor brings every check with it, so a run page loads it only when someone asks for it.
const CaseSheet = lazy(() => import("./CaseSheet").then(module => ({ default: module.CaseSheet })));

/** Opens the case editor beside the run, so the evidence stays where it is. */
export function CreateCaseButton({ runId, toolSpanId = "", className, size = "sm", compact }: { runId: string; toolSpanId?: string; /** Shows only the icon on a phone, where a run header has no room for the words. */ compact?: boolean } & Pick<ButtonProps, "className" | "size">) {
  const [open, setOpen] = useState(false);
  return <><Button type="button" variant="outline" size={size} className={className} aria-haspopup="dialog" onClick={() => setOpen(true)}><ListChecks aria-hidden="true" /><span className={compact ? "max-sm:sr-only" : undefined}>Create regression case</span></Button>
    {open && <Suspense fallback={null}><CaseSheet runId={runId} toolSpanId={toolSpanId} onClose={() => setOpen(false)} /></Suspense>}</>;
}
