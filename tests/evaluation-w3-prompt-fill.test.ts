import { describe, expect, test } from "bun:test";
import { ESTIMATE_NOTE, promptFill, type ModelCall, type PromptMessage } from "../src/evaluations/prompt-fill";

const system: PromptMessage = { role: "system", content: "s".repeat(400) }, user: PromptMessage = { role: "user", content: "u".repeat(40) };
const reply: PromptMessage = { role: "assistant", content: "a".repeat(80) }, orders: PromptMessage = { role: "tool", content: "o".repeat(4000), toolName: "list_orders" };
let id = 0;
const call = (messages: PromptMessage[] | null, changes: Partial<ModelCall> = {}): ModelCall =>
  ({ spanId: `m${++id}`, messages, messagesComplete: true, toolDefinitions: "", inputTokens: null, cachedTokens: null, ...changes });

describe("what each call holds", () => {
  test("splits into instructions, conversation, tool results and new text", () => {
    const { calls } = promptFill([call([system, user]), call([system, user, reply, orders]), call([system, user, reply, orders, { role: "user", content: "n".repeat(20) }])]);
    expect(calls.map(item => item.sizes)).toEqual([
      { instructions: 100, conversation: 0, toolResults: 0, newText: 10 }, { instructions: 100, conversation: 10, toolResults: 1000, newText: 20 }, { instructions: 100, conversation: 30, toolResults: 1000, newText: 5 },
    ]);
  });
  test("tool definitions and developer messages are instructions", () => {
    const { calls, blocks } = promptFill([call([{ role: "developer", content: "d".repeat(40) }], { toolDefinitions: "t".repeat(80) })]);
    expect(calls[0].sizes).toMatchObject({ instructions: 30, newText: 0 });
    expect(blocks.map(block => block.label).sort()).toEqual(["Instructions", "Tool definitions"]);
  });
  test("sizes are marked as estimates and never replaced by the reported total", () => {
    const fill = promptFill([call([user], { inputTokens: 900 })]);
    expect(fill.note).toBe(ESTIMATE_NOTE);
    expect(ESTIMATE_NOTE).toContain("estimate");
    expect(fill.calls[0]).toMatchObject({ sizes: { newText: 10 }, reportedInputTokens: 900 });
    expect(fill.blocks[0].size).toBe("about 10 tokens (estimate)");
  });
  test("text outside English is sized by bytes", () => expect(promptFill([call([{ role: "user", content: "注文" }])]).calls[0].sizes!.newText).toBe(2));
});

describe("where a block came from", () => {
  test("shows the first call and how often it was sent", () => {
    const calls = [call([system, user]), ...Array.from({ length: 9 }, () => call([system, user, orders]))];
    const { blocks } = promptFill(calls), block = blocks.find(item => item.kind === "toolResults")!;
    expect(block).toMatchObject({ firstCall: 2, firstSpanId: calls[1].spanId, firstMessage: 2, timesSent: 9, timesResent: 8, atLeast: false, sentence: "The result of list_orders was sent 9 times. It first appeared in model call 2." });
    expect(blocks[0]).toBe(block);
  });
  test("the same text twice in one call is two blocks", () => {
    const ok: PromptMessage = { role: "user", content: "ok" }, { blocks, calls } = promptFill([call([ok]), call([ok, reply, ok])]);
    expect(blocks.filter(block => block.estimatedTokens === 1).map(block => [block.firstCall, block.timesSent])).toEqual([[1, 2], [2, 1]]);
    expect(calls[1].sizes).toMatchObject({ conversation: 1, newText: 21 });
    expect(blocks.every(block => !block.atLeast)).toBe(true);
  });
  test("the same text from another role or tool is another block", () => {
    const { blocks } = promptFill([call([{ ...orders, content: "[]" }, { ...orders, content: "[]", toolName: "search" }, { role: "user", content: "[]" }])]);
    expect(blocks).toHaveLength(3);
  });
  test("each call points at its blocks, and no text or fingerprint of it is returned", () => {
    const marker = ["private", "refund", "note"].join(" "), fill = promptFill([call([system, { role: "user", content: marker }])]);
    expect(fill.calls[0].blocks.map(({ id: block }) => fill.blocks.find(item => item.id === block)!.kind)).toEqual(["instructions", "conversation"]);
    expect(JSON.stringify(fill)).not.toContain(marker);
    expect(fill.blocks.every(block => /^b\d+$/.test(block.id))).toBe(true);
  });
});

describe("missing evidence", () => {
  test("a call without captured messages has no sizes, and counts become a minimum", () => {
    const { calls, blocks } = promptFill([call([user]), call(null), call([user])]);
    expect(calls[1]).toMatchObject({ sizes: null, blocks: [], notes: ["The prompt of this call was not captured."] });
    expect(blocks[0]).toMatchObject({ timesSent: 2, atLeast: true, sentence: "This message was sent at least 2 times. It was first seen in model call 1." });
  });
  test("text first seen after a gap may be older, so it is not called new", () => {
    expect(promptFill([call(null), call([user])]).calls[1]).toMatchObject({ sizes: { newText: 0, conversation: 10 }, notes: ["An earlier prompt was not fully captured, so text that looks new may have been sent before. It is counted as conversation."] });
  });
  test("a prompt that was cut short says so", () => {
    const { calls, blocks } = promptFill([call([user], { messagesComplete: false })]);
    expect(calls[0].notes).toContain("Part of this prompt was not captured, so the sizes are too small.");
    expect(blocks[0].atLeast).toBe(true);
  });
  test("two withheld texts are not taken for the same one", () => {
    const hidden: PromptMessage = { role: "tool", content: "[REDACTED]", toolName: "lookup" }, { blocks, calls } = promptFill([call([hidden]), call([hidden])]);
    expect(blocks.map(block => [block.timesSent, block.sentence])).toEqual([[null, "The result of lookup was withheld or shortened, so we cannot tell how often it was sent."], [null, "The result of lookup was withheld or shortened, so we cannot tell how often it was sent."]]);
    expect(calls[0].notes).toContain("Some text was withheld or shortened, so the sizes are too small.");
  });
  test("a long text with one withheld value can still be followed", () => {
    const long: PromptMessage = { role: "system", content: `${"Always ask before refunding. ".repeat(4)}${["K", "ey"].join("")}: [REDACTED]` };
    expect(promptFill([call([long]), call([long])]).blocks).toMatchObject([{ timesSent: 2, cut: true }]);
  });
  test("tool definitions that were not captured make their count a minimum and the sizes too small", () => {
    const definitions = "t".repeat(4000), { calls, blocks } = promptFill([call([user], { toolDefinitions: definitions }), call([user], { toolDefinitions: null, inputTokens: 9000 })]);
    expect(blocks.find(block => block.label === "Tool definitions")).toMatchObject({ timesSent: 1, atLeast: true, sentence: "The tool definitions were sent at least 1 time. They were first seen in model call 1." });
    expect(blocks.find(block => block.label === "User message")).toMatchObject({ timesSent: 2, atLeast: false });
    expect(calls.map(item => item.notes)).toEqual([[], ["Tool definitions were not captured. If this call had any, the sizes are too small."]]);
    // Whether the messages were whole says nothing about the definitions.
    expect(promptFill([call([user], { toolDefinitions: definitions, messagesComplete: false })]).blocks.find(block => block.label === "Tool definitions")!.atLeast).toBe(false);
    expect(promptFill([call([user], { toolDefinitions: definitions }), call(null, { toolDefinitions: definitions })]).blocks.find(block => block.label === "Tool definitions")!.atLeast).toBe(true);
  });
  test("texts that match only where they can be seen are not called the same text", () => {
    const record: PromptMessage = { role: "tool", toolName: "lookup", content: "Customer record. Name: [REDACTED]. Full address, order list and loyalty history follow." };
    expect(promptFill([call([record]), call([record])]).blocks[0].sentence).toBe("The result of lookup was sent 2 times. It first appeared in model call 1. The hidden parts could differ between calls.");
    expect(promptFill([call([record])]).blocks[0].sentence).not.toContain("could differ");
    expect(promptFill([call([user]), call([user])]).blocks[0].sentence).not.toContain("could differ");
  });
  test("a shortened copy of earlier text is not called new, and neither count is exact", () => {
    const text = "Please refund order 249 because it arrived broken, and tell me when it is done.", whole: PromptMessage = { role: "user", content: text }, short: PromptMessage = { role: "user", content: `${text.slice(0, 50)}[TRUNCATED]` };
    for (const [first, second] of [[whole, short], [short, whole], [short, { role: "user", content: `${text.slice(0, 45)}[TRUNCATED]` }]] as const) {
      const { calls, blocks } = promptFill([call([first]), call([second])]);
      expect(calls[1].sizes).toMatchObject({ newText: 0, conversation: blocks.find(block => block.firstCall === 2)!.estimatedTokens });
      expect(calls[1].notes).toContain("Some text could be a shortened copy of text in an earlier call. It is counted as conversation.");
      expect(blocks.map(block => [block.timesSent, block.atLeast])).toEqual([[1, true], [1, true]]);
    }
  });
  test("a shortened text that cannot be a copy stays new", () => {
    const text = "Please refund order 249 because it arrived broken, and tell me when it is done.", whole: PromptMessage = { role: "user", content: text }, short: PromptMessage = { role: "user", content: `${text.slice(0, 50)}[TRUNCATED]` };
    const other = promptFill([call([whole]), call([{ role: "user", content: "Now cancel order 250, which has not been shipped yet. [TRUNCATED]" }])]);
    expect(other.calls[1].sizes!.newText).toBeGreaterThan(0);
    expect(other.blocks.every(block => !block.atLeast)).toBe(true);
    for (const message of [{ ...short, role: "assistant" as const }, { ...short, content: `${text.slice(0, 50)}[TRUNCATED] Thanks a lot for the quick help.` }]) {
      const { calls, blocks } = promptFill([call([whole]), call([message])]);
      expect(calls[1].sizes!.newText).toBeGreaterThan(0);
      expect(blocks.every(block => !block.atLeast)).toBe(true);
    }
    // The whole text is in the second call as well, so the shortened one is a further message.
    const both = promptFill([call([whole]), call([whole, short])]);
    expect(both.calls[1].sizes!.newText).toBeGreaterThan(0);
    expect(both.blocks.find(block => !block.cut)).toMatchObject({ timesSent: 2, atLeast: false });
  });
  test("a tool result that was fully withheld could be any earlier one", () => {
    const { blocks } = promptFill([call([orders]), call([{ ...orders, content: "[TRUNCATED]" }])]);
    expect(blocks.find(block => !block.cut)).toMatchObject({ timesSent: 1, atLeast: true });
  });
  test("images and files are named, not sized", () => {
    expect(promptFill([call([{ ...user, otherParts: 2 }])]).calls[0].notes).toEqual(["2 images or files are not included in the sizes."]);
  });
  test("cached tokens appear only when the provider reported them", () => {
    const cached = [null, undefined, NaN, -1, 1.5, 0, 640].map(cachedTokens => promptFill([call([user], { cachedTokens: cachedTokens as number | null })]).calls[0]);
    expect(cached.map(item => item.cachedTokens)).toEqual([null, null, null, null, null, 0, 640]);
    expect(cached.map(item => item.cachedLabel)).toEqual([null, null, null, null, null, "0 cached tokens, reported by the provider", "640 cached tokens, reported by the provider"]);
  });
  test("no calls gives an empty result", () => expect(promptFill([])).toMatchObject({ calls: [], blocks: [] }));
});

/** The two rules about shortened copies, written out pair by pair. Slow, and right by reading. */
const MARK = /\[(?:REDACTED|TRUNCATED|UNSERIALIZABLE|CIRCULAR|UNAVAILABLE)\]|__REDACTED__/gi;
function couldBeCopy(a: string, b: string): boolean {
  const ends = (text: string) => {
    const marks = [...text.matchAll(MARK)], last = marks.at(-1);
    return last ? { head: text.slice(0, marks[0].index), tail: text.slice(last.index + last[0].length) } : null;
  };
  const left = ends(a), right = ends(b);
  if (!left || !right) return left ? b.startsWith(left.head) && b.endsWith(left.tail) : right ? a.startsWith(right.head) && a.endsWith(right.tail) : false;
  return (left.head.startsWith(right.head) || right.head.startsWith(left.head)) && (left.tail.endsWith(right.tail) || right.tail.endsWith(left.tail));
}
function expectPairwise(calls: ModelCall[]): { copies: number; minimums: number } {
  const fill = promptFill(calls), known = new Map(fill.blocks.map(block => [block.id, block])), held = new Map<string, Set<number>>(), texts = new Map<string, string>();
  const words = calls.map(({ messages }) => (messages ?? []).filter(message => message.content !== "").map(message => ({ text: message.content, role: `${message.role} ${message.role === "tool" ? message.toolName ?? "" : ""}` })));
  fill.calls.forEach((item, at) => item.blocks.forEach(({ id: block }, index) => {
    held.set(block, (held.get(block) ?? new Set()).add(at));
    texts.set(block, words[at][index].text);
  }));
  let copies = 0, minimums = 0;
  fill.calls.forEach((item, at) => {
    const earlier = words.slice(0, at).flat(), sent = new Set<string>();
    let any = false;
    item.blocks.forEach(({ id: block, as }, index) => {
      const mine = words[at][index], first = known.get(block)!.firstCall === at + 1 && !sent.has(block);
      sent.add(block);
      if (!first || !/user|assistant/.test(mine.role)) return;
      const copy = earlier.some(other => other.role === mine.role && couldBeCopy(mine.text, other.text) && !words[at].some(here => here.role === other.role && here.text === other.text));
      const recognisable = known.get(block)!.timesSent !== null;
      any ||= copy;
      if (copy) copies++;
      if ((as === "newText") !== (!copy && recognisable)) throw new Error(`Call ${at + 1}, message ${index + 1} is ${as} in ${JSON.stringify(words)}`);
    });
    expect(item.notes.some(note => note.startsWith("Some text could be a shortened copy"))).toBe(any);
  });
  for (const block of fill.blocks) {
    const mine = held.get(block.id)!, text = texts.get(block.id)!;
    const least = fill.blocks.some(other => other !== block && other.label === block.label && couldBeCopy(text, texts.get(other.id)!) && [...held.get(other.id)!].some(at => !mine.has(at)));
    if (least) minimums++;
    if (block.atLeast !== least) throw new Error(`${block.id} ${JSON.stringify(text)} should ${least ? "" : "not "}be a minimum in ${JSON.stringify(words)}`);
  }
  return { copies, minimums };
}

test("gives the same answer as comparing every pair", () => {
  let seed = 11;
  const random = (count: number) => (seed = (seed * 48271) % 2147483647) % count, pick = <T>(items: readonly T[]) => items[random(items.length)];
  const long = "refund order 249 because it arrived broken";
  const text = (): string => {
    const word = () => Array.from({ length: random(4) }, () => pick(["a", "b", "ab", "\ud83d\ude00", "\ude00"])).join("");
    const whole = `${word()}${pick(["", long])}${word()}`;
    if (!random(3)) return whole;
    return `${pick([word(), whole])}${pick(["[REDACTED]", "[TRUNCATED]", "[truncated] x [REDACTED]"])}${pick(["", word(), whole])}`;
  };
  let copies = 0, minimums = 0;
  for (let round = 0; round < 4000; round++) {
    const pool = Array.from({ length: 2 + random(9) }, (): PromptMessage => ({ role: pick(["user", "user", "user", "assistant", "tool"] as const), content: text() }));
    const history: PromptMessage[] = [], calls = Array.from({ length: 1 + random(7) }, () => {
      if (round % 2) return call(Array.from({ length: random(6) }, () => pick(pool)));
      history.push(...Array.from({ length: random(3) }, () => pick(pool)));
      return call(random(5) ? [...history] : history.slice(random(history.length + 1)));
    });
    const seen = expectPairwise(calls);
    copies += seen.copies; minimums += seen.minimums;
  }
  expect(copies).toBeGreaterThan(1000);
  expect(minimums).toBeGreaterThan(1000);
});

test("gives the same answer as comparing every pair when starts and ends are nested", () => {
  let seed = 23;
  const random = (count: number) => (seed = (seed * 48271) % 2147483647) % count;
  const documents = ["refund order 249 because it arrived broken, then write to the customer", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"];
  let copies = 0, minimums = 0;
  for (let round = 0; round < 3000; round++) {
    const text = () => {
      const document = documents[random(2)], start = random(30), end = random(30);
      return random(6) ? `${document.slice(0, start)}[TRUNCATED]${document.slice(document.length - end)}` : `${document.slice(0, 20 + start)}${document.slice(document.length - 20 - end)}`;
    };
    const pool = Array.from({ length: 3 + random(12) }, (): PromptMessage => ({ role: random(4) ? "user" : "tool", content: text() }));
    const seen = expectPairwise(Array.from({ length: 1 + random(9) }, (_, index) => call(round % 3 ? Array.from({ length: random(6) }, () => pool[random(pool.length)]) : pool.filter((_, at) => at % 3 === index % 3 || !random(3)))));
    copies += seen.copies; minimums += seen.minimums;
  }
  expect(copies).toBeGreaterThan(1000);
  expect(minimums).toBeGreaterThan(1000);
});

describe("long runs", () => {
  const story = "It arrived broken and the customer would like the money back before the weekend, if that is possible at all.";
  const big = Array.from({ length: 1000 }, (_, index) => String(index * 7919 % 99_991).padStart(5, "x")).join("");
  const clipped = (document: number, kept: number): PromptMessage => {
    const text = `Document ${document}. ${big} ${document} end`;
    return { role: "tool", toolName: "read_file", content: `${text.slice(0, kept)}[TRUNCATED]${text.slice(-kept)}` };
  };
  const shapes: Record<string, (index: number) => string> = {
    "one message in ten shortened": index => `Order ${index}: ${story}`.slice(0, index % 10 ? undefined : 60) + (index % 10 ? "" : "[TRUNCATED]"),
    "every message shortened": index => `Order ${index}: ${story.slice(0, 60)}[TRUNCATED]`,
    "every message shortened after the same start": index => `${story} [REDACTED] order ${index}.`,
    "every message shortened in the middle, with few starts and ends": index => `${story} ${index % 140}, [REDACTED] ${Math.floor(index / 140)}, ${story}`,
    "every message without a start or an end": index => `[REDACTED] ${index} ${story}[TRUNCATED]`,
    "many share a start, many others an end, and the rest both": index => [`Start ${story} [REDACTED] ${index}`, `${index} ${story}[REDACTED] End`, `Start ${story} ${index}[REDACTED]${index} End`][index % 3],
    "nested starts and ends of one text": index => `${big.slice(0, index % 141)}[REDACTED]${big.slice(5000 - Math.floor(index / 141))}`,
    "ever longer starts of four texts": index => `U${index % 4} ${big.slice(0, Math.floor(index / 4))}[TRUNCATED]`,
    "ever longer ends of four texts": index => `[TRUNCATED]${big.slice(5000 - Math.floor(index / 4))} U${index % 4}`,
    "longer starts with shorter ends": index => `${big.slice(0, index % 2500)}[REDACTED] ${index % 8} ${big.slice(2500 + index % 2500)}`,
    "no message shortened": index => `Order ${index}: ${story}`,
  };
  const best = (calls: ModelCall[]) => Math.min(...Array.from({ length: 3 }, () => { const start = performance.now(); promptFill(calls); return performance.now() - start; }));
  for (const [name, shape] of Object.entries(shapes)) test(`10,000 calls with 20,000 different messages: ${name}`, () => {
    const calls = Array.from({ length: 10_000 }, (_, index) => call([{ role: "user", content: shape(index * 2) }, { role: "user", content: shape(index * 2 + 1) }]));
    expect(best(calls)).toBeLessThan(1000);
  }, 200_000);
  for (const [calls, documents] of [[1000, 1], [2000, 1], [10_000, 20]]) test(`${calls} calls that clip ${documents} long results to another length each time`, () => {
    expect(best(Array.from({ length: calls }, (_, index) => call([{ role: "system", content: "You help." }, clipped(index % documents, 200 + Math.floor(index / documents))])))).toBeLessThan(1000);
  }, 400_000);
  test("two agents that take turns, each with its own clipped results", () => {
    // Every text is interrupted by the calls of the other agent.
    const calls = Array.from({ length: 1000 }, (_, index) => call(Array.from({ length: 100 }, (_, at) => clipped(0, 200 + 2 * (Math.floor(index / 20) * 20 + at) + index % 2))));
    expect(best(calls)).toBeLessThan(1000);
  }, 400_000);
  test("many messages in few calls", () => {
    const messages = (from: number) => Array.from({ length: 10_000 }, (_, index): PromptMessage => ({ role: "user", content: shapes["every message without a start or an end"](from + index) }));
    const old = messages(0);
    expect(best([call(old), call([...old, ...messages(10_000)])])).toBeLessThan(1000);
  }, 200_000);
  test("a history that every call sends again", () => {
    const history = Array.from({ length: 1000 }, (_, index): PromptMessage => ({ role: "user", content: shapes["one message in ten shortened"](index) }));
    expect(best(history.map((_, index) => call(history.slice(0, index + 1))))).toBeLessThan(1000);
  }, 200_000);
});
