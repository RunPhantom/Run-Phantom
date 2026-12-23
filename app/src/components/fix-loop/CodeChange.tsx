import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, FileCode2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { CodeChangeView } from "../../../../src/evaluations/fix-loop-protocol";
import { fixLoopApi } from "../../api/fix-loop";
import { plural } from "./words";

const FIRST = 8;
const KIND = { prompt: "Prompt", tool: "Tool", other: null } as const;
const CHANGE = { changed: "Changed", added: "Added", removed: "Removed" } as const;
/** `since` completes "4 files changed since …", `before` and `after` name the two sides, and `labels` stand before their versions. */
export interface CodeSides { since: string; before: string; after: string; labels?: [string, string] }

export function codeSentence({ status, count, complete, before, after }: CodeChangeView, sides: CodeSides): string {
  if (status === "mixed") return "The runs used different versions of the code, so no single list of changes is true for them.";
  if (status === "notRecorded") return `Code version not recorded${before ? ` for ${sides.after}` : after ? ` for ${sides.before}` : ""}`;
  if (status === "same") return `No recorded file changed since ${sides.since}`;
  if (status === "unclear") return `Some files were not recorded, so we cannot tell what changed since ${sides.since}`;
  return `${complete ? "" : "At least "}${plural(count, "file")} changed since ${sides.since}`;
}
const version = (label: string, value: CodeChangeView["before"]) => value && <span>{label} <code className="font-mono text-[11px]" title={value.commit}>{value.commit.slice(0, 7)}</code>{value.dirty && " with uncommitted changes"}</span>;

export function CodeChange({ change, sides, problem }: { change: CodeChangeView; sides: CodeSides; problem?: string | null }) {
  const [open, setOpen] = useState(false), [all, setAll] = useState(false), id = useId(), next = useRef<HTMLLIElement>(null);
  useEffect(() => { if (all) next.current?.focus(); }, [all]);
  const files = all ? change.files : change.files.slice(0, FIRST), hidden = change.count - files.length;
  const sentence = codeSentence(change, sides), extra = change.status === "changed" && !change.complete ? "Some files could not be compared." : null;
  return <div className="min-w-0 text-[13px] leading-5">
    {change.files.length ? <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)} className="-mx-1.5 flex min-h-9 max-w-full items-center gap-2 rounded-control px-1.5 text-left font-medium text-rp-ink hover:bg-rp-row-hover [@media(pointer:coarse)]:min-h-11">
      <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 text-rp-ink-muted transition-transform duration-200 motion-reduce:transition-none", open && "rotate-90")} />{sentence}</button>
      : <p className="flex items-start gap-2 text-rp-ink-soft"><FileCode2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-rp-ink-muted" /><span className="min-w-0">{sentence}{problem ? `. ${problem}` : ""}</span></p>}
    {(change.before || change.after) && <p className="mt-0.5 flex flex-wrap gap-x-3 pl-6 text-xs text-rp-ink-muted">{version(`${sides.labels?.[0] ?? "Before"}:`, change.before)}{version(`${sides.labels?.[1] ?? "Now"}:`, change.after)}</p>}
    {open && change.files.length > 0 && <div id={id} className="mt-2 pl-6">
      <ul className="divide-y divide-rp-line-muted rounded-sm border border-rp-line">
        {files.map((file, index) => <li key={file.path} ref={index === FIRST ? next : undefined} tabIndex={index === FIRST ? -1 : undefined} className="flex items-start gap-3 px-3 py-1.5"><code className="min-w-0 flex-1 break-all font-mono text-xs leading-5">{file.path}</code>
          <span className="shrink-0 text-xs leading-5 text-rp-ink-muted">{KIND[file.kind] && `${KIND[file.kind]} · `}{CHANGE[file.change]}</span></li>)}
      </ul>
      {hidden > 0 && (all ? <p className="mt-2 text-xs text-rp-ink-muted">{plural(hidden, "more file")} not listed.</p>
        : <button type="button" onClick={() => setAll(true)} className="mt-1 min-h-9 text-xs font-medium text-rp-blue hover:underline [@media(pointer:coarse)]:min-h-11">Show {change.files.length - FIRST} more</button>)}
      {extra && <p className="mt-2 text-xs text-rp-ink-muted">{extra}</p>}
    </div>}
  </div>;
}

/** One line for the comparison page. Shows nothing until it knows, because it is never the reason somebody opened that page. */
export function ExperimentCodeChange({ baselineId, candidateId }: { baselineId: string; candidateId: string }) {
  const { data, error } = useQuery({ queryKey: ["evaluations", "code-change", baselineId, candidateId], queryFn: ({ signal }) => fixLoopApi.codeChange(baselineId, candidateId, signal), enabled: baselineId !== candidateId });
  if (error) return <p role="status" className="text-[13px] text-rp-ink-muted">Could not read which code these runs used.</p>;
  return data ? <CodeChange change={data} sides={{ since: "the baseline", before: "the baseline", after: "the candidate", labels: ["Baseline", "Candidate"] }} /> : null;
}
