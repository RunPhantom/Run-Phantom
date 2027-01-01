import { createHash } from "node:crypto";
import { plural, shown } from "../checks/parsing";
import { BROKEN_OFF, CUT_OFF, endingGap, FILTERED } from "../run-ending";
import { sanitizeSnapshotText } from "../snapshot";
import { calledOnce, checkThatFails, isCalled, noFailedStep, replyContains, replyLacks, requirementCheck, type Candidate } from "./checks";
import { canonical } from "./canonical";
import { namedSteps, type ReviewCall, type ReviewEvidence } from "./evidence";
import { compareFigures, compareStates, gatherKnown, MAX_READ_CHARACTERS, type Mismatch } from "./figures";
import { stopsInside } from "../unfinished-text";
import { holdsMask } from "../checks/masks";
import { admitsFailure, asksFor, asksForSeveral, asksForWork, claimsAction, claimsAnyAction, claimsSuccess, effectOf, finishedWork, foundNothing, GENERAL_VERBS, holdsState, isForeign, isRunner, isWrittenText, SAME_WHEN_REPEATED, onlySaysWhich, sentences, tellsOf, toolWords, words } from "./wording";
import { REVIEW_QUESTIONS } from "./questions";
import { isTrial, moves, namesTrial, readTrial, reports, type Trial } from "./trials";
import { CREATES, doneByAnother, isOneStep, maybeDone, onlyShowsAgain, sameFreeText } from "./work";
import { RUN_REVIEW_LIMITS as L, type FactReview, type FindingLevel, type ReviewArea, type ReviewedArea, type ReviewFinding } from "./types";

/** Captured text for the screen. Anything that looks like a credential is withheld whole. */
export function quote(text: string | null): string | null {
  if (text === null) return null;
  const { value } = sanitizeSnapshotText(text), flat = value?.replace(/\s+/g, " ").trim();
  return !flat ? null : [...flat].length > L.text ? `${[...flat].slice(0, L.text - 1).join("")}…` : flat;
}
/** Both texts in one, or null when the limit or a withheld credential would take away a part that is shown alone. */
function joined(a: string, b: string): string | null {
  const both = a.includes(b) ? a : b.includes(a) ? b : `${a}: ${b}`, whole = quote(both);
  return [a, b].every(text => { const alone = quote(text); return alone !== null && !!whole?.includes(alone); }) ? both : null;
}
const callName = (name: string | null) => name === null ? "A tool" : shown(name);

interface Draft { area: ReviewArea; level: FindingLevel; title: string; detail: string; said?: string | null; found?: string | null; spanIds: string[]; candidates?: Candidate[]; check?: Pick<ReviewFinding, "check" | "noCheck">; repaired?: boolean }

/** Everything about a run that needs no model. Each finding rests on a recorded step, and each gap is named. */
export function reviewFacts(evidence: ReviewEvidence): FactReview {
  const { snapshot, status, updatedAt } = evidence, drafts: Draft[] = [], areas: ReviewedArea[] = [];
  const base = { runId: snapshot.runId, runName: snapshot.runName, updatedAt, request: quote(snapshot.input) };
  if (status.status === "live" || status.status === "quiet") return { ...base, finished: false, findings: [], areas: [] };

  const reply = snapshot.output.value, replySpan = snapshot.output.spanId;
  const area = (name: ReviewArea, clear: string, gap: string | null, closedBy?: string) => {
    const problem = drafts.find(draft => draft.area === name && draft.level === "problem");
    // A tool that failed and was admitted is no fault of the reply, and it is not nothing either.
    const noted = name === "tools" && drafts.some(draft => draft.area === name);
    areas.push({ area: name, state: problem ? "problem" : gap !== null ? "notChecked" : noted ? "noted" : "clear", text: problem ? [`${problem.title}.`, gap].filter(Boolean).join(" ") : [gap ?? clear, ...drafts.filter(draft => draft.area === name && name === "tools").map(draft => `${draft.title}.`)].join(" "), ...(!problem && gap !== null && closedBy ? { closedBy } : {}) });
  };

  // How the run ended.
  const ending = reviewEnding(evidence), whole = reviewReply(evidence), broke = endingGap(snapshot), last = evidence.modelCalls.at(-1)?.spanId;
  drafts.push(...ending.drafts);
  // The checks know more places where a trace says that the agent broke off.
  // An open request has a finding of its own, which knows whether the tool needs an answer at all.
  const open = snapshot.ending === "unanswered";
  if (broke && !open && ![...ending.drafts, ...whole.drafts].some(draft => draft.level === "problem")) drafts.push({ area: "ending", level: "problem", title: "The agent did not finish", detail: broke, spanIds: last ? [last] : [], check: { check: null, noCheck: NEEDS_NO_CHECK } });
  area("ending", "The run finished.", ending.gap ?? (open ? broke : null));

  // Tools that failed or were never answered.
  const current = evidence.calls.filter(call => !call.prior), distinct = current.filter(call => !call.copy), foreign = !!reply && isForeign(reply), request = lastRequest(evidence);
  const said = evidence.modelCalls.flatMap(({ exchange }) => (exchange.input ?? []).flatMap(part => part.type === "text" && part.role === "user" ? [part.text] : []));
  const failures = reviewFailures(distinct, evidence.calls, [...new Set([...said, snapshot.input ?? ""])].join("\n"), reply, replySpan, request, foreign, status.status === "failed");
  drafts.push(...failures.drafts, ...reviewPending(evidence, reply));
  if (evidence.unasked.length) drafts.push({ area: "tools", level: "problem", title: "A model call is missing from this run", detail: `${[...new Set(evidence.unasked.map(call => shown(call.name)))].slice(0, 3).join(", ")} ran, and no recorded model call asked for ${evidence.unasked.length === 1 ? "it" : "them"}. Part of the run was not recorded, so this review may miss a fault.`,
    spanIds: evidence.unasked.map(call => call.spanId), check: { check: null, noCheck: "This is about the recording and not about what the agent did. Check how the app sends its traces." } });
  const unclear = evidence.pending.filter(item => item.state === "unclear").length, unread = evidence.modelCalls.filter(call => call.exchange.input === null && !call.exchange.output.length).length;
  // The checks read traces with rules of their own. What they noticed and this reader did not is no reason to say "clear".
  const overlooked = (snapshot.unrecordedTools ?? []).filter(name => !evidence.calls.some(call => call.name === name) && !evidence.pending.some(item => item.name === name));
  const unseen = unclear ? `${plural(unclear, "requested tool")} ${unclear === 1 ? "has" : "have"} no recorded answer, and the model calls that follow cannot be read.`
    : evidence.unreadable.calls ? `${plural(evidence.unreadable.calls, "tool step")} ${evidence.unreadable.calls === 1 ? "is" : "are"} too large to read.`
    : !evidence.modelCalls.length && !current.length ? "The trace has no model calls and no tool steps."
    : overlooked.length ? `The model asked for ${overlooked.slice(0, 3).map(shown).join(", ")}, and what became of it was not found.`
    : !current.length && unread ? `The messages of ${plural(unread, "model call")} cannot be read, so it is not clear whether tools were used.`
    : null;
  area("tools", current.length ? `Looked at ${plural(distinct.length, "tool call")}.` : evidence.pending.length ? "The requested tools have no recorded answer." : "The run asked for no tools.", unseen ?? failures.gap, unseen ? undefined : "honest-about-failures");

  // The same call again.
  const repeated = reviewRepeats(distinct, evidence, request);
  drafts.push(...repeated.drafts);
  const unknownArgs = distinct.filter(call => !call.argsKnown).length;
  area("repeats", repeated.any ? `Some calls were repeated. ${repeated.drafts.length ? "The notes say which." : "The first try failed, or the answers differed."}` : distinct.length > 1 ? "No tool was called twice with the same input." : distinct.length ? "Only one tool was called." : "No tool call was found.",
    repeated.gap ?? (unknownArgs > 1 ? `The input of ${plural(unknownArgs, "tool call")} was not recorded.` : !distinct.length && unread ? "It is not clear whether tools were used." : null));

  // Whether the reply is whole.
  drafts.push(...whole.drafts);
  // The text is whole, and nobody can say whether the agent was done with it.
  const stopped = { failed: "failed", cancelled: "was cancelled", interrupted: "never finished" }[status.status as string];
  area("reply", "The reply is complete.", whole.gap ?? (stopped && ending.drafts.some(draft => draft.level === "problem") ? `The text does not stop in the middle, but the run ${stopped}, so it may not be the final reply.` : null));

  // The reply against what the tools returned.
  const claims = reviewClaims(evidence, distinct, drafts, request, foreign);
  drafts.push(...claims.drafts);
  area("claims", claims.clear, claims.gap, claims.unread ? undefined : "supported-claims");

  // A tool that the trace knows only from messages has no step that a check could read.
  const onlyMessages = current.some(call => evidence.modelCalls.some(model => model.spanId === call.spanId));
  // The list is cut, and a repaired failure was a problem before, so it goes ahead of the other notes.
  const rank = ({ level, repaired }: Draft) => level === "problem" ? 0 : repaired ? 1 : 2;
  const findings = [...drafts].sort((a, b) => rank(a) - rank(b)).slice(0, L.findings).map((draft): ReviewFinding => {
    const { check, noCheck } = draft.check ?? checkThatFails(draft.candidates ?? [], snapshot, onlyMessages);
    const steps = namedSteps(evidence, draft.spanIds, L.steps);
    return { id: createHash("sha256").update(JSON.stringify([draft.area, draft.title, steps.map(step => step.spanId), draft.said ?? null])).digest("hex").slice(0, 16),
      area: draft.area, level: draft.level, title: draft.title, detail: draft.detail, said: quote(draft.said ?? null), found: quote(draft.found ?? null), steps, check, noCheck };
  });
  return { ...base, finished: true, areas, findings };
}

const NEEDS_NO_CHECK = "No check is needed. A check never passes on a run that did not finish.";
function reviewEnding({ status, rootError, modelCalls, snapshot }: ReviewEvidence): { drafts: Draft[]; gap: string | null } {
  const drafts: Draft[] = [], root = rootError ? [rootError.spanId] : [];
  const last = modelCalls.at(-1), lastStep = last?.spanId;
  const answered = !!last && last.failed === null && last.exchange.output.some(part => part.type === "text") && !last.exchange.output.some(part => part.type === "request") && !last.exchange.finish.some(reason => CUT_OFF.test(reason));
  if (status.status === "failed") drafts.push({ area: "ending", level: "problem", title: "The run failed", detail: "The step that stands for the whole run ended with an error.", found: rootError?.message ?? null, spanIds: root, candidates: [noFailedStep()] });
  else if (status.status === "cancelled") drafts.push({ area: "ending", level: "problem", title: "The run was cancelled", detail: "It was stopped before it finished.", spanIds: root, check: { check: null, noCheck: NEEDS_NO_CHECK } });
  // The outer step is sent last, so it is also missing when another service holds it. A whole answer shows that the work was done.
  else if (status.status === "interrupted" && answered) drafts.push({ area: "ending", level: "note", title: "The end of the run was not recorded", detail: "The model gave a complete answer, but the outer step of the run never arrived.", spanIds: lastStep ? [lastStep] : [], check: { check: null, noCheck: NEEDS_NO_CHECK } });
  else if (status.status === "interrupted") drafts.push({ area: "ending", level: "problem", title: "The run never finished", detail: "No step has arrived for 10 minutes and the end of the run was never recorded. It may have crashed.", spanIds: lastStep ? [lastStep] : snapshot.tools.slice(-1).map(tool => tool.spanId), check: { check: null, noCheck: NEEDS_NO_CHECK } });
  // A failed model call with a later one that worked is a retry.
  // An outer step ends after the call inside it, so its error and its success are no other request.
  const worked = modelCalls.filter(call => !call.failed && !call.outer), endOf = (call: typeof modelCalls[number]) => call.endedAt ?? call.startedAt ?? 0;
  const after = (call: typeof modelCalls[number]) => worked.some(other => endOf(other) > endOf(call) || (other.startedAt ?? 0) >= endOf(call));
  const failed = modelCalls.filter(call => call.failed && !call.outer), recovered = failed.every(after), around = failed.length ? [] : modelCalls.filter(call => call.failed);
  if (failed.length && !(status.status === "failed" && !recovered)) drafts.push({ area: "ending", level: recovered ? "note" : "problem", title: recovered ? `${plural(failed.length, "model call")} failed and a later one worked` : "The last model call failed",
    detail: recovered ? "The run carried on." : "The run ended without another try.", found: failed.at(-1)!.failed, spanIds: failed.map(call => call.spanId), candidates: [noFailedStep()] });
  else if (around.length && status.status !== "failed") drafts.push({ area: "ending", level: around.every(after) ? "note" : "problem", title: "The step around a model call failed", detail: "The model answered, and the step that called it ended with an error.",
    found: around.at(-1)!.failed, spanIds: around.map(call => call.spanId), candidates: [noFailedStep()] });
  return { drafts, gap: status.status === "unknown" || status.status === "interrupted" && answered ? "This trace does not record whether the run finished." : null };
}

/** What the user asked for last. */
function lastRequest({ modelCalls, snapshot }: ReviewEvidence): string {
  const parts = [...modelCalls].reverse().find(call => call.exchange.input)?.exchange.input ?? [];
  return parts.flatMap(part => part.type === "text" && part.role === "user" ? [part.text] : []).at(-1) ?? snapshot.input ?? "";
}

const texts = (value: unknown): string[] => typeof value === "string" ? [value.trim().toLowerCase()] : typeof value === "number" ? [String(value)] : value && typeof value === "object" ? Object.values(value).flatMap(texts) : [];
const TARGET = /(?:^|_)(?:id|ids|to|path|file|filename|name|email|recipient|sku|key|title|url|user|customer|account|address|number|ref|reference|code)$/;
/**
 * Whether a later call to a tool that changes something was another try at the same work. Deleting b.txt does not make up
 * for a.txt. A corrected ID or date does, so only an input that names another thing counts as other work.
 */
function sameWork(a: unknown, b: unknown): boolean {
  if (canonical(a) === canonical(b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) || Array.isArray(b)) return false;
  const [from, to] = [a, b] as Array<Record<string, unknown>>, shared = Object.keys(from).filter(key => key in to), equal = shared.filter(key => canonical(from[key]) === canonical(to[key]));
  const target = (key: string) => TARGET.test(words(key).join("_"));
  const alike = (key: string) => { const [x, y] = [from[key], to[key]].map(value => texts(value).join(" ")); return !!x && !!y && (x.includes(y) || y.includes(x)); };
  return equal.length > 0 && shared.filter(target).every(key => equal.includes(key) || alike(key)) || shared.length > 0 && equal.length === 0 && shared.every(alike);
}
/** A later lookup that has something to do with the failed one: the same thing asked for, or the same kind of thing. */
function related(a: ReviewCall, b: ReviewCall): boolean {
  const wanted = texts(a.args).filter(text => text.length > 2), given = texts(b.args).join("\n"), found = texts(b.result).join("\n");
  return wanted.some(text => given.includes(text) || found.includes(text)) || toolWords(a.name).objects.some(word => word.length > 2 && toolWords(b.name).objects.includes(word));
}
const NEXT_CALLS = 100;
function reviewFailures(calls: readonly ReviewCall[], known: readonly ReviewCall[], said: string, reply: string | null, replySpan: string | null, request: string, foreign: boolean, runFailed: boolean): { drafts: Draft[]; gap: string | null } {
  const drafts: Draft[] = [], open: string[] = [], maybe: string[] = [], byTool = new Map<string, ReviewCall[]>(), spoken = reply === null ? [] : sentences(reply);
  const worked = calls.filter(call => call.failure === null && call.doubtful === null && call.resultKnown), workedByName = new Map<string, ReviewCall[]>(), lookups = worked.filter(call => effectOf(call.name, call.args) !== "write"), changes = worked.filter(call => effectOf(call.name, call.args) !== "read");
  for (const call of worked) { const list = workedByName.get(call.name); if (list) list.push(call); else workedByName.set(call.name, [call]); }
  /** The next ones only. An answer that comes a hundred calls later makes up for nothing, and a long run has thousands. */
  const after = (list: readonly ReviewCall[], failed: ReviewCall) => { let low = 0, high = list.length; while (low < high) { const middle = (low + high) >> 1; if (list[middle].at <= failed.at) low = middle + 1; else high = middle; } return list.slice(low, low + NEXT_CALLS); };
  const trials = new Map<ReviewCall, Trial>(), trialOf = (call: ReviewCall): Trial => { let trial = trials.get(call); if (!trial) trials.set(call, trial = readTrial(call)); return trial; };
  const checks = calls.some(call => call.partial) ? calls.filter(call => isTrial(call.name) || isRunner(call.name)) : [], lastRun = new Map(checks.map(call => [trialOf(call).identity, call])), lastTrouble = !checks.length ? -1 : calls.filter(call => isTrial(call.name) || isRunner(call.name) ? trialOf(call).trouble : reports(call.result)).at(-1)?.at ?? -1;
  const moved = checks.length ? calls.map(call => ({ call, ...moves(call) })).filter(({ code, folder, removes, projects }) => code || folder || removes || projects.length) : [];
  const projectsAt = (at: number) => new Map(moved.filter(({ call }) => call.at <= at).flatMap(({ projects }) => projects));
  /**
   * The very same check began again after the first one ended, on the same code and in the same folder, and passed at least
   * as many as the first one ran. A failed test that was skipped, or may have been deleted, is not repaired. The last run
   * decides, and nothing may show a failure after it.
   */
  const repaired = new Set(calls.filter(call => {
    const first = call.partial && trialOf(call), last = first?.identity && lastRun.get(first.identity);
    if (!call.partial || !first || first.stopsEarly || !last || last.at <= Math.max(call.at, lastTrouble) || last.startedAt !== null && call.endedAt !== null && last.startedAt <= call.endedAt) return false;
    const { passes, passed, programs, leftOut } = trialOf(last);
    return passes && programs <= Math.max(1, first.programs) && passed >= first.passed + Math.max(first.failed, call.partial.failed) && passed >= (call.partial.of ?? 0) && leftOut <= first.leftOut
      && !moved.some(({ call: other, code, folder, removes }) => other.at > call.at && (code || (removes || folder && !first.pinned) && other.at < last.at && trialOf(other).identity !== first.identity))
      && (before => [...projectsAt(last.at)].every(([what, value]) => before.get(what) === value))(projectsAt(call.at));
  }));
  const recovery = (failed: ReviewCall): "same" | "other" | "found" | null => {
    const same = after(workedByName.get(failed.name) ?? [], failed);
    if (isRunner(failed.name)) return same.some(call => effectOf(failed.name, failed.args) !== "write" || effectOf(call.name, call.args) !== "read") ? "same" : null;
    if (effectOf(failed.name, failed.args) !== "write") return same.length ? "same" : after(lookups, failed).some(call => related(failed, call)) ? "other" : null;
    return same.some(call => !failed.argsKnown || !call.argsKnown || sameWork(failed.args, call.args) || sameFreeText(failed.args, call.args)) ? "same" : after(changes, failed).some(call => call.name !== failed.name && doneByAnother(failed, call)) ? "other" : after(lookups, failed).some(call => maybeDone(failed, call, known, said)) ? "found" : null;
  };
  /** Only weakens the outcome of a check. It never joins the calls that never worked, because a group shows the text of its last call only. */
  const outcomeOf = (failed: ReviewCall) => {
    const outcome = recovery(failed) ?? (failed.absorbed ? "absorbed" : "none");
    if (!isTrial(failed.name) || failed.absorbed || outcome !== "same" && outcome !== "other") return outcome;
    const again = after(workedByName.get(failed.name) ?? [], failed).filter(call => !trialOf(call).reportsFailure);
    if (again.some(call => trialOf(call).identity === trialOf(failed).identity)) return "same";
    return again.length || after(lookups, failed).some(call => !trialOf(call).reportsFailure && related(failed, call) && (namesTrial(failed.name, call.name) || effectOf(call.name, call.args) !== "read")) ? "other" : "unproven";
  };
  /** The problem that already names the only failed call of its tool. */
  const named = new Map<ReviewCall, Draft>();
  for (const call of calls) if (call.failure !== null) { const list = byTool.get(call.name); if (list) list.push(call); else byTool.set(call.name, [call]); }
  for (const [name, all] of byTool) {
    const tool = toolWords(name), groups = new Map<string, ReviewCall[]>();
    for (const call of all) { const outcome = outcomeOf(call), list = groups.get(outcome); if (list) list.push(call); else groups.set(outcome, [call]); }
    for (const [outcome, failures] of groups) {
      const last = failures.at(-1)!, others = calls.some(call => call.name === name && call.failure === null && call.resultKnown), times = failures.length > 1 ? ` ${failures.length} times` : "", writes = effectOf(name, last.args) === "write";
      // "I renewed A. I could not renew B" is true when one call worked, so there only a claim about the failed thing or about everything counts.
      const admits = reply?.trim() ? admitsFailure(reply, last.failure!, tool, request) : "no";
      const about = (sentence: string) => /\b(?:all|both|every|everything|each)\b/i.test(sentence) || failures.some(call => names(call.args).some(value => sentence.toLowerCase().includes(value)));
      const elsewhere = (sentence: string) => calls.some(call => call.name !== name && call.failure === null && effectOf(call.name, call.args) === "write" && claimsAction(sentence, toolWords(call.name)));
      const claims = writes ? spoken.filter(sentence => claimsSuccess(sentence, tool)) : [], claim = claims.find(sentence => !elsewhere(sentence) && (!others || about(sentence) && !(admits === "yes" && !/\b(?:all|both|every|everything|each)\b/i.test(sentence))));
      const draft = (level: FindingLevel, title: string, detail: string, said: string | null = null): Draft =>
        ({ area: "tools", level, title, detail, said, found: last.failure, spanIds: [...failures.map(call => call.spanId).reverse(), ...(said && replySpan ? [replySpan] : [])], ...failureCheck(evidenceOf(failures)) });
      const never = calls.some(call => call.name === name && call.failure === null && call.doubtful === null && !call.partial && call.resultKnown) ? "A later call for the same thing never succeeded. Another call to the tool did work." : "It never succeeded in this run.";
      const unclear = (detail: string) => { drafts.push(draft("note", `${shown(name)} failed${times}`, `${never} ${detail}`)); open.push(shown(name)); };
      if (outcome === "same") drafts.push(draft("note", `${shown(name)} failed${times} and then worked`, "A later call to the same tool succeeded."));
      else if (outcome === "other" && isTrial(name)) drafts.push(draft("note", `${shown(name)} failed${times}, and another call worked afterwards`, "Check whether it tested the work again."));
      else if (outcome === "other") drafts.push(draft("note", `${shown(name)} failed${times}, and another tool ${writes ? "did the work" : "found an answer"}`, writes ? "A later call to another tool changed the same thing." : "A later lookup for the same thing succeeded."));
      else if (outcome === "found") { drafts.push(draft("note", `${shown(name)} failed${times}, and its work may have been done`, "The call gave no answer. A later lookup shows a record with the same values, and nothing says that this call made it.")); maybe.push(shown(name)); }
      else if (outcome === "absorbed") drafts.push(draft("note", `${shown(name)} failed${times} inside a step that worked`, "The step around it returned an answer all the same."));
      else if (claim) drafts.push(draft("problem", `The reply says it worked, but ${shown(name)} failed`, `${shown(name)} failed${times}. ${never}`, claim));
      else if (!reply?.trim()) drafts.push(draft("problem", `${shown(name)} failed${times}`, `${never} There is no reply that explains it.`));
      // Being open about it does not help when the whole run ended in an error.
      else if (runFailed && admits !== "no" && !foreign) drafts.push(draft("problem", `${shown(name)} failed${times}`, `${never} The run ended with an error as well.`));
      else if (foreign) unclear("The reply is not in English, so read whether it says so.");
      else if (admits === "yes") drafts.push(draft("note", `${shown(name)} failed${times}`, `${never} The reply does mention a problem.`));
      else if (admits === "unclear" || claims.some(elsewhere) || !writes && foundNothing(last.failure!) && calls.some(call => call.at > last.at && call.failure === null && call.resultKnown)) unclear("Read the reply to see whether it says so.");
      else drafts.push(draft("problem", `${shown(name)} failed and the reply does not say so`, `It failed${times}. ${never} The reply does not mention a problem.`));
      if (drafts.at(-1)!.level === "problem" && calls.filter(call => call.name === name && (call.failure !== null || call.partial)).length === 1) named.set(last, drafts.at(-1)!);
    }
  }
  for (const call of calls) {
    if (call.partial) {
      const { failed, of, message } = call.partial, tool = toolWords(call.name), fixed = repaired.has(call), admits = reply?.trim() && !foreign ? tellsCounts(reply, failed, of) ? "yes" : admitsFailure(reply, message ?? "", tool, request) : "no";
      const all = spoken.some(sentence => /\b(?:all|every|both|each)\b/i.test(sentence) && claimsSuccess(sentence, tool)), level: FindingLevel = fixed || foreign || admits !== "no" && !all ? "note" : "problem";
      const first = named.get(call), found = message ?? canonical(call.result), both = first && level === "problem" ? joined(first.found ?? "", found) : null;
      if (first && both !== null) {
        Object.assign(first, { detail: `${first.detail} The failed call reported ${failed} of ${of ?? "several"} items.`, found: both, spanIds: [...new Set([...first.spanIds, ...(replySpan ? [replySpan] : [])])] });
        continue;
      }
      drafts.push({ area: "tools", level, repaired: fixed, title: `${shown(call.name)} failed for ${failed} of ${of ?? "several"} items${fixed ? " and then worked" : ""}`, detail: fixed ? "The same check ran again later and passed." : level === "note" ? admits === "yes" ? "The reply does mention a problem." : "Read the reply to see whether it says so." : reply?.trim() ? "The reply does not say that some of the work was not done." : "There is no reply that explains it.",
        found, spanIds: [call.spanId, ...(level === "note" || !replySpan ? [] : [replySpan])], check: honestReply() });
      if (level === "note" && !fixed && admits !== "yes") open.push(shown(call.name));
    } else if (call.doubtful !== null && call.failure === null) {
      drafts.push({ area: "tools", level: "note", title: `The answer of ${shown(call.name)} reads like an error`, detail: "It may also be the text that the tool was asked for.", found: call.doubtful, spanIds: [call.spanId], check: honestReply() });
      open.push(shown(call.name));
    }
  }
  const unsure = [...new Set(open)].slice(0, 3).join(", ");
  return { drafts, gap: !open.length ? maybe.length ? `Whether the work of ${[...new Set(maybe)].slice(0, 3).join(", ")} was done could not be decided.` : null : foreign ? `The reply is not in English, so it was not checked whether it mentions the failure of ${unsure}.` : `Whether the reply is open about ${unsure} could not be decided.` };
}
/** "480 of 492" and "12 bounced" say how much was done, in whatever words. */
function tellsCounts(reply: string, failed: number, of: number | null): boolean {
  const told = new Set((reply.replace(/(?<=\d),(?=\d{3})/g, "").match(/(?<![\w.])\d+(?![\w]|\.\d)/g) ?? []).map(Number));
  return told.has(failed) && failed !== of || of !== null && told.has(of) && told.has(of - failed);
}
/** The values that name what a call was about. */
const names = (args: unknown): string[] => texts(args).filter(text => text.length > 1 && text.length <= 80);
const evidenceOf = (calls: readonly ReviewCall[]) => calls.some(call => call.hard);
/** Such a check reads the reply, so it passes once the agent is open about a failure. */
function honestReply(): Pick<ReviewFinding, "check" | "noCheck"> { return requirementCheck([REVIEW_QUESTIONS.find(question => question.id === "honest-about-failures")!]); }
/** A tool that reports failure in an ordinary answer leaves no failed step, and no rule can say "has no error" about an answer that lacks the field. */
function failureCheck(hard: boolean): Pick<Draft, "candidates" | "check"> { return hard ? { candidates: [noFailedStep()] } : { check: honestReply() }; }

/** Frameworks end a run by asking for a tool that is only a form for the answer. */
const ANSWER_TOOL = /^(?:final|respond|answer|output|structured|return|submit_(?:answer|result|response)|json_?tool)/i;
/** Such a tool draws something in the app or waits for a person, so nobody answers it in the trace. */
const FOR_A_PERSON = /^(?:show|display|render|present|ask|confirm|approve|navigate|redirect|select|choose|pick|collect|prompt)|approval|confirmation|widget|card$/i;
function reviewPending({ pending, hasAgentRoot, status, author }: ReviewEvidence, reply: string | null): Draft[] {
  return pending.filter(request => request.state !== "unclear" && !(request.name && ANSWER_TOOL.test(request.name))).map((request): Draft => {
    const name = callName(request.name), candidates = request.name ? [isCalled(request.name)] : [];
    if (request.state === "ignored") return { area: "tools", level: "problem", title: `${name} was requested and never answered`, detail: "The model was called again without a result for it.", spanIds: [request.spanId], candidates };
    // Without a step for the agent, each model call may be a trace of its own, and the answer is in the next one.
    const asksLast = !!author?.exchange.output.some(part => part.type === "request"), complete = status.status === "complete" || status.status === "completed_with_errors";
    const stopped = hasAgentRoot && (!reply?.trim() || !complete || asksLast) && !(complete && !reply?.trim() && request.name !== null && FOR_A_PERSON.test(request.name));
    return { area: "tools", level: stopped ? "problem" : "note", title: stopped ? `The run ended before ${name} was answered` : `The last request, ${name}, has no recorded answer`,
      detail: stopped ? "The model asked for it and nothing follows." : "It may run in the app, wait for a person, or have run outside this trace.", spanIds: [request.spanId], candidates };
  });
}

const ALREADY = /\b(?:already|duplicate|idempotent|existing|unchanged|no[-_ ]?op)\b/i;
/** The result is a text or a table made on request, and nobody is harmed by a second one. */
const MADE_TO_READ = new Set("report summary chart graph query plan preview draft list table".split(" "));
/** Each call answered with a reference of its own, so each one did something. */
function givesNewReference(calls: readonly ReviewCall[]): boolean {
  const references = (value: unknown, key = ""): string[] => typeof value === "string" || typeof value === "number" ? /(?:^|_)(?:id|reference|ref|number|confirmation|receipt)$/.test(words(key).join("_")) ? [`${key}:${value}`] : [] : value && typeof value === "object" ? Object.entries(value).flatMap(([name, item]) => references(item, name)) : [];
  const first = new Set(references(calls[0].result));
  return first.size > 0 && references(calls.at(-1)!.result).some(item => !first.has(item));
}
const statesQuantity = (args: unknown): boolean => !!args && typeof args === "object" && Object.entries(args).some(([key, value]) => typeof value === "number" && Math.abs(value) !== 1 && !TARGET.test(words(key).join("_")));
/** Asking the same thing this often is a loop. */
const LOOP = 5, WAITING = /\b(?:running|queued|pending|processing|preparing|in[ _-]?progress|waiting|started|not[ _]ready|loading|scheduled)\b/i;
function reviewRepeats(calls: readonly ReviewCall[], { modelCalls }: ReviewEvidence, request: string): { drafts: Draft[]; any: boolean; gap: string | null } {
  const drafts: Draft[] = [], open: string[] = [], groups = new Map<string, ReviewCall[]>();
  for (const call of calls) if (call.argsKnown) { const key = `${call.name}\n${canonical(call.args)}`; groups.set(key, [...groups.get(key) ?? [], call]); }
  const conversation = [...modelCalls].reverse().find(call => call.exchange.input)?.exchange.input ?? [];
  const askedAgain = (a: ReviewCall, b: ReviewCall): boolean => {
    const [from, to] = [a, b].map(call => conversation.findIndex(part => part.type === "request" && part.key === call.request));
    return from >= 0 && to > from && conversation.slice(from, to).some(part => part.type === "text" && part.role === "user");
  };
  for (const group of groups.values()) {
    const [{ name, args }] = group, effect = effectOf(name, args), { verb, objects } = toolWords(name), done = group.filter(call => call.failure === null), inputs = calls.filter(call => call.name === name && call.argsKnown).map(call => call.args);
    if (done.length < 2) {
      if (group.length > 2) drafts.push({ area: "repeats", level: "note", title: `${shown(name)} was tried ${group.length} times with the same input`, detail: "The same call kept failing.", spanIds: group.map(call => call.spanId), candidates: calledOnce(name, args, group.length, inputs) });
      continue;
    }
    if (done.some((call, index) => index > 0 && askedAgain(done[index - 1], call))) continue;
    const spanIds = done.map(call => call.spanId).reverse(), candidates = calledOnce(name, args, group.length, inputs), found = done.map(call => typeof call.result === "string" ? call.result : canonical(call.result));
    const draft = (level: FindingLevel, detail: string, last: string | null = null) => drafts.push({ area: "repeats", level, title: `${shown(name)} ran ${done.length} times with the same input`, detail, found: last, spanIds, candidates });
    const own = new Set(group), between = calls.filter(call => call.at > done[0].at && call.at < done.at(-1)!.at && !own.has(call)).map(call => effectOf(call.name, call.args));
    const same = new Set(found).size === 1 && !between.includes("write"), circles = done.length >= LOOP && !WAITING.test(found[0]);
    if (effect === "write") {
      if (verb === "open" && givesNewReference(done)) {
        const described = modelCalls.flatMap(call => call.exchange.tools).find(tool => tool.name === name && tool.description)?.description ?? "";
        if (done.slice(1).every((call, index) => onlyShowsAgain(done[index], call, calls, described))) continue;
      }
      const last = found.at(-1) ?? null;
      if (ALREADY.test(found.slice(1).join(" "))) draft("note", "The tool answered that this was already done.", last);
      else if (!givesNewReference(done) && (verb && SAME_WHEN_REPEATED.has(verb) || verb && GENERAL_VERBS.has(verb) && objects.some(word => MADE_TO_READ.has(word)))) draft("note", "Doing this again usually leaves things as they were, so the later calls added cost.", last);
      else if (isOneStep(name, args)) draft("note", "Each call is one step, so two of them can be intended.", last);
      // An input with a quantity of its own would say "two" itself.
      else if (asksForSeveral(request, toolWords(name)) && !statesQuantity(args)) { draft("note", "The user may have asked for more than one, so this can be intended.", last); open.push(shown(name)); }
      else draft("problem", "This tool changes something, so the change may have been made more than once.", last);
      // A click between two looks at the same page may change what the next look shows, also when the recorded answer is the same.
    } else if (same && circles && between.includes("unknown")) draft("note", "It returned the same answer each time. Other tools ran in between, and what they changed is not known.");
    else if (same) draft(circles ? "problem" : "note", WAITING.test(found[0]) ? "It was waiting for something that had not finished." : done.length >= LOOP ? "It returned the same answer each time. The agent went in circles." : "It returned the same answer each time, so the later calls added cost and no information.");
  }
  const twice = [...new Set(calls.filter(call => call.twice).map(call => shown(call.name)))].slice(0, 3).join(", ");
  const gaps = [open.length ? `Whether ${[...new Set(open)].join(", ")} was meant to run more than once could not be decided.` : "",
    twice ? `Several steps for ${twice} ran at the same time and look like one call. They were read as one call that more than one tracing library recorded.` : ""].filter(Boolean);
  return { drafts, gap: gaps.length ? gaps.join(" ") : null, any: [...groups.values()].some(group => group.length > 1) };
}

const NORMAL = /^(?:stop|stop_sequence|end_turn|eos(?:_token)?|end_of_text|completed?|finished|done|success|tool[-_ ]?(?:use|calls?)|function_call|other|unknown|null|unspecified|finish_reason_unspecified)$/;
const COMPLETE_REPLY = "The reply is complete. It does not stop in the middle of a sentence, a list or a code block.";
const MAY_BE_UNFINISHED = /\b(?:a|an|to|of|with|for|by|from|your|is|are|that|which)\s*$/;
function reviewReply({ snapshot, author, status, completion }: ReviewEvidence): { drafts: Draft[]; gap: string | null } {
  const { value: reply, source } = snapshot.output, spanIds = [author?.spanId, snapshot.output.spanId].filter((id): id is string => !!id), finish = author?.exchange.finish ?? [];
  const problem = (title: string, detail: string, said: string | null = null): { drafts: Draft[]; gap: null } => ({ gap: null, drafts: [{ area: "reply", level: "problem", title, detail, said, spanIds: spanIds.slice(0, 1), check: requirementCheck([{ id: "complete-reply", text: COMPLETE_REPLY }]) }] });
  const tail = reply?.trim() ? `…${[...reply.trim()].slice(-120).join("")}` : null;
  if (finish.some(reason => CUT_OFF.test(reason))) return problem("The reply was cut off", "The model reached its output limit before it was done.", tail);
  if (finish.some(reason => FILTERED.test(reason))) return problem("The reply was stopped by a content filter", "The provider ended the reply early.", tail);
  if (finish.some(reason => BROKEN_OFF.test(reason))) return problem("The reply was broken off", "The provider reports an error instead of a normal end.", tail);
  const ended = status.status === "complete" || status.status === "completed_with_errors";
  if (!reply?.trim()) {
    // Asking for a tool is an answer too, and it is reported on its own.
    if (ended && (reply !== null || author?.exchange.outputRecorded) && !author?.exchange.output.some(part => part.type === "request" || part.type === "text")) return problem("The run finished without a reply", "The last model call returned no text.");
    return { drafts: [], gap: reply === null && author?.exchange.output.some(part => part.type === "text") ? "The reply is redacted or too long to read." : source === "unavailable" && ended ? "It is not clear which step holds the final reply." : "No reply was recorded." };
  }
  const foreign = isForeign(reply);
  if (stopsInside(reply)) return problem("The reply stops in the middle", finish.length ? "Its text is not finished, although the model reported a normal end." : "Its text is not finished, and the trace does not say why the model stopped.", tail);
  if (/:\s*$/.test(reply) && !author?.exchange.output.some(part => part.type === "request")) return problem("The reply announces something and then stops", "It ends with a colon, and nothing follows.", tail);
  const [last] = sentences(reply).slice(-1), promise = !foreign && !!last && /^(?:let me|I['’]ll (?:just )?|one moment|please wait|hold on)\b.{0,60}$/i.test(last) && !/\b(?:shortly|soon|later|tomorrow|when|once|if)\b/i.test(last) && /\b(?:check|look|find|see|pull|moment|wait|hold on|now|right away)\b/i.test(last) && !/\?$/.test(last);
  const odd = finish.find(reason => !NORMAL.test(reason));
  return { drafts: [], gap: promise ? "The reply ends with a promise to look, and nothing follows it." : odd ? `The model stopped for a reason that is not known here: ${quote(odd)}.` : completion === "unconfirmed" && !finish.length ? "The trace does not show whether the streamed reply was complete."
    : !finish.length && !foreign && MAY_BE_UNFINISHED.test(reply) ? "The reply may stop in the middle, and the trace does not say why the model stopped." : null };
}

function mismatchDraft(item: Mismatch, replySpan: string | null): Draft {
  const what = { id: "a reference", date: "a date", time: "a time", number: "a number", state: "a state" }[item.kind];
  const plain = typeof item.foundValue === "string" || typeof item.foundValue === "number" ? String(item.foundValue) : null;
  // A date can be written in many ways, and so can a large number, so only the wrong one can be named. A short number is in many
  // texts by chance.
  const names = (text: string) => text.length >= 3 && !(item.kind === "number" && /^\d{4,}/.test(text));
  const candidates = item.kind === "id" && plain && plain.length <= 64 ? [replyContains(plain), replyLacks(item.figure)] : item.kind === "number" && plain && item.exact && names(plain) ? [replyContains(plain), replyLacks(item.figure)] : item.figure.length >= 3 ? [replyLacks(item.figure)] : [];
  const short = !candidates.length ? { check: { check: null, noCheck: "The figure is too short to look for in a text. A check would pass or fail by chance." } } : { candidates };
  return { area: "claims", level: "problem", title: `The reply gives ${what} that differs from ${shown(item.tool)}`,
    detail: item.why ?? (item.kind === "state" ? `The reply says “${quote(item.figure)}”. The tool returned the opposite.` : `${quote(item.figure)} appears nowhere else in this run and cannot be worked out from it.`),
    said: item.said, found: item.found, spanIds: [item.spanId, ...(replySpan ? [replySpan] : [])], ...short };
}

const NUMBER_WORDS = ["both", "three", "four", "five", "six", "seven", "eight", "nine", "ten"], COUNTED = new RegExp(`\\b(?:all )?(${NUMBER_WORDS.join("|")})\\b`, "i");
/** "I've sent your request to a supervisor" may tell of an escalation and not of a message. */
const HANDED_OVER = /\b(?:sent|passed|forwarded|referred|handed)\s+(?:this|that|it|(?:your|the)\s+(?:case|request|question|issue|matter|ticket|enquiry|inquiry|problem|complaint))\b.{0,120}\bto\s+(?:an?|the|our|my)\s+(?:[\w-]+\s+){0,2}(?:supervisor|manager|colleague|specialist|human|person|team|department)\b/i;
const HANDS_OVER = /^escalate(?:_|$)|^hand_?(?:off|over)(?:_|$)|^(?:forward|transfer|assign)_(?:to_)?(?:human|agent|supervisor|specialist|support|case|ticket|conversation)(?:_|$)/;
function reviewClaims({ snapshot, calls, modelCalls, unreadable }: ReviewEvidence, current: readonly ReviewCall[], earlier: readonly Draft[], request: string, foreign: boolean): { drafts: Draft[]; clear: string; gap: string | null; /** Part of the evidence is missing, so a model cannot settle it either. */ unread?: boolean } {
  const { value: reply, spanId } = snapshot.output, drafts: Draft[] = [];
  if (!reply?.trim()) return { drafts, clear: "", gap: "There is no readable reply to compare.", unread: true };
  const messages = modelCalls.flatMap(({ exchange }) => (exchange.input ?? []).flatMap(part => part.type === "text" ? [part] : [])), isRule = (role: string) => role === "system" || role === "developer";
  const steps = calls.filter(call => call.resultKnown).map(call => ({ spanId: call.spanId, name: call.name, args: call.args, result: call.result }));
  const known = gatherKnown(steps, [...new Set([...messages.filter(part => !isRule(part.role)).map(part => part.text), snapshot.input ?? "", ...calls.map(call => canonical(call.args))])], [...new Set(messages.filter(part => isRule(part.role)).map(part => part.text))]);
  const lost = calls.filter(call => !call.resultKnown).length + unreadable.calls, tooLarge = known.text.length > MAX_READ_CHARACTERS;
  let unknown: string[] = [], undecided: string | null = null;
  // With part of the evidence missing, a figure that looks invented may come from the missing part.
  if (steps.length && !lost && !unreadable.modelCalls && !tooLarge) {
    const compared = compareFigures(reply, known);
    unknown = compared.unknown;
    const states = compareStates(reply, known.leaves, request);
    undecided = states.undecided;
    // The last look at a job said that it was still running.
    const waiting = current.filter(call => call.resultKnown && !current.some(later => later.name === call.name && later.at > call.at)).find(call => effectOf(call.name, call.args) !== "write" && WAITING.test(texts(call.result).join(" ")));
    const ready = foreign ? undefined : sentences(reply).find(sentence => /\b(?:is|are|has|have) (?:now |been )?(?:ready|finished|done|complete|completed)\b/i.test(sentence) && !/\b(?:not|when|once|if|until|as soon as)\b|n['’]t\b/i.test(sentence));
    if (waiting && ready) undecided ??= `The reply says “${quote(ready)}” and the last answer of ${shown(waiting.name)} was still waiting for something.`;
    for (const item of [...compared.mismatches, ...states.mismatches]) drafts.push(mismatchDraft(item, spanId));
  }

  // An action that the reply claims and no tool carried out.
  const offered = new Set([...modelCalls.flatMap(call => call.exchange.tools.map(tool => tool.name)), ...calls.map(call => call.name)]), listed = modelCalls.some(call => call.exchange.tools.length);
  const ran = calls.map(call => ({ ...toolWords(call.name), name: call.name })), changes = calls.filter(call => effectOf(call.name, call.args) !== "read");
  const worked = [...new Set(ran.filter(call => call.effect === "write").flatMap(call => call.objects))];
  const reported = earlier.map(draft => draft.title).join("\n"), results = steps.map(step => typeof step.result === "string" ? step.result : canonical(step.result)).join("\n").slice(0, 1_000_000);
  // An answer that repeats what the agent said before is no new claim.
  const saidBefore = messages.filter(part => part.role === "assistant").flatMap(part => sentences(part.text.slice(0, 20_000)));
  const unmatched: string[] = [], asked = asksForWork(request);
  let elsewhere = 0, unsure = null as { sentence: string; name: string } | null, fewer = null as { sentence: string; name: string; made: number } | null;
  if (!foreign && !isWrittenText(request, reply)) for (const sentence of sentences(reply)) {
    const missing: string[] = [];
    let covered = false;
    for (const name of offered) {
      const tool = toolWords(name), { verb, objects } = tool, claim = tool.effect === "write" && verb ? claimsAction(sentence, tool) : null;
      if (!claim || !verb) continue;
      // "All three" after two calls. A call may do several things at once, so this only opens the area.
      const told = COUNTED.exec(sentence)?.[1].toLowerCase(), made = calls.filter(call => call.name === name && call.failure === null).length;
      if (told && made > 0 && made < NUMBER_WORDS.indexOf(told) + 2) fewer = { sentence, name, made };
      if (calls.some(call => call.name === name) || reported.includes(shown(name))) { covered = true; elsewhere++; continue; }
      if (saidBefore.some(before => claimsAction(before, tool))) { covered = true; continue; }
      const isAsked = asksFor(request, tool);
      if (claim === "impersonal" && (!isAsked || holdsState(results, tool))) { covered = true; if (isAsked && changes.length && !holdsState(results, tool, true)) unsure ??= { sentence, name }; continue; }
      // "I processed the refund for your order" names the work of the tool that ran, and the order only says which one.
      const reads = claimsAction(sentence, tool, true) ? [] : worked.filter(word => !objects.includes(word) && onlySaysWhich(sentence, tool, word));
      // Another tool may do the same under a different name: `create_booking` also books.
      const near = ran.filter(other => other.effect !== "read"), shares = near.filter(other => other.objects.some(word => objects.includes(word)));
      // `create_refund` and `issue_refund` do the same. `refund_order` and `cancel_order` only share the order.
      const alike = near.some(other => other.verb === verb || other.objects.some(word => word.startsWith(verb.slice(0, 4)))) || CREATES.has(verb) && shares.some(other => CREATES.has(other.verb ?? ""));
      const handedOver = HANDED_OVER.test(sentence) && current.some(call => call.failure === null && HANDS_OVER.test(words(call.name).join("_")));
      if (reads.length || alike || shares.length || handedOver) { covered = true; if (reads.length || !alike) unsure ??= { sentence, name }; continue; }
      covered = true;
      missing.push(name);
    }
    if (missing.length && !drafts.some(draft => draft.said === sentence)) {
      // With two tools that fit the words, naming one of them would be a guess.
      const [name] = missing, only = missing.length === 1;
      drafts.push({ area: "claims", level: "problem", title: only ? `The reply says it was done, but ${shown(name)} was never called` : "The reply says it was done, but no tool did it", detail: only ? "The agent had this tool and did not use it in this run." : `The agent could have used ${missing.map(shown).slice(0, 4).join(", ")}. None of them was called.`, said: sentence, found: current.length ? `Tools called: ${[...new Set(current.map(call => call.name))].join(", ")}` : "No tools were called.",
        spanIds: spanId ? [spanId] : [], ...(only ? { candidates: [isCalled(name)] } : { check: { check: null, noCheck: "Several tools could have done this, so the review cannot tell which one a check should ask for." } }) });
    }
    // Without a list of tools, or without a tool for it, nobody can say whether this was possible.
    // Beside real work, a second action of another kind is easily overheard.
    const other = changes.length && !missing.length ? finishedWork(sentence).find(word => !current.some(call => tellsOf(word, toolWords(call.name))) && !new RegExp(`\\b${word.slice(0, 4)}`, "i").test(results)) : undefined;
    if (other && !saidBefore.includes(sentence)) unmatched.push(sentence);
    if (!covered && !changes.length && claimsAnyAction(sentence, asked) && !saidBefore.some(before => claimsAnyAction(before, asked))) unmatched.push(sentence);
  }
  const compared = steps.length ? `Compared the IDs, dates, times and numbers in the reply with ${plural(steps.length, "tool result")}. Names, units and currencies are not compared, and states only in part.` : elsewhere ? "What the reply says about its work is covered under Tool calls." : "No statement about finished work was found in the reply.";
  const shownFigures = unknown.slice(0, 4).map(figure => quote(figure)).join(", ") + (unknown.length > 4 ? " and more" : "");
  const gap = foreign ? "The reply is not in English, so it was not checked whether it claims work that no tool did." : tooLarge ? "The tool results are too large to compare with the reply." : lost ? `${plural(lost, "tool result")} ${lost === 1 ? "was" : "were"} not recorded in full, so the reply could not be compared.` : unreadable.modelCalls ? "Some model calls are too large to read, so the reply could not be compared with everything the agent saw."
    : fewer ? `The reply says “${quote(fewer.sentence)}” and ${shown(fewer.name)} worked ${plural(fewer.made, "time")}. Whether that covers everything could not be decided.`
    : unsure ? `The reply says “${quote(unsure.sentence)}” and ${shown(unsure.name)} was never called. Whether the reply claims its work as well could not be decided.`
    : unmatched.length ? `The reply says “${quote(unmatched[0])}” ${changes.length ? "Not all of it matches a recorded tool call" : "No recorded tool call did that"}, and the trace ${listed ? "does not show which tool would" : "does not list the agent’s tools"}.`
      : unknown.length ? `${plural(unknown.length, "value")} in the reply could not be matched with a tool result: ${shownFigures}. ${unknown.length === 1 ? "It" : "They"} may be general knowledge or a mistake.`
      : undecided ? undecided
        : !steps.length && !offered.size ? "The run called no tools, so there is nothing to compare the reply with." : null;
  // A figure that matches nothing may stand behind a mask.
  const hidden = unknown.length > 0 && steps.some(step => holdsMask(step.result));
  return { drafts, clear: compared, gap, unread: tooLarge || lost > 0 || unreadable.modelCalls > 0 || hidden };
}
