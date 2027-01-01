import { canonical } from "./canonical";
import type { ReviewCall } from "./evidence";
import { commandIn, effectOf, isRunner, singular, words } from "./wording";

const KINDS = new Map(Object.entries({ test: "test", pytest: "test", vitest: "test", jest: "test", lint: "lint", linter: "lint", eslint: "lint", ruff: "lint", typecheck: "type", tsc: "type", mypy: "type", build: "build", compile: "build", ci: "ci" }));
const BESIDE = new Set("run rerun exec execute suite spec npm pnpm yarn bun cargo go unit integration e2e smoke all project app".split(" "));
const nameOf = (tool: string) => words(tool.split(/__|[./:]/).at(-1) || tool).map(singular);
/**
 * `run_tests` and `npm_lint` tell whether the work is good. When they fail, a file that is read afterwards does not make
 * up for it. `test_connection` and `run_speed_test` are other work, so every word of the name has to fit.
 */
export function isTrial(tool: string): boolean {
  const all = nameOf(tool);
  return all.some(word => KINDS.has(word)) && all.every(word => KINDS.has(word) || BESIDE.has(word));
}
/** `get_test_results` may hold the answer of `run_tests`, and so may any other check. */
export function namesTrial(failed: string, later: string): boolean {
  const kinds = new Set(nameOf(failed).map(word => KINDS.get(word)));
  return isTrial(later) || nameOf(later).some(word => kinds.has(KINDS.get(word) ?? word));
}

/** After one of these a command runs on other code, or in another folder. A word too many only keeps a finding. */
const SWITCHES_CODE = /\b(?:git|gh)\b[^;&|\n]{0,200}\b(?:stash|checkout|co|switch|reset|restore|bisect|revert)\b|\bworktree\b|\b(?:checkout|switch|change|reset|restore)\b.{0,20}\b(?:branch|commit|revision|checkpoint)\b|\buse[ -]context\b|\b(?:activate|open|switch)\b.{0,20}\b(?:project|workspace)\b/i, CHANGES_FOLDER = /\b(?:cd|pushd|popd|chdir|(?:set|push|pop)-location)\b|\b(?:change|set) (?:\w{1,20} )?(?:dir|directory|folder|cwd)\b/i;
/** The whole end of a tool name, because `load_project_notes` and `set_project_name` switch nothing. */
const PROJECT_TOOL = /\b(?:select|set|load|change|use) (?:(?:to|active|current|default) )?(?:project|workspace)$/;
/** Matched from the start of a command, because a search or a commit message can hold the same words. */
const PROJECT_COMMAND = /^(?:(kubectl) (?:-\S+ )*config set-context (?:\S+ )*--current\b|(kube(?:ctx|ns)) (?:-|[^\s=-][^\s=]*)$|(docker) context use \S|(gcloud) (?:-\S+ )*config (?:set (?:core\/)?project|configurations activate) \S|(terraform|tofu) (?:-\S+ )*workspace (?:select|new) |(az) account set |(?:(?:npx|bunx) (?:-\S+ )*)?(supabase)(?:@\S+)? link\b)/;
/** What the call switches, each with its new value. Two calls with the same value leave the project as it was. */
function projectsIn(name: string, args: unknown): Array<[what: string, value: string]> {
  if (PROJECT_TOOL.test(words(name).join(" "))) return [["tool", canonical(args)]];
  const command = isRunner(name) ? commandIn(args) : undefined;
  if (!command || command.length > 20_000) return [];
  // A separator inside quotes starts no command, and neither does a line of a here-document.
  const plain = command.split("<<")[0].replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, text => text.slice(1, -1).replace(/[;&|<>\s]/g, "_")).replace(/\d?&?>{1,2}(?:&\d|[ \t]*[^\s;&|]+)/g, " ");
  return plain.split(/[;&|\n]/).flatMap((part): Array<[string, string]> => {
    const parts = part.trim().split(/\s+/), start = parts.findIndex(word => !/^\w+=/.test(word)), text = start < 0 ? "" : parts.slice(start).join(" ");
    const what = /\s(?:--help|-h)(?!\S)/.test(text) ? undefined : PROJECT_COMMAND.exec(text)?.slice(1).find(Boolean);
    return what ? [[what, text]] : [];
  });
}
/** The failing test may be gone with it. */
const REMOVES = /(?<!-)\b(?:rm(?:dir|tree)?(?:sync)?|rimraf|unlink\w{0,10}|mv|del|erase|ri|trash|os\.remove|(?:re)?move-item)\b|\s-delete\b|\bgit\b[^;&|\n"']{0,200}\sclean(?!\S)/i;
/** The same for a tool that is no shell. Only whole words of its name and whole values count, because an edit holds code such as `del cache[key]`. */
const TAKES_AWAY = /"(?:delete|remove|unlink|erase|trash|move|rename|rm|rmdir|del|clean)(?:[ _-]?(?:files?|paths?|tests?|folders?|dir(?:ectory)?))?"|\*\*\* (?:Delete File|Move to):|\+\+\+ \/dev\/null/i;
/** Tools such as `git_stash` count as well, and so does a shell whose input was not recorded. */
export function moves({ name, args, argsKnown }: ReviewCall): { code: boolean; folder: boolean; removes: boolean; projects: ReturnType<typeof projectsIn> } {
  const all = words(name), git = all.includes("git") || all.includes("gh"), text = `${all.join(" ")} ${git ? canonical(args) : commandIn(args) ?? (isRunner(name) ? canonical(args) : "")}`, unknown = !argsKnown && isRunner(name);
  return { code: unknown || SWITCHES_CODE.test(text), folder: unknown || CHANGES_FOLDER.test(text), removes: unknown || REMOVES.test(text) || TAKES_AWAY.test(canonical([all, args])), projects: projectsIn(name, args) };
}
/** What does not change the work of a command. Other pipes stay, because `head` and `grep` may cut off the failure. */
const ONLY_SHOWS = /\s2>\s?(?:&1|\/dev\/null)(?=\s|$)|\s?\|\s*tail(?:\s+-(?:n\s?)?\d+)?(?=\s*(?:$|[;&]))|\s?;\s*echo\s+["']?[a-z_ :=]*\$\?["']?(?=\s*(?:$|;))/gi;
const NONE_FAILED = /(?<![\d.,])\b(?:0|no) (?:\w{1,20} )?(?:fail(?:ed|ing|ures?)?|errors?|issues?|interrupted|cancell?ed)\b|\b(?:fail(?:ed|ing|ures?)?|errors?|interrupted|cancell?ed|aborted|killed|timed_?out)"?\s*[:=]\s*(?:0\b(?!\.)|null\b|false\b|\[\])|^[^\w\n]{0,4}(?:fail|cancelled) 0$/gim;
const TROUBLE = /fail|errors?\b|\berr!|\bnot (?:ok|met)\b|\bdid not\b|exit(?:ed)?(?:[ _-]?(?:with|code|status)){0,2}["' :=(]{1,9}-?0*[1-9]|(?:code|status|\brc)["' :=(]{1,9}-?(?:[1-9]\d?|1\d\d|255)\b|^\W{0,4}0*[1-9]\d*\W{0,4}$|\btraceback\b|\bpanic|\btimed?[ _-]?out|\b(?:killed|aborted|terminated|interrupted|cancell?ed)\b|\bsegmentation fault|\bcore dumped|\bissues? found\b|\bwould (?:be )?reformat|\[warn\]|[✗✘✖×]/im;
/** All that a runner prints from its first count to its end. Any other word may be the next part of the command that failed, or a run that was stopped. */
const SUMMARY = new Set("pass passed passing test tests suite suites file files snapshot snapshots total time duration duration_ms start at s ms m in ran all across expect calls skip skipped todo pending ignored measured filtered out deselected warning warnings estimated finished running result ok transform setup import collect environment prepare exit exited with code status exit_code exitcode rc completed success true stdout stderr output ℹ".split(" "));
const NAMES_FILES = /^Ran all test suites.*$|^ {0,9}Doc-tests .*$/gim;
const onlySums = (text: string) => { const first = text.search(new RegExp(PASSED, "im")); return first >= 0 && (text.slice(text.lastIndexOf("\n", first) + 1).replace(NAMES_FILES, "").match(/[\p{L}_]+/gu) ?? []).every(word => SUMMARY.has(word.toLowerCase())); };
/** Such a run does not tell how many tests there are, so a later one that passes may have lost the failing one. `cargo` starts no further test program after one that failed. */
const STOPS_EARLY = /\bstopp(?:ing after|ed early)\b|\bbail|\s-x\b|-(?:maxfail|max-failures|exitfirst|fail-?fast)\b|\bcargo\b[^;&|\n]{0,200}\s(?:t|test|nextest)\b|\btest result: FAILED\b/i, RUNS_ALL = /--no-(?:fail-?fast|bail)\b/;
const PASSED = /(?<![\d.,/]|\bof )\b([1-9]\d{0,6}) (?:\w{1,20} )?pass(?:ed|ing)?\b|\bpass(?:ed|ing)"?\s*[:=]\s*([1-9]\d{0,6})\b|^[^\w\n]{0,4}pass (\d{1,7})$/gim;
const FAILED = /\b([1-9]\d{0,6}) (?:\w{1,20} )?fail(?:ed|ing|ures?)?\b|\bfail(?:ed|ing|ures?)"?\s*[:=]\s*([1-9]\d{0,6})\b/gi;
/** They count the same tests a second time. */
const COUNTS_FILES = /^[ \t]*Test (?:Suites|Files)\b.*$/gim;
const LEFT_OUT = /\b([1-9]\d{0,6}) (?:tests? )?(?:skip(?:ped)?|todo|pending|ignored|disabled|cancelled|deselected|filtered out)\b|\b(?:skip(?:ped)?|todo|pending|ignored|disabled|cancelled)"?\s*[:=]\s*([1-9]\d{0,6})\b|^[^\w\n]{0,4}(?:skip(?:ped)?|todo|cancelled) (\d{1,7})$/gim;
const most = (text: string, rule: RegExp) => [...text.matchAll(rule)].reduce((high, match) => Math.max(high, Number(match[1] ?? match[2] ?? match[3])), 0);
/** The total of a test runner: "1 fail", "Tests: 1 failed, 4 passed", "ℹ fail 1", "1 error in 0.2s", "FAILED (failures=1)". In "✓ retries 3 failed uploads" other words stand around the number. */
const TOTAL = /(?:^|[,;|:=(]|\b(?:tests|files|suites))[ \t=]{0,40}(\d{1,7}) (?:(?:tests?|specs?|suites?|examples?) )?(?:fail(?:ed|ing|ures?)?|errors?)(?=[ \t=]{0,40}(?:$|[,;|).]| in \d))|^[^\w\n]{0,4}fail (\d{1,7})$|(?:^|[,;|(])[ \t]{0,40}fail(?:ed|ures?)[ \t]?[:=][ \t]{0,40}(\d{1,7})(?=[ \t]{0,40}(?:$|[,;|)]))/gi, PASSES = /\b\d{1,7} (?:tests? )?pass(?:ed|ing)?\b|^[^\w\n]{0,4}pass \d{1,7}$|^(?:ok|pass)\b/i;

/**
 * Whether the result says that tests failed, or null when it does not tell. A program under test may print "3 failed" as well,
 * so the last line with a total decides. Fields that contradict each other, and lists, which may hold older runs, tell nothing.
 */
export function reports(result: unknown): boolean | null {
  if (typeof result === "string") {
    for (const line of result.split("\n").reverse()) {
      const totals = [...line.trim().matchAll(TOTAL)];
      if (totals.length || PASSES.test(line.trim())) return totals.some(total => Number(total[1] ?? total[2] ?? total[3]) > 0);
    }
    return null;
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const told = new Set(Object.entries(result).map(([key, value]) => /^fail(?:ed|ures?)$/i.test(key) && typeof value === "number" ? value > 0
    : typeof value === "string" && /^(?:status|state|result|conclusion|outcome)$/i.test(key) && !/^(?:completed?|finished|done)$/i.test(value) ? /^fail(?:ed|ure|ing)$/i.test(value) : reports(value)));
  return told.has(true) ? told.has(false) ? null : true : told.has(false) ? false : null;
}

export interface Trial {
  /** Two calls with the same one ran the same check for the same agent. Null when the input does not tell. */
  identity: string | null;
  /** The command goes to its folder itself. */
  pinned: boolean;
  passed: number; failed: number;
  /** How many totals of passed tests it shows. A command can start several test programs and stop after the first. */
  programs: number;
  /** Tests that were skipped or are still to be written. */
  leftOut: number;
  /** The total of the result counts a failure. */
  reportsFailure: boolean;
  /** The result counts tests that passed, and nothing in it hints at a failure or is unknown after the count. */
  passes: boolean;
  stopsEarly: boolean;
  /** It may show a failure. What `git` and `cat` print is mostly the code itself, so there only a count says so. */
  trouble: boolean;
}
export function readTrial({ name, agent, args, argsKnown, result, resultKnown, partial, doubtful, failure }: ReviewCall): Trial {
  const text = typeof result === "string" ? result : canonical(result).replace(/\\[nrt]/g, "\n"), rest = text.replace(NONE_FAILED, " "), trial = isTrial(name), input = commandIn(args), command = input?.replace(/[^\S\n]+/g, " ").replace(ONLY_SHOWS, "").trim();
  // A shell takes a description and a time limit beside its command, and its folder has to be the same.
  const beside = args && typeof args === "object" ? Object.entries(args).filter(([key, value]) => value !== input && !/^(?:description|timeout(?:_?ms)?)$/i.test(key)) : [];
  const looks = !trial && (effectOf(name, args) === "read" || !!command && command.split(/&&|[;\n]/).every(part => /^\s*(?:git|cd)\b[^|]*$/.test(part)));
  const reportsFailure = reports(result) === true, clean = !TROUBLE.test(rest);
  return { identity: !argsKnown ? null : trial ? canonical([agent, name, args]) : isRunner(name) && command ? canonical([agent, name, command, Object.fromEntries(beside)]) : null, pinned: /^cd [/~]/.test(command ?? ""),
    passed: most(text, PASSED), failed: most(rest, FAILED), programs: text.replace(COUNTS_FILES, "").match(PASSED)?.length ?? 0, leftOut: most(text, LEFT_OUT), reportsFailure, passes: clean && onlySums(rest), stopsEarly: !RUNS_ALL.test(input ?? "") && STOPS_EARLY.test(`${words(name).join(" ")} ${input ?? ""}\n${text}`), trouble: failure !== null || doubtful !== null || !!partial || reportsFailure || !looks && !(clean && resultKnown) };
}
