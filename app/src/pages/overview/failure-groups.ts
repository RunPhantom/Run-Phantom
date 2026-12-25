import { useQuery } from "@tanstack/react-query";
import { apiJsonOrNull } from "../../api/request";
import type { OverviewWindow } from "../../api/overview";
import { HIDDEN, readable } from "../../components/evaluations/live-model";
import type { FailureGroup, FailureReport } from "../../../../src/evaluations/protocol";

/** Failures are grouped over whole days, so the last hour has no groups of its own. */
export const FAILURE_DAYS: Record<OverviewWindow, FailureReport["days"] | null> = { "1h": null, "24h": 1, "7d": 7, "30d": 30 };

const text = (value: unknown) => typeof value === "string", textOrNull = (value: unknown) => value === null || text(value);
const isGroup = (group: Partial<FailureGroup> | null): group is FailureGroup => !!group && text(group.key) && text(group.agent) && text(group.step)
  && [group.pattern, group.errorClass, group.errorCode].every(textOrNull) && [group.runs, group.lastSeen].every(Number.isFinite)
  && (group.message === undefined || text(group.message)) && Array.isArray(group.exampleRunIds) && group.exampleRunIds.every(text);

/** One group this page cannot read makes the whole report unusable: leaving it out would hide failures. */
export function readFailureReport(value: unknown, days: FailureReport["days"]): FailureReport | null {
  const report = value as FailureReport | null;
  return report && report.days === days && typeof report.hasMore === "boolean" && Number.isFinite(report.ungrouped) && Array.isArray(report.groups) && report.groups.every(isGroup) ? report : null;
}

/** Null when this daemon does not group failures, or the answer is not one this page understands. Home then lists single runs. */
export function useFailureReport(window: OverviewWindow) {
  const days = FAILURE_DAYS[window];
  return useQuery({
    queryKey: ["home", "failures", days],
    enabled: days !== null,
    retry: false,
    queryFn: async ({ signal }) => readFailureReport(await apiJsonOrNull<unknown>(`/api/evaluations/failures?days=${days}&messages=1`, { signal, cache: "no-store" }), days!),
  });
}

/** Groups that still need someone: what came back first, then what hit the most runs, then the newest. */
export function openGroups(report: FailureReport): FailureGroup[] {
  return report.groups.filter(group => group.state !== "resolved" && group.runs > 0)
    .sort((a, b) => Number(b.state === "returned") - Number(a.state === "returned") || b.runs - a.runs || b.lastSeen - a.lastSeen);
}

/** True only when a whole report was read and everything in it is marked resolved. Home may then say that nothing needs a look. */
export const nothingOpen = (report: FailureReport | null | undefined): boolean => !!report && !report.hasMore && !report.ungrouped && report.groups.every(group => group.state === "resolved");

/** The message of the newest run, or else what the runs in a group share. Withheld or missing messages are said to be so, never replaced by a guess. */
export function groupReason(group: Pick<FailureGroup, "source" | "pattern" | "message" | "timeVaries" | "messageUse" | "errorClass" | "errorCode" | "httpStatus">): string {
  if (group.message) return `${group.message}${group.timeVaries ? " (times differ)" : ""}`;
  if (group.source === "standingCheck") return ["Live check failed", group.pattern && readable(group.pattern)].filter(Boolean).join(" · ");
  if (group.pattern && group.pattern !== HIDDEN) return `${readable(group.pattern)}${group.timeVaries ? " (times differ)" : ""}`;
  if (group.pattern) {
    const known = [group.errorCode, group.errorClass].find(value => value && value !== HIDDEN);
    return known ? readable(known) : group.httpStatus ? `HTTP ${group.httpStatus}` : "Error with a hidden message";
  }
  const type = [group.errorClass, group.errorCode, group.httpStatus && `HTTP ${group.httpStatus}`].filter(Boolean).join(" ");
  const missing = group.messageUse === "withheld" ? "Error messages were withheld" : "No error message was recorded";
  return type ? `${readable(type)}. ${missing}` : missing;
}
