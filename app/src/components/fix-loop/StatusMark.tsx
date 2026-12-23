import { Check, CircleHelp, Circle, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Status } from "../../../../src/evaluations/protocol";
import { STATUS_WORD } from "./words";

const LOOK = { pass: [Check, "text-rp-success"], fail: [X, "text-rp-danger"], inconclusive: [CircleHelp, "text-rp-warning"], waiting: [Circle, "text-rp-ink-subtle"] } as const;

/** `word="none"` is for a mark whose own line already says the status, so a screen reader does not hear it twice. */
export function StatusMark({ status, word = "shown", className }: { status: Status | "running" | "waiting"; word?: "shown" | "hidden" | "none"; className?: string }) {
  const text = status === "running" ? "Running" : status === "waiting" ? "Waiting" : STATUS_WORD[status];
  const label = word === "none" ? null : <span className={word === "shown" ? undefined : "sr-only"}>{text}</span>;
  if (status === "running") return <span className={cn("inline-flex items-center gap-1.5 font-medium text-rp-blue", className)}><span aria-hidden="true" className="pulse-dot mx-1 size-2 shrink-0 rounded-full bg-current" />{label}</span>;
  const [Icon, tone] = LOOK[status];
  return <span className={cn("inline-flex items-center gap-1.5 font-medium", tone, className)}><Icon aria-hidden="true" className="size-4 shrink-0" />{label}</span>;
}
