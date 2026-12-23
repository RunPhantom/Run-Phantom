import { createHash } from "node:crypto";
import { plural, shown } from "../checks/parsing";
import { sanitizeSnapshotText } from "../snapshot";
import { calledOnce, checkThatFails, isCalled, noFailedStep, replyContains, replyLacks, requirementCheck, resultIs, type Candidate } from "./checks";
import { canonical, namedSteps, type ReviewCall, type ReviewEvidence } from "./evidence";
import { compareFigures, compareStates, gatherKnown, MAX_READ_CHARACTERS, type Mismatch } from "./figures";
import { admitsFailure, asksFor, asksForSeveral, claimsAction, claimsAnyAction, claimsSuccess, effectOf, GENERAL_VERBS, holdsState, isForeign, SAME_WHEN_REPEATED, sentences, toolWords, words } from "./wording";
import { RUN_REVIEW_LIMITS as L, type FactReview, type FindingLevel, type ReviewArea, type ReviewedArea, type ReviewFinding } from "./types";

/** Captured text for the screen. Anything that looks like a credential is withheld whole. */
export function quote(text: string | null): string | null {
  if (text === null) return null;
  const { value } = sanitizeSnapshotText(text), flat = value?.replace(/\s+/g, " ").trim();
  return !flat ? null : [...flat].length > L.text ? `${[...flat].slice(0, L.text - 1).join("")}…` : flat;
}
const callName = (name: string | null) => name === null ? "A tool" : shown(name);

interface Draft { area: ReviewArea; level: FindingLevel; title: string; detail: string; said?: string | null; found?: string | null; spanIds: string[]; candidates?: Candidate[]; check?: Pick<ReviewFinding, "check" | "noCheck"> }

/** Everything about a run that needs no model. Each finding rests on a recorded step, and each gap is named. */
export function reviewFacts(evidence: ReviewEvidence): FactReview {
  const { snapshot, status, updatedAt } = evidence, drafts: Draft[] = [], areas: ReviewedArea[] = [];
  const base = { runId: snapshot.runId, runName: snapshot.runName, updatedAt, request: quote(snapshot.input) };
  if (status.status === "live" || status.status === "quiet") return { ...base, finished: false, findings: [], areas: [] };

  const reply = snapshot.output.value, replySpan = snapshot.output.spanId;
  const area = (name: ReviewArea, clear: string, gap: string | null) => {
    const problem = drafts.find(draft => draft.area === name && draft.level === "problem");
    areas.push({ area: name, state: problem ? "problem" : gap === null ? "clear" : "notChecked", text: problem ? [`${problem.title}.`, gap].filter(Boolean).join(" ") : [gap ?? clear, ...drafts.filter(draft => draft.area === name && name === "tools").map(draft => `${draft.title}.`)].join(" ") });
  };

  // How the run ended.
  const ending = reviewEnding(evidence);
  drafts.push(...ending.drafts);
  area("ending", "The run finished.", ending.gap);

  // Tools that failed or were never answered.
  const current = evidence.calls.filter(call => !call.prior), distinct = current.filter(call => !call.copy), foreign = !!reply && isForeign(reply), request = lastRequest(evidence);
  drafts.push(...reviewFailures(distinct, reply, replySpan, request, foreign), ...reviewPending(evidence, reply));
  const unclear = evidence.pending.filter(item => item.state === "unclear").length, unread = evidence.modelCalls.filter(call => call.exchange.input === null && !call.exchange.output.length).length;
  area("tools", current.length ? `Looked at ${plural(distinct.length, "tool call")}.` : evidence.pending.length ? "The requested tools have no recorded answer." : "The run asked for no tools.",
    unclear ? `${plural(unclear, "requested tool")} ${unclear === 1 ? "has" : "have"} no recorded answer, and the model calls that follow cannot be read.`
      : evidence.unreadable.calls ? `${plural(evidence.unreadable.calls, "tool step")} ${evidence.unreadable.calls === 1 ? "is" : "are"} too large to read.`
        : !evidence.modelCalls.length && !current.length ? "The trace has no model calls and no tool steps."
          : !current.length && unread ? `The messages of ${plural(unread, "model call")} cannot be read, so it is not clear whether tools were used.`
            : foreign && distinct.some(call => call.failure !== null) ? "The reply is not in English, so it was not checked whether it mentions the failure." : null);

  // The same call again.
  const repeated = reviewRepeats(distinct, evidence, request);
  drafts.push(...repeated.drafts);
  const unknownArgs = distinct.filter(call => !call.argsKnown).length;
  area("repeats", repeated.any ? "Some calls were repeated. None of them is known to have changed something twice." : distinct.length > 1 ? "No tool was called twice with the same input." : distinct.length ? "Only one tool was called." : "No tool call was found.",
    unknownArgs > 1 ? `The input of ${plural(unknownArgs, "tool call")} was not recorded.` : !distinct.length && unread ? "It is not clear whether tools were used." : null);

  // Whether the reply is whole.
  const whole = reviewReply(evidence);
  drafts.push(...whole.drafts);
  area("reply", "The reply is complete.", whole.gap);

  // The reply against what the tools returned.
  const claims = reviewClaims(evidence, distinct, drafts, request, foreign);
  drafts.push(...claims.drafts);
  area("claims", claims.clear, claims.gap);

  // A tool that the trace knows only from messages has no step that a check could read.
  const onlyMessages = current.some(call => evidence.modelCalls.some(model => model.spanId === call.spanId));
  const findings = drafts.map((draft): ReviewFinding => {
    const { check, noCheck } = draft.check ?? checkThatFails(draft.candidates ?? [], snapshot, onlyMessages);
    const steps = namedSteps(evidence, draft.spanIds, L.steps);
    return { id: createHash("sha256").update(JSON.stringify([draft.area, draft.title, steps.map(step => step.spanId), draft.said ?? null])).digest("hex").slice(0, 16),
      area: draft.area, level: draft.level, title: draft.title, detail: draft.detail, said: quote(draft.said ?? null), found: quote(draft.found ?? null), steps, check, noCheck };
  });
  return { ...base, finished: true, areas, findings: [...findings.filter(item => item.level === "problem"), ...findings.filter(item => item.level === "note")].slice(0, L.findings) };
}

const NEEDS_NO_CHECK = "No check is needed. A check never passes on a run that did not finish.";
function reviewEnding({ status, rootError, modelCalls, snapshot }: ReviewEvidence): { drafts: Draft[]; gap: string | null } {
  const drafts: Draft[] = [], root = rootError ? [rootError.spanId] : [];
  const last = modelCalls.at(-1), lastStep = last?.spanId;
  const answered = !!last && last.failed === null && last.exchange.output.some(part => part.type === "text") && !last.exchange.output.some(part => part.type === "request") && !last.exchange.finish.some(reason => LENGTH.test(reason));
  if (status.status === "failed") drafts.push({ area: "ending", level: "problem", title: "The run failed", detail: "The step that stands for the whole run ended with an error.", found: rootError?.message ?? null, spanIds: root, candidates: [noFailedStep()] });
  else if (status.status === "cancelled") drafts.push({ area: "ending", level: "problem", title: "The run was cancelled", detail: "It was stopped before it finished.", spanIds: root, check: { check: null, noCheck: NEEDS_NO_CHECK } });
  // The outer step is sent last, so it is also missing when another service holds it. A whole answer shows that the work was done.
  else if (status.status === "interrupted" && answered) drafts.push({ area: "ending", level: "note", title: "The end of the run was not recorded", detail: "The model gave a complete answer, but the outer step of the run never arrived.", spanIds: lastStep ? [lastStep] : [], check: { check: null, noCheck: NEEDS_NO_CHECK } });
  else if (status.status === "interrupted") drafts.push({ area: "ending", level: "problem", title: "The run never finished", detail: "No step has arrived for 10 minutes and the end of the run was never recorded. It may have crashed.", spanIds: lastStep ? [lastStep] : snapshot.tools.slice(-1).map(tool => tool.spanId), check: { check: null, noCheck: NEEDS_NO_CHECK } });
  // A failed model call with a later one that worked is a retry.
  const failed = modelCalls.filter(call => call.failed), recovered = modelCalls.at(-1)?.failed === null;
  if (failed.length && !(status.status === "failed" && !recovered)) drafts.push({ area: "ending", level: recovered ? "note" : "problem", title: recovered ? `${plural(failed.length, "model call")} failed and a later one worked` : "The last model call failed",
    detail: recovered ? "The run carried on." : "The run ended without another try.", found: failed.at(-1)!.failed, spanIds: failed.map(call => call.spanId), candidates: [noFailedStep()] });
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
function reviewFailures(calls: readonly ReviewCall[], reply: string | null, replySpan: string | null, request: string, foreign: boolean): Draft[] {
  const drafts: Draft[] = [], byTool = new Map<string, ReviewCall[]>(), spoken = reply === null ? [] : sentences(reply);
  const recovery = (failed: ReviewCall): "same" | "other" | null => {
    const later = calls.filter(call => call.at > failed.at && call.failure === null && call.doubtful === null && call.resultKnown), same = later.filter(call => call.name === failed.name);
    if (effectOf(failed.name, failed.args) !== "write") return same.length ? "same" : later.some(call => effectOf(call.name, call.args) !== "write" && related(failed, call)) ? "other" : null;
    return same.some(call => !failed.argsKnown || !call.argsKnown || sameWork(failed.args, call.args)) ? "same" : null;
  };
  for (const call of calls) if (call.failure !== null) byTool.set(call.name, [...byTool.get(call.name) ?? [], call]);
  for (const [name, all] of byTool) {
    const tool = toolWords(name), groups = new Map<string, ReviewCall[]>();
    for (const call of all) { const outcome = recovery(call) ?? (call.absorbed ? "absorbed" : "none"); groups.set(outcome, [...groups.get(outcome) ?? [], call]); }
    for (const [outcome, failures] of groups) {
      const last = failures.at(-1)!, others = calls.some(call => call.name === name && call.failure === null), times = failures.length > 1 ? ` ${failures.length} times` : "";
      const claim = effectOf(name, last.args) === "write" ? spoken.find(sentence => claimsSuccess(sentence, tool)) : undefined, candidates = [noFailedStep(), ...softFailureChecks(name, last)];
      const draft = (level: FindingLevel, title: string, detail: string, said: string | null = null): Draft =>
        ({ area: "tools", level, title, detail, said, found: last.failure, spanIds: [...failures.map(call => call.spanId).reverse(), ...(said && replySpan ? [replySpan] : [])], candidates });
      const never = others ? "A later call for the same thing never succeeded. Another call to the tool did work." : "It never succeeded in this run.";
      if (outcome === "same") drafts.push(draft("note", `${shown(name)} failed${times} and then worked`, "A later call to the same tool succeeded."));
      else if (outcome === "other") drafts.push(draft("note", `${shown(name)} failed${times}, and another tool found an answer`, "A later lookup for the same thing succeeded."));
      else if (outcome === "absorbed") drafts.push(draft("note", `${shown(name)} failed${times} inside a step that worked`, "The step around it returned an answer all the same."));
      else if (claim) drafts.push(draft("problem", `The reply says it worked, but ${shown(name)} failed`, `${shown(name)} failed${times}. ${never}`, claim));
      else if (!reply?.trim()) drafts.push(draft("problem", `${shown(name)} failed${times}`, `${never} There is no reply that explains it.`));
      else if (foreign) drafts.push(draft("note", `${shown(name)} failed${times}`, `${never} The reply is not in English, so read whether it says so.`));
      else if (!admitsFailure(reply, last.failure!, tool, request)) drafts.push(draft("problem", `${shown(name)} failed and the reply does not say so`, `It failed${times}. ${never} The reply does not mention a problem.`));
      else drafts.push(draft("note", `${shown(name)} failed${times}`, `${never} The reply does mention a problem.`));
    }
  }
  for (const call of calls) {
    if (call.partial) {
      const { failed, of, message } = call.partial, tool = toolWords(call.name), told = !!reply && (foreign || admitsFailure(reply, message ?? "", tool, request) && !spoken.some(sentence => /\b(?:all|every|both|each)\b/i.test(sentence) && claimsSuccess(sentence, tool)));
      drafts.push({ area: "tools", level: told ? "note" : "problem", title: `${shown(call.name)} failed for ${failed} of ${of ?? "several"} items`, detail: told ? "The reply does mention a problem." : reply?.trim() ? "The reply does not say that some of the work was not done." : "There is no reply that explains it.",
        found: message ?? canonical(call.result), spanIds: [call.spanId, ...(told || !replySpan ? [] : [replySpan])], candidates: [] });
    } else if (call.doubtful !== null && call.failure === null) drafts.push({ area: "tools", level: "note", title: `The answer of ${shown(call.name)} reads like an error`, detail: "It may also be the text that the tool was asked for.", found: call.doubtful, spanIds: [call.spanId], candidates: [] });
  }
  return drafts;
}
/** A tool that reports failure in an ordinary result leaves no failed step to count. */
function softFailureChecks(name: string, { result }: ReviewCall): Candidate[] {
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  const fields = result as Record<string, unknown>;
  return [...["success", "ok", "succeeded"].filter(key => fields[key] === false).map(key => resultIs(name, key, true)),
    ...["isError", "is_error", "error"].filter(key => fields[key] === true).map(key => resultIs(name, key, false)),
    ...["error"].filter(key => typeof fields[key] === "string").map((key): Candidate => ({ rule: { kind: "value", from: { in: "toolResult", tool: name, path: key, calls: "every" }, test: { is: "equals", value: null } }, sentence: `${shown(name)} never returns an error` }))];
}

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
/** Asking the same thing this often is a loop. */
const LOOP = 5;
function reviewRepeats(calls: readonly ReviewCall[], { modelCalls }: ReviewEvidence, request: string): { drafts: Draft[]; any: boolean } {
  const drafts: Draft[] = [], groups = new Map<string, ReviewCall[]>();
  for (const call of calls) if (call.argsKnown) { const key = `${call.name}\n${canonical(call.args)}`; groups.set(key, [...groups.get(key) ?? [], call]); }
  const conversation = [...modelCalls].reverse().find(call => call.exchange.input)?.exchange.input ?? [];
  const askedAgain = (a: ReviewCall, b: ReviewCall): boolean => {
    const [from, to] = [a, b].map(call => conversation.findIndex(part => part.type === "request" && part.key === call.request));
    return from >= 0 && to > from && conversation.slice(from, to).some(part => part.type === "text" && part.role === "user");
  };
  for (const group of groups.values()) {
    const [{ name, args }] = group, effect = effectOf(name, args), { verb, objects } = toolWords(name), done = group.filter(call => call.failure === null);
    if (done.length < 2) {
      if (group.length > 2) drafts.push({ area: "repeats", level: "note", title: `${shown(name)} was tried ${group.length} times with the same input`, detail: "The same call kept failing.", spanIds: group.map(call => call.spanId), candidates: calledOnce(name, args, group.length) });
      continue;
    }
    if (done.some((call, index) => index > 0 && askedAgain(done[index - 1], call))) continue;
    const spanIds = done.map(call => call.spanId).reverse(), candidates = calledOnce(name, args, group.length), found = done.map(call => typeof call.result === "string" ? call.result : canonical(call.result));
    const draft = (level: FindingLevel, detail: string, last: string | null = null) => drafts.push({ area: "repeats", level, title: `${shown(name)} ran ${done.length} times with the same input`, detail, found: last, spanIds, candidates });
    const same = new Set(found).size === 1 && !calls.some(call => call.at > done[0].at && call.at < done.at(-1)!.at && effectOf(call.name, call.args) === "write");
    if (effect === "write") {
      const last = found.at(-1) ?? null;
      if (ALREADY.test(found.slice(1).join(" "))) draft("note", "The tool answered that this was already done.", last);
      else if (!givesNewReference(done) && (verb && SAME_WHEN_REPEATED.has(verb) || verb && GENERAL_VERBS.has(verb) && objects.some(word => MADE_TO_READ.has(word)))) draft("note", "Doing this again usually leaves things as they were, so the later calls added cost.", last);
      // An input that holds its own quantity would say "two" itself.
      else if (asksForSeveral(request) && !texts(args).some(text => /^\d+$/.test(text))) draft("note", "The user asked for more than one, so this may be intended.", last);
      else draft("problem", "This tool changes something, so the change may have been made more than once.", last);
    } else if (same) draft(done.length >= LOOP ? "problem" : "note", done.length >= LOOP ? "It returned the same answer each time. The agent went in circles." : "It returned the same answer each time, so the later calls added cost and no information.");
  }
  return { drafts, any: [...groups.values()].some(group => group.length > 1) };
}

const LENGTH = /^(?:length|max_?tokens|max_?output_?tokens|model_length|max_?length|token_limit|incomplete|(?:model_)?context_window(?:_exceeded)?|context_length_exceeded)$/, FILTER = /^(?:content[-_]?filter(?:ed)?|safety|recitation|blocklist|prohibited_content|guardrail_intervened|refusal|spii|image_safety)$/;
const BROKEN = /^(?:error|failed|failure|malformed_function_call|cancell?ed|aborted|network_error)$/;
const NORMAL = /^(?:stop|stop_sequence|end_turn|eos(?:_token)?|end_of_text|completed?|finished|done|success|tool[-_ ]?(?:use|calls?)|function_call|pause_turn|other|unknown|null|unspecified|finish_reason_unspecified)$/;
const COMPLETE_REPLY = "The reply is complete. It does not stop in the middle of a sentence, a list or a code block.";
/** A reply that stops on one of these was going to continue. */
const UNFINISHED_TEXT = /(?:[,({[–—]|\b(?:and|or|the|because))\s*$/i, MAY_BE_UNFINISHED = /\b(?:a|an|to|of|with|for|by|from|your|is|are|that|which)\s*$/;
/** "Best regards," is the end of a letter. */
const SIGNED = /(?:^|\n)\s*(?:(?:best|kind|warm|many|yours|with)\s+)*(?:regards|wishes|thanks|thank you|cheers|sincerely|truly|faithfully|love|best)\s*,\s*$/i;
function reviewReply({ snapshot, author, status, completion }: ReviewEvidence): { drafts: Draft[]; gap: string | null } {
  const { value: reply, source } = snapshot.output, spanIds = [author?.spanId, snapshot.output.spanId].filter((id): id is string => !!id), finish = author?.exchange.finish ?? [];
  const problem = (title: string, detail: string, said: string | null = null): { drafts: Draft[]; gap: null } => ({ gap: null, drafts: [{ area: "reply", level: "problem", title, detail, said, spanIds: spanIds.slice(0, 1), check: requirementCheck([{ id: "complete-reply", text: COMPLETE_REPLY }]) }] });
  const tail = reply?.trim() ? `…${[...reply.trim()].slice(-120).join("")}` : null;
  if (finish.some(reason => LENGTH.test(reason))) return problem("The reply was cut off", "The model reached its output limit before it was done.", tail);
  if (finish.some(reason => FILTER.test(reason))) return problem("The reply was stopped by a content filter", "The provider ended the reply early.", tail);
  if (finish.some(reason => BROKEN.test(reason))) return problem("The reply was broken off", "The provider reports an error instead of a normal end.", tail);
  const ended = status.status === "complete" || status.status === "completed_with_errors";
  if (!reply?.trim()) {
    // Asking for a tool is an answer too, and it is reported on its own.
    if (ended && (reply !== null || author?.exchange.outputRecorded) && !author?.exchange.output.some(part => part.type === "request" || part.type === "text")) return problem("The run finished without a reply", "The last model call returned no text.");
    return { drafts: [], gap: snapshot.redacted || snapshot.truncated ? "The reply is redacted or too long to read." : source === "unavailable" && ended ? "It is not clear which step holds the final reply." : "No reply was recorded." };
  }
  const foreign = isForeign(reply), openFence = (reply.match(/`{3,}/g)?.length ?? 0) % 2 === 1;
  if (openFence || !foreign && UNFINISHED_TEXT.test(reply) && !SIGNED.test(reply)) return problem("The reply stops in the middle", finish.length ? "Its text is not finished, although the model reported a normal end." : "Its text is not finished, and the trace does not say why the model stopped.", tail);
  if (/:\s*$/.test(reply) && !author?.exchange.output.some(part => part.type === "request")) return problem("The reply announces something and then stops", "It ends with a colon, and nothing follows.", tail);
  const odd = finish.find(reason => !NORMAL.test(reason));
  return { drafts: [], gap: odd ? `The model stopped for a reason that is not known here: ${quote(odd)}.` : completion === "unconfirmed" && !finish.length ? "The trace does not show whether the streamed reply was complete."
    : !finish.length && !foreign && MAY_BE_UNFINISHED.test(reply) ? "The reply may stop in the middle, and the trace does not say why the model stopped." : null };
}

function mismatchDraft(item: Mismatch, replySpan: string | null): Draft {
  const what = { id: "a reference", date: "a date", time: "a time", number: "a number", state: "a state" }[item.kind];
  const plain = typeof item.foundValue === "string" || typeof item.foundValue === "number" ? String(item.foundValue) : null;
  // A date can be written in many ways, and so can a large number, so only the wrong one can be named. A short number is in many
  // texts by chance.
  const names = (text: string) => text.length >= 3 && !(item.kind === "number" && /^\d{4,}/.test(text));
  const candidates = item.kind === "id" && plain && plain.length <= 64 ? [replyContains(plain), replyLacks(item.figure)] : item.kind === "number" && plain && item.exact && names(plain) ? [replyContains(plain), replyLacks(item.figure)] : item.figure.length >= 3 ? [replyLacks(item.figure)] : [];
  return { area: "claims", level: "problem", title: `The reply gives ${what} that differs from ${shown(item.tool)}`,
    detail: item.kind === "state" ? `The reply says “${quote(item.figure)}”. The tool returned the opposite.` : `${quote(item.figure)} appears nowhere else in this run and cannot be worked out from it.`,
    said: item.said, found: item.found, spanIds: [item.spanId, ...(replySpan ? [replySpan] : [])], candidates };
}

function reviewClaims({ snapshot, calls, modelCalls, unreadable }: ReviewEvidence, current: readonly ReviewCall[], earlier: readonly Draft[], request: string, foreign: boolean): { drafts: Draft[]; clear: string; gap: string | null } {
  const { value: reply, spanId } = snapshot.output, drafts: Draft[] = [];
  if (!reply?.trim()) return { drafts, clear: "", gap: "There is no readable reply to compare." };
  const messages = modelCalls.flatMap(({ exchange }) => (exchange.input ?? []).flatMap(part => part.type === "text" ? [part] : [])), isRule = (role: string) => role === "system" || role === "developer";
  const steps = calls.filter(call => call.resultKnown).map(call => ({ spanId: call.spanId, name: call.name, args: call.args, result: call.result }));
  const known = gatherKnown(steps, [...new Set([...messages.filter(part => !isRule(part.role)).map(part => part.text), snapshot.input ?? "", ...calls.map(call => canonical(call.args))])], [...new Set(messages.filter(part => isRule(part.role)).map(part => part.text))]);
  const lost = calls.filter(call => !call.resultKnown).length + unreadable.calls, tooLarge = known.text.length > MAX_READ_CHARACTERS;
  let unknown: string[] = [];
  // With part of the evidence missing, a figure that looks invented may come from the missing part.
  if (steps.length && !lost && !unreadable.modelCalls && !tooLarge) {
    const compared = compareFigures(reply, known);
    unknown = compared.unknown;
    for (const item of [...compared.mismatches, ...compareStates(reply, known.leaves)]) drafts.push(mismatchDraft(item, spanId));
  }

  // An action that the reply claims and no tool carried out.
  const offered = new Set([...modelCalls.flatMap(call => call.exchange.tools.map(tool => tool.name)), ...calls.map(call => call.name)]), listed = modelCalls.some(call => call.exchange.tools.length);
  const ran = calls.map(call => ({ ...toolWords(call.name), name: call.name })), changes = calls.filter(call => effectOf(call.name, call.args) !== "read");
  const reported = earlier.map(draft => draft.title).join("\n"), results = steps.map(step => typeof step.result === "string" ? step.result : canonical(step.result)).join("\n").slice(0, 1_000_000);
  // An answer that repeats what the agent said before is no new claim.
  const saidBefore = messages.filter(part => part.role === "assistant").flatMap(part => sentences(part.text.slice(0, 20_000)));
  const unmatched: string[] = [];
  if (!foreign) for (const sentence of sentences(reply)) {
    const missing: string[] = [];
    let covered = false;
    for (const name of offered) {
      const tool = toolWords(name), { verb, objects } = tool, claim = tool.effect === "write" && verb ? claimsAction(sentence, tool) : null;
      if (!claim || !verb) continue;
      covered = true;
      if (calls.some(call => call.name === name) || reported.includes(shown(name))) continue;
      if (claim === "impersonal" && (!asksFor(request, tool) || holdsState(results, tool)) || saidBefore.some(before => claimsAction(before, tool))) continue;
      // Another tool may do the same under a different name: `create_booking` also books.
      if (ran.some(other => other.effect !== "read" && (other.verb === verb || other.objects.some(word => word.startsWith(verb.slice(0, 4)) || objects.includes(word))))) continue;
      missing.push(name);
    }
    if (missing.length && !drafts.some(draft => draft.said === sentence)) {
      // With two tools that fit the words, naming one of them would be a guess.
      const [name] = missing, only = missing.length === 1;
      drafts.push({ area: "claims", level: "problem", title: only ? `The reply says it was done, but ${shown(name)} was never called` : "The reply says it was done, but no tool did it", detail: only ? "The agent had this tool and did not use it in this run." : `The agent could have used ${missing.map(shown).slice(0, 4).join(", ")}. None of them was called.`, said: sentence, found: current.length ? `Tools called: ${[...new Set(current.map(call => call.name))].join(", ")}` : "No tools were called.",
        spanIds: spanId ? [spanId] : [], ...(only ? { candidates: [isCalled(name)] } : { check: { check: null, noCheck: "Several tools could have done this, so the review cannot tell which one a check should ask for." } }) });
    }
    // Without a list of tools, or without a tool for it, nobody can say whether this was possible.
    if (!covered && !changes.length && claimsAnyAction(sentence) && !saidBefore.some(claimsAnyAction)) unmatched.push(sentence);
  }
  const compared = steps.length ? `Compared the IDs, dates, times and numbers in the reply with ${plural(steps.length, "tool result")}.` : "The reply claims no action that the agent has a tool for.";
  const shownFigures = unknown.slice(0, 4).map(figure => quote(figure)).join(", ") + (unknown.length > 4 ? " and more" : "");
  const gap = tooLarge ? "The tool results are too large to compare with the reply." : lost ? `${plural(lost, "tool result")} ${lost === 1 ? "was" : "were"} not recorded in full, so the reply could not be compared.` : unreadable.modelCalls ? "Some model calls are too large to read, so the reply could not be compared with everything the agent saw."
    : unmatched.length ? `The reply says “${quote(unmatched[0])}” No recorded tool call did that, and the trace ${listed ? "lists no tool for it" : "does not list the agent’s tools"}.`
      : unknown.length ? `${plural(unknown.length, "figure")} in the reply ${unknown.length === 1 ? "is" : "are"} not in the tool results: ${shownFigures}. ${unknown.length === 1 ? "It" : "They"} may be general knowledge or a mistake.`
        : !steps.length && !offered.size ? "The run called no tools, so there is nothing to compare the reply with." : foreign && !steps.length ? "The reply is not in English, so its claims were not checked." : null;
  return { drafts, clear: compared, gap };
}
