import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { LiveJudging, StandingRule } from "../../../../src/evaluations/protocol";
import type { FailurePattern, StandingRun, StandingTrendDetail } from "../../api/evaluations-f";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { LIVE_PATH, withQuery } from "../../pages/evaluations/legacy-path";
import { plural } from "../../utils/helpers";
import { runPath } from "../../utils/navigation";
import { checkSentence } from "./check-text";
import { usd } from "./judge-text";

export const PATTERNS_PATH = `${LIVE_PATH}/patterns`;
export const patternPath = (key: string, range: string) => withQuery(`${PATTERNS_PATH}/${encodeURIComponent(key)}`, range === "7" ? {} : { range });
export const LIVE_KEY = ["evaluations", "live"] as const;
export const checksKey = [...LIVE_KEY, "checks"] as const;
export const trendKey = (id: string, revision: number, days: number) => [...LIVE_KEY, "trend", id, revision, days] as const;
export const failuresKey = (days: number) => [...LIVE_KEY, "failures", days] as const;

/** Results follow a run by a little over two seconds, so a refresh on arrival alone would always show the state before. */
const AFTER_A_RUN_MS = 2_600, BETWEEN_REFRESHES_MS = 5_000;
export function useLiveRefresh(): void {
  const queryClient = useQueryClient(), timer = useRef<ReturnType<typeof setTimeout> | null>(null), refreshed = useRef(0);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  useRunPhantomEvent("spans", () => {
    timer.current ??= setTimeout(() => { timer.current = null; refreshed.current = Date.now(); void queryClient.invalidateQueries({ queryKey: LIVE_KEY }); }, Math.max(AFTER_A_RUN_MS, refreshed.current + BETWEEN_REFRESHES_MS - Date.now()));
  });
}

export interface TrendTotals { pass: number; fail: number; unchecked: number; notFinished: number; missed: number }
export function trendTotals({ days, notFinished, missed }: StandingTrendDetail): TrendTotals {
  const sum = (field: "pass" | "fail" | "inconclusive") => days.reduce((total, day) => total + day[field], 0);
  return { pass: sum("pass"), fail: sum("fail"), unchecked: sum("inconclusive") - notFinished, notFinished, missed };
}
/** Every run is in exactly one part, and a part that is not a pass is never left out. */
export function trendParts({ pass, fail, unchecked, notFinished, missed }: TrendTotals): Array<{ tone: "pass" | "fail" | "unknown"; text: string }> {
  return [
    { tone: "pass" as const, count: pass, text: `${count(pass)} passed` }, { tone: "fail" as const, count: fail, text: `${count(fail)} failed` },
    { tone: "unknown" as const, count: unchecked, text: `${count(unchecked)} could not be checked` }, { tone: "unknown" as const, count: notFinished, text: `${count(notFinished)} not finished` },
    { tone: "unknown" as const, count: missed, text: `${count(missed)} missed` },
  ].filter((part, index) => index < 2 || part.count > 0);
}
export const REVIEW_NAME = "Review every new run";
export const liveSentence = (rule: StandingRule): string => rule.kind === "review" ? `The review finds no problem${rule.askModel ? ", and neither does the model" : ""}` : checkSentence(rule);
export const reviews = (rules: readonly StandingRule[]) => rules.some(rule => rule.kind === "review");
/** Leads to the run, with its review open when a review found the problem. */
export const liveRunPath = (runId: string, review: boolean) => withQuery(runPath(runId), review ? { review: "open" } : {});
export const count = (value: number) => value.toLocaleString("en-US");
export const runs = (value: number) => value >= 1000 ? `${count(value)} runs` : plural(value, "run");

/** What a reader has to know before trusting the numbers. */
export function trendNotes(trend: StandingTrendDetail, enabled: boolean, updatedAt: number, limits?: LiveJudging): string[] {
  const notes: string[] = [], { judging } = trend;
  if (limits && judging) {
    const cost = limits.maxCostUsdPerDay ? `${usd(judging.costUsd)} of ${usd(limits.maxCostUsdPerDay)} and ` : "";
    notes.push(`Model judge today: ${cost}${judging.calls} of ${plural(limits.maxCallsPerDay, "call")}.`);
    if (judging.reached === "cost" && !judging.calls) notes.push("One run can cost more than the limit for the day, so no run was judged. Raise the limit.");
    else if (judging.reached) notes.push(`The ${judging.reached === "cost" ? "cost" : "call"} limit for today is reached. Judging goes on tomorrow, or when you raise it.`);
  }
  if (!enabled) notes.push(`Turned off ${shortTime(updatedAt)}. Runs since then are not checked.`);
  if (trend.missed) notes.push(`${runs(trend.missed)} ${trend.missed === 1 ? "was" : "were"} not checked, because too many arrived at once, Run Phantom was not running, ${limits ? "a limit for the day was reached, " : ""}or the check was turned off first.`);
  if (trend.waiting) notes.push(`${runs(trend.waiting)} waiting for ${trend.waiting === 1 ? "its" : "their"} last step${limits ? " or for the model" : ""}.`);
  if (trend.unknownAgent) notes.push(`${plural(trend.unknownAgent, "unfinished run")} did not say which agent ${trend.unknownAgent === 1 ? "it belongs" : "they belong"} to, so ${trend.unknownAgent === 1 ? "it is" : "they are"} not counted here.`);
  if (trend.outdated) notes.push(`${runs(trend.outdated)} got more steps after this check was turned off, so ${trend.outdated === 1 ? "its old result is" : "their old results are"} not counted.`);
  if (trend.datedEarlier) notes.push(`${runs(trend.datedEarlier)} arrived in this period but ${trend.datedEarlier === 1 ? "is" : "are"} dated before it, so no day shows ${trend.datedEarlier === 1 ? "it" : "them"}.`);
  if (trend.changedAt !== null) notes.push(`Counting started again ${shortTime(trend.changedAt)}, when this check was changed or turned back on.${trend.earlier ? ` ${runs(trend.earlier)} from before ${trend.earlier === 1 ? "is" : "are"} not included.` : ""}`);
  if (trend.retained >= 4900) notes.push("Only the latest 5,000 results are kept. Older ones were dropped.");
  return notes;
}

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const dayAndClock = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
export const fullTime = (at: number) => new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeStyle: "medium" }).format(at);
export function shortTime(at: number, now = Date.now()): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes >= 0 && minutes < 1) return "just now";
  if (minutes > 0 && minutes < 60) return `${minutes} min ago`;
  return new Date(at).toDateString() === new Date(now).toDateString() ? `today at ${clock.format(at)}` : dayAndClock.format(at);
}

export const runStatusWords = ({ status, notFinished }: Pick<StandingRun, "status" | "notFinished">) =>
  status === "pass" ? "Passed" : status === "fail" ? "Failed" : notFinished ? "Not finished" : "Could not check";

/** Stands for a part that was compared but may hold a private value. */
export const HIDDEN = "{…}";
export const readable = (text: string) => text.replaceAll(HIDDEN, "…").replace(/\{(number|uuid|hex|time)\}/g, (_, kind: string) => kind === "number" || kind === "time" ? `[${kind}]` : "[ID]");
/** Agent and step names arrive whole or hidden as a whole, so braces in one belong to the name. */
export const readableName = (value: string) => value === HIDDEN ? "Hidden name" : value;
export const PATTERN_STATES = { open: "Open", returned: "Came back", resolved: "Fixed" } as const;
export function patternTitle(pattern: FailurePattern): string {
  if (pattern.check) return pattern.check.problem ?? `Live check failed: ${pattern.step}`;
  if (pattern.pattern && pattern.pattern !== HIDDEN) return readable(pattern.pattern);
  const code = [pattern.errorCode, pattern.errorClass].find(value => value && value !== HIDDEN);
  return code ? readable(code) : pattern.httpStatus ? `HTTP ${pattern.httpStatus}` : "Error with a hidden message";
}
export function patternFacts(pattern: FailurePattern): Array<{ label: string; value: string }> {
  const title = patternTitle(pattern);
  return [
    ...(pattern.check?.problem ? [{ label: "Live check", value: pattern.step }] : pattern.check ? [] : [{ label: "Step", value: readableName(pattern.step) }]), { label: "Agent", value: readableName(pattern.agent) },
    ...(pattern.errorClass && readable(pattern.errorClass) !== title ? [{ label: "Error type", value: pattern.errorClass === HIDDEN ? "Hidden name" : readable(pattern.errorClass) }] : []),
    ...(pattern.errorCode && readable(pattern.errorCode) !== title ? [{ label: "Code", value: pattern.errorCode === HIDDEN ? "Hidden name" : readable(pattern.errorCode) }] : []),
    ...(pattern.timeVaries ? [{ label: "Time", value: "differs between runs" }] : []),
    ...(pattern.httpStatus !== null && title !== `HTTP ${pattern.httpStatus}` ? [{ label: "HTTP status", value: String(pattern.httpStatus) }] : []),
  ];
}
/** Explains the marks in the text of a pattern, or null when it has none. */
export function patternMarks({ agent, step, errorClass, errorCode, pattern }: FailurePattern): string | null {
  const hidden = [agent, step, errorClass, errorCode, pattern].some(value => value?.includes(HIDDEN)), numbers = pattern?.includes("{number}");
  if (!hidden && !numbers) return null;
  return `${hidden && numbers ? "“…” and [number] stand" : hidden ? "“…” stands" : "[number] stands"} for text that may be private. It is the same in all of these runs, and you can read it inside each one.`;
}
