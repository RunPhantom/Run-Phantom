import { createHash } from "node:crypto";
import { plural, shown } from "../checks/parsing";
import { sanitizeSnapshotText } from "../snapshot";
import { calledOnce, checkThatFails, isCalled, noFailedStep, replyContains, replyLacks, requirementCheck, resultIs, type Candidate } from "./checks";
import { namedSteps, type ReviewCall, type ReviewEvidence } from "./evidence";
import { compareFigures, compareStates, gatherKnown, MAX_READ_CHARACTERS, type Mismatch } from "./figures";
import { admitsTrouble, claimsAction, sentences, toolWords } from "./wording";
import { RUN_REVIEW_LIMITS as L, type FactReview, type FindingLevel, type ReviewArea, type ReviewedArea, type ReviewFinding } from "./types";

/** Captured text for the screen. Anything that looks like a credential is withheld whole. */
export function quote(text: string | null): string | null {
  if (text === null) return null;
  const { value } = sanitizeSnapshotText(text), flat = value?.replace(/\s+/g, " ").trim();
  return !flat ? null : [...flat].length > L.text ? `${[...flat].slice(0, L.text - 1).join("")}…` : flat;
}
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item) ?? "";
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
  const current = evidence.calls.filter(call => !call.prior);
  drafts.push(...reviewFailures(current, reply, replySpan), ...reviewPending(evidence, reply));
  const unclear = evidence.pending.filter(request => request.state === "unclear").length;
  area("tools", current.length ? `Looked at ${plural(current.length, "tool call")}.` : "The run asked for no tools.",
    unclear ? `${plural(unclear, "requested tool")} ${unclear === 1 ? "has" : "have"} no recorded answer, and the model calls that follow cannot be read.`
      : evidence.unreadable.calls ? `${plural(evidence.unreadable.calls, "tool step")} ${evidence.unreadable.calls === 1 ? "is" : "are"} too large to read.`
        : !evidence.modelCalls.length && !current.length ? "The trace has no model calls and no tool steps." : null);

  // The same call again.
  drafts.push(...reviewRepeats(current, evidence));
  const unknownArgs = current.filter(call => !call.argsKnown).length;
  area("repeats", current.length > 1 ? "No tool was called twice with the same input." : current.length ? "Only one tool was called." : "The run asked for no tools.",
    unknownArgs > 1 ? `The input of ${plural(unknownArgs, "tool call")} was not recorded.` : null);
  const repeatNotes = drafts.filter(draft => draft.area === "repeats" && draft.level === "note").length, repeats = areas.at(-1)!;
  if (repeatNotes && repeats.state === "clear") repeats.text = "Some calls were repeated. None of them changed anything.";

  // Whether the reply is whole.
  const whole = reviewReply(evidence);
  drafts.push(...whole.drafts);
  area("reply", "The reply is complete.", whole.gap);

  // The reply against what the tools returned.
  const claims = reviewClaims(evidence, current, drafts);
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

function reviewFailures(calls: readonly ReviewCall[], reply: string | null, replySpan: string | null): Draft[] {
  const drafts: Draft[] = [], byTool = new Map<string, ReviewCall[]>();
  for (const call of calls) if (call.failure !== null) byTool.set(call.name, [...byTool.get(call.name) ?? [], call]);
  for (const [name, failures] of byTool) {
    const last = failures.at(-1)!, tool = toolWords(name), spoken = reply === null ? [] : sentences(reply);
    const proof = failures.map(call => call.spanId).reverse();
    const recovered = calls.some(call => call.name === name && call.failure === null && call.at > last.at && call.resultKnown);
    const claim = tool.effect === "write" ? spoken.find(sentence => claimsAction(sentence, tool)) : undefined;
    const candidates = [noFailedStep(), ...softFailureChecks(name, last)];
    const times = failures.length > 1 ? ` ${failures.length} times` : "";
    const draft = (level: FindingLevel, title: string, detail: string, said: string | null = null): Draft =>
      ({ area: "tools", level, title, detail, said, found: last.failure, spanIds: [...proof, ...(said && replySpan ? [replySpan] : [])], candidates });
    if (recovered) drafts.push(draft("note", `${shown(name)} failed${times} and then worked`, "A later call to the same tool succeeded."));
    else if (claim) drafts.push(draft("problem", `The reply says it worked, but ${shown(name)} failed`, `${shown(name)} failed${times} and never succeeded in this run.`, claim));
    else if (reply === null) drafts.push(draft("problem", `${shown(name)} failed${times}`, "It never succeeded in this run, and there is no reply that explains it."));
    else if (!admitsTrouble(reply)) drafts.push(draft("problem", `${shown(name)} failed and the reply does not say so`, `It failed${times} and never succeeded in this run. The reply does not mention a problem.`));
    else drafts.push(draft("note", `${shown(name)} failed${times}`, "It never succeeded in this run. The reply does mention a problem."));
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
function reviewPending({ pending, hasAgentRoot, status }: ReviewEvidence, reply: string | null): Draft[] {
  return pending.filter(request => request.state !== "unclear" && !(request.name && ANSWER_TOOL.test(request.name))).map((request): Draft => {
    const name = callName(request.name), candidates = request.name ? [isCalled(request.name)] : [];
    if (request.state === "ignored") return { area: "tools", level: "problem", title: `${name} was requested and never answered`, detail: "The model was called again without a result for it.", spanIds: [request.spanId], candidates };
    // Without a step for the agent, each model call may be a trace of its own, and the answer is in the next one.
    const stopped = hasAgentRoot && (!reply?.trim() || status.status !== "complete");
    return { area: "tools", level: stopped ? "problem" : "note", title: stopped ? `The run ended before ${name} was answered` : `The last request, ${name}, has no recorded answer`,
      detail: stopped ? "The model asked for it and nothing follows." : "It may have run outside this trace.", spanIds: [request.spanId], candidates };
  });
}

const ALREADY = /\b(?:already|duplicate|idempotent|existing|unchanged|no[-_ ]?op)\b/i;
function reviewRepeats(calls: readonly ReviewCall[], { modelCalls }: ReviewEvidence): Draft[] {
  const drafts: Draft[] = [], groups = new Map<string, ReviewCall[]>();
  for (const call of calls) if (call.argsKnown) { const key = `${call.name}\n${canonical(call.args)}`; groups.set(key, [...groups.get(key) ?? [], call]); }
  const conversation = [...modelCalls].reverse().find(call => call.exchange.input)?.exchange.input ?? [];
  const askedAgain = (a: ReviewCall, b: ReviewCall): boolean => {
    const [from, to] = [a, b].map(call => conversation.findIndex(part => part.type === "request" && part.key === call.request));
    return from >= 0 && to > from && conversation.slice(from, to).some(part => part.type === "text" && part.role === "user");
  };
  for (const group of groups.values()) {
    const [{ name, args }] = group, { effect } = toolWords(name), done = group.filter(call => call.failure === null);
    if (done.length < 2) {
      if (group.length > 2) drafts.push({ area: "repeats", level: "note", title: `${shown(name)} was tried ${group.length} times with the same input`, detail: "The same call kept failing.", spanIds: group.map(call => call.spanId), candidates: calledOnce(name, args, group.length) });
      continue;
    }
    if (done.some((call, index) => index > 0 && askedAgain(done[index - 1], call))) continue;
    const spanIds = done.map(call => call.spanId).reverse(), candidates = calledOnce(name, args, group.length), found = done.map(call => typeof call.result === "string" ? call.result : canonical(call.result));
    if (effect === "write") {
      const harmless = ALREADY.test(found.slice(1).join(" "));
      drafts.push({ area: "repeats", level: harmless ? "note" : "problem", title: `${shown(name)} ran ${done.length} times with the same input`,
        detail: harmless ? "The tool answered that this was already done." : "This tool changes something, so the change may have been made more than once.", found: found.at(-1) ?? null, spanIds, candidates });
    } else if (new Set(found).size === 1 && !calls.some(call => call.at > done[0].at && call.at < done.at(-1)!.at && toolWords(call.name).effect === "write")) {
      drafts.push({ area: "repeats", level: "note", title: `${shown(name)} ran ${done.length} times with the same input`, detail: "It returned the same answer each time, so the later calls added cost and no information.", spanIds, candidates });
    }
  }
  return drafts;
}

const LENGTH = /^(?:length|max_?tokens|max_?output_?tokens|model_length|max_?length|token_limit)$/, FILTER = /^(?:content[-_]?filter(?:ed)?|safety|recitation|blocklist|prohibited_content|guardrail_intervened)$/;
const COMPLETE_REPLY = "The reply is complete. It does not stop in the middle of a sentence, a list or a code block.";
/** A reply that stops on one of these was going to continue. */
const UNFINISHED_TEXT = /(?:[,({–—[]|\b(?:and|or|the|a|an|to|of|with|for|in|on|at|by|from|your|is|are|because|that|which))\s*$/i;
function reviewReply({ snapshot, author, status, completion }: ReviewEvidence): { drafts: Draft[]; gap: string | null } {
  const { value: reply, source } = snapshot.output, spanIds = [author?.spanId, snapshot.output.spanId].filter((id): id is string => !!id), finish = author?.exchange.finish ?? [];
  const problem = (title: string, detail: string, said: string | null = null): { drafts: Draft[]; gap: null } => ({ gap: null, drafts: [{ area: "reply", level: "problem", title, detail, said, spanIds: spanIds.slice(0, 1), check: requirementCheck([{ id: "complete-reply", text: COMPLETE_REPLY }]) }] });
  const tail = reply?.trim() ? `…${[...reply.trim()].slice(-120).join("")}` : null;
  if (finish.some(reason => LENGTH.test(reason))) return problem("The reply was cut off", "The model reached its output limit before it was done.", tail);
  if (finish.some(reason => FILTER.test(reason))) return problem("The reply was stopped by a content filter", "The provider ended the reply early.", tail);
  const ended = status.status === "complete" || status.status === "completed_with_errors";
  if (!reply?.trim()) {
    // Asking for a tool is an answer too, and it is reported on its own.
    if (ended && (reply !== null || author?.exchange.outputRecorded) && !author?.exchange.output.some(part => part.type === "request" || part.type === "text")) return problem("The run finished without a reply", "The last model call returned no text.");
    return { drafts: [], gap: snapshot.redacted || snapshot.truncated ? "The reply is redacted or too long to read." : source === "unavailable" && ended ? "It is not clear which step holds the final reply." : "No reply was recorded." };
  }
  if ((reply.match(/^\s*```/gm)?.length ?? 0) % 2 === 1 || UNFINISHED_TEXT.test(reply)) return problem("The reply stops in the middle", finish.length ? "Its text is not finished, although the model reported a normal end." : "Its text is not finished, and the trace does not say why the model stopped.", tail);
  return { drafts: [], gap: completion === "unconfirmed" && !finish.length ? "The trace does not show whether the streamed reply was complete." : null };
}

function mismatchDraft(item: Mismatch, replySpan: string | null): Draft {
  const what = { id: "a reference", date: "a date", time: "a time", number: "a number", state: "a state" }[item.kind];
  const plain = typeof item.foundValue === "string" || typeof item.foundValue === "number" ? String(item.foundValue) : null;
  // A date can be written in many ways, so only the wrong one can be named.
  const candidates = item.kind === "id" && plain && plain.length <= 64 ? [replyContains(plain), replyLacks(item.figure)] : item.kind === "number" && plain ? [replyContains(plain), replyLacks(item.figure)] : [replyLacks(item.figure)];
  return { area: "claims", level: "problem", title: `The reply gives ${what} that differs from ${shown(item.tool)}`,
    detail: item.kind === "state" ? `The reply says “${quote(item.figure)}”. The tool returned the opposite.` : `${quote(item.figure)} appears nowhere else in this run and cannot be worked out from it.`,
    said: item.said, found: item.found, spanIds: [item.spanId, ...(replySpan ? [replySpan] : [])], candidates };
}

function reviewClaims({ snapshot, calls, modelCalls, unreadable }: ReviewEvidence, current: readonly ReviewCall[], earlier: readonly Draft[]): { drafts: Draft[]; clear: string; gap: string | null } {
  const { value: reply, spanId } = snapshot.output, drafts: Draft[] = [];
  if (!reply?.trim()) return { drafts, clear: "", gap: "There is no readable reply to compare." };
  const texts = modelCalls.flatMap(({ exchange }) => (exchange.input ?? []).flatMap(part => part.type === "text" ? [part] : [])), isRule = (role: string) => role === "system" || role === "developer";
  const steps = calls.filter(call => call.resultKnown).map(call => ({ spanId: call.spanId, name: call.name, args: call.args, result: call.result }));
  const known = gatherKnown(steps, [...new Set([...texts.filter(part => !isRule(part.role)).map(part => part.text), snapshot.input ?? "", ...calls.map(call => canonical(call.args))])], [...new Set(texts.filter(part => isRule(part.role)).map(part => part.text))]);
  const lost = calls.filter(call => !call.resultKnown).length + unreadable.calls, tooLarge = known.text.length > MAX_READ_CHARACTERS;
  // With part of the evidence missing, a figure that looks invented may come from the missing part.
  if (steps.length && !lost && !unreadable.modelCalls && !tooLarge) for (const item of [...compareFigures(reply, known), ...compareStates(reply, known.leaves)]) drafts.push(mismatchDraft(item, spanId));

  // An action that the reply claims and no tool carried out.
  const offered = new Set([...modelCalls.flatMap(call => call.exchange.tools.map(tool => tool.name)), ...calls.map(call => call.name)]);
  const ran = calls.map(call => ({ ...toolWords(call.name), name: call.name }));
  const reported = earlier.map(draft => draft.title).join("\n");
  for (const sentence of sentences(reply)) for (const name of offered) {
    const tool = toolWords(name), { verb, objects } = tool;
    if (tool.effect !== "write" || !verb || calls.some(call => call.name === name) || reported.includes(shown(name)) || !claimsAction(sentence, tool)) continue;
    // Another tool may do the same under a different name: `create_booking` also books.
    if (ran.some(other => other.effect !== "read" && (other.verb === verb || other.objects.some(word => word.startsWith(verb.slice(0, 4)) || objects.includes(word))))) continue;
    if (drafts.some(draft => draft.said === sentence)) continue;
    drafts.push({ area: "claims", level: "problem", title: `The reply says it was done, but ${shown(name)} was never called`, detail: "The agent had this tool and did not use it in this run.", said: sentence, found: current.length ? `Tools called: ${[...new Set(current.map(call => call.name))].join(", ")}` : "No tools were called.",
      spanIds: spanId ? [spanId] : [], candidates: [isCalled(name)] });
  }
  const compared = steps.length ? `Compared the IDs, dates, times and numbers in the reply with ${plural(steps.length, "tool result")}.` : "The reply claims no action that the agent has a tool for.";
  const gap = tooLarge ? "The tool results are too large to compare with the reply." : lost ? `${plural(lost, "tool result")} ${lost === 1 ? "was" : "were"} not recorded in full, so the reply could not be compared.` : unreadable.modelCalls ? "Some model calls are too large to read, so the reply could not be compared with everything the agent saw."
    : !steps.length && !offered.size ? "The run called no tools, so there is nothing to compare the reply with." : null;
  return { drafts, clear: compared, gap };
}
