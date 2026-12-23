/**
 * Shows what filled each prompt and which blocks were sent again and again. Safe to use in the browser.
 *
 * Every block counts once: instructions and tool results keep their kind for the whole run. A user or assistant message is "new
 * text" in the first call that holds it and "conversation" after that. Sizes come from text length, because no tokenizer is used.
 * The result holds no prompt text. Find it through `firstSpanId` and `firstMessage`.
 */
import { UNAVAILABLE_EVIDENCE } from "./protocol";
import { ShortenedCopies, type Answer, type SentText } from "./shortened-copies";

export const ESTIMATE_NOTE = "Sizes are estimates from text length, about 4 bytes per token. The provider may count differently.";

export interface PromptMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content: string;
  /** For a tool result, when the trace links it to a call. */
  toolName?: string;
  /** Images and files, which have no text to measure. */
  otherParts?: number;
}
/** One real request to a model. Leave out SDK wrapper spans that repeat the prompt of the call inside them, or it counts twice. */
export interface ModelCall {
  spanId: string;
  /** Null when the prompt was not captured. */
  messages: readonly PromptMessage[] | null;
  /** False when the capture was cut short. */
  messagesComplete: boolean;
  /** The tool definitions as sent. Empty when the call had none, null when that was not captured. */
  toolDefinitions: string | null;
  /** Null unless the provider reported them. */
  inputTokens: number | null;
  cachedTokens: number | null;
}
export type BlockKind = "instructions" | "conversation" | "toolResults";
export type PromptSizes = Record<BlockKind | "newText", number>;
export interface PromptBlock {
  /** Valid within one result only. */
  id: string;
  kind: BlockKind;
  label: string;
  estimatedTokens: number;
  size: string;
  /** Counts from 1, in the order given. */
  firstCall: number;
  firstSpanId: string;
  /** Position in that call's messages, or null for tool definitions. */
  firstMessage: number | null;
  /** Null when part of the text is missing, so it cannot be told apart from another block. */
  timesSent: number | null;
  timesResent: number | null;
  /** True when a call that was not fully captured may have held it too. */
  atLeast: boolean;
  /** True when a value in the text was withheld or the text was shortened. */
  cut: boolean;
  sentence: string;
}
export interface CallFill {
  spanId: string;
  /** Estimated tokens. Null when the prompt was not captured, which is not the same as empty. */
  sizes: PromptSizes | null;
  /** In the order they were sent. */
  blocks: Array<{ id: string; as: keyof PromptSizes }>;
  reportedInputTokens: number | null;
  cachedTokens: number | null;
  cachedLabel: string | null;
  notes: string[];
}
export interface PromptFill { note: string; calls: CallFill[]; /** The most re-sent text first. */ blocks: PromptBlock[] }

/** Enough remaining text to recognise a block although one value in it was withheld. */
const MIN_RECOGNISABLE = 40;
const encoder = new TextEncoder();
const estimate = (text: string) => Math.ceil(encoder.encode(text).byteLength / 4);
const reported = (value: number | null | undefined) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
/** Built once. `toLocaleString` builds a new one for every number. */
const english = new Intl.NumberFormat("en-US");
const number = (value: number) => english.format(value);
const times = (count: number) => count === 1 ? "1 time" : `${number(count)} times`;

interface Piece { kind: BlockKind; label: string; subject: string; text: string; message: number | null }
function pieces({ messages, toolDefinitions }: ModelCall): Piece[] {
  const found = (messages ?? []).map(({ role, content, toolName }, message): Piece => {
    if (role === "system" || role === "developer") return { kind: "instructions", label: "Instructions", subject: "This instruction text", text: content, message };
    if (role === "tool") return { kind: "toolResults", label: toolName ? `Result of ${toolName}` : "Tool result", subject: toolName ? `The result of ${toolName}` : "This tool result", text: content, message };
    return { kind: "conversation", label: role === "user" ? "User message" : "Assistant message", subject: "This message", text: content, message };
  });
  if (toolDefinitions) found.unshift({ kind: "instructions", label: "Tool definitions", subject: "The tool definitions", text: toolDefinitions, message: null });
  return found.filter(piece => piece.text !== "");
}

/** One text under one label, wherever it was sent. */
interface Known extends SentText {
  label: string;
  index: number;
  calls: number[];
  estimatedTokens: number;
  recognisable: boolean;
  /** The same words sent twice in one prompt are two blocks, told apart by their order. */
  blocks: Source[];
  inThisCall: number;
}
interface Source { block: PromptBlock; subject: string; known: Known; calls: number[] }

/** `calls` in the order they started. */
export function promptFill(calls: readonly ModelCall[]): PromptFill {
  const labels = new Map<string, Map<string, Known>>(), sources: Source[] = [];
  function know(label: string, text: string): Known {
    let texts = labels.get(label);
    if (!texts) labels.set(label, texts = new Map());
    let known = texts.get(text);
    if (!known) {
      const cut = UNAVAILABLE_EVIDENCE.test(text);
      known = { label, index: texts.size, text, cut, calls: [], estimatedTokens: estimate(text), blocks: [], inThisCall: 0,
        recognisable: !cut || text.replace(new RegExp(UNAVAILABLE_EVIDENCE.source, "gi"), "").trim().length >= MIN_RECOGNISABLE };
      texts.set(text, known);
    }
    return known;
  }
  const isWhole = (call: ModelCall) => call.messages !== null && call.messagesComplete;
  const allWhole = calls.every(isWhole), allDefinitions = calls.every(call => call.messages !== null && call.toolDefinitions !== null);
  /** Counts captured prompts only, because a prompt that is missing does not interrupt a text. */
  let captured = 0;
  const sent = calls.map((call, index) => {
    if (call.messages === null) return null;
    const prompt = captured++;
    return { prompt, pieces: pieces(call).map(({ kind, label, subject, text, message }) => {
      const known = know(label, text), { estimatedTokens, recognisable, cut } = known;
      if (known.calls[known.calls.length - 1] !== prompt) { known.calls.push(prompt); known.inThisCall = 0; }
      const seen = recognisable ? known.blocks[known.inThisCall] : undefined;
      known.inThisCall++;
      const source = seen ?? { subject, known, calls: [], block: { id: `b${sources.length + 1}`, kind, label, estimatedTokens, size: `about ${number(estimatedTokens)} ${estimatedTokens === 1 ? "token" : "tokens"} (estimate)`,
        firstCall: index + 1, firstSpanId: call.spanId, firstMessage: message, timesSent: recognisable ? 0 : null, timesResent: null, atLeast: message === null ? !allDefinitions : !allWhole, cut, sentence: "" } };
      if (!seen) {
        sources.push(source);
        if (recognisable) known.blocks.push(source);
      }
      if (source.block.timesSent !== null) source.block.timesSent++;
      source.calls.push(prompt);
      return { source, isNew: kind === "conversation" && !seen };
    }) };
  });
  const copies = new Map([...labels].map(([label, texts]) => [label, new ShortenedCopies([...texts.values()])]));
  const nothing: Answer = { yes: false };
  const isCopy = sent.map(prompt => prompt?.pieces.map(({ source: { known }, isNew }) => isNew ? copies.get(known.label)!.sentBefore(known.index, prompt.prompt) : nothing));
  // A call that holds both sent two messages, not one message and its copy.
  const isElsewhere = sources.map(({ known, calls: held }) => copies.get(known.label)!.sentOutside(known.index, held));
  for (const each of copies.values()) each.settle();

  let gapBefore = false;
  const filled = calls.map((call, index): CallFill => {
    const reportedInputTokens = reported(call.inputTokens), cachedTokens = reported(call.cachedTokens), prompt = sent[index];
    const usage = { spanId: call.spanId, reportedInputTokens, cachedTokens, cachedLabel: cachedTokens === null ? null : `${number(cachedTokens)} cached tokens, reported by the provider` };
    if (call.messages === null || !prompt) {
      gapBefore = true;
      return { ...usage, sizes: null, blocks: [], notes: ["The prompt of this call was not captured."] };
    }
    const sizes: PromptSizes = { instructions: 0, conversation: 0, toolResults: 0, newText: 0 }, notes: string[] = [];
    let anyCut = false, maybeOld = false, maybeCopy = false;
    const blocks = prompt.pieces.map(({ source: { block, known }, isNew }, at): CallFill["blocks"][number] => {
      const couldBeCopy = isCopy[index]![at].yes;
      anyCut ||= known.cut;
      maybeOld ||= isNew && gapBefore;
      maybeCopy ||= couldBeCopy;
      const as = isNew && !gapBefore && !couldBeCopy && known.recognisable ? "newText" : block.kind;
      sizes[as] += known.estimatedTokens;
      return { id: block.id, as };
    });
    if (!call.messagesComplete) notes.push("Part of this prompt was not captured, so the sizes are too small.");
    if (call.toolDefinitions === null) notes.push("Tool definitions were not captured. If this call had any, the sizes are too small.");
    if (anyCut) notes.push("Some text was withheld or shortened, so the sizes are too small.");
    if (maybeOld) notes.push("An earlier prompt was not fully captured, so text that looks new may have been sent before. It is counted as conversation.");
    if (maybeCopy) notes.push("Some text could be a shortened copy of text in an earlier call. It is counted as conversation.");
    const others = call.messages.reduce((sum, { otherParts = 0 }) => sum + otherParts, 0);
    if (others) notes.push(others === 1 ? "1 image or file is not included in the sizes." : `${number(others)} images or files are not included in the sizes.`);
    gapBefore ||= !call.messagesComplete;
    return { ...usage, sizes, blocks, notes };
  });
  const blocks = sources.map(({ block, subject }, index) => {
    block.atLeast ||= isElsewhere[index].yes;
    const [were, pronoun] = block.label === "Tool definitions" ? ["were", "They"] : ["was", "It"];
    if (block.timesSent === null) { block.sentence = `${subject} ${were} withheld or shortened, so we cannot tell how often ${pronoun.toLowerCase()} ${were} sent.`; return block; }
    block.timesResent = block.timesSent - 1;
    block.sentence = `${subject} ${were} sent ${block.atLeast ? "at least " : ""}${times(block.timesSent)}. ${pronoun} ${block.atLeast ? `${were} first seen` : "first appeared"} in model call ${block.firstCall}.${block.cut && block.timesSent > 1 ? " The hidden parts could differ between calls." : ""}`;
    return block;
  });
  const weight = (block: PromptBlock) => block.estimatedTokens * (block.timesResent ?? 0);
  return { note: ESTIMATE_NOTE, calls: filled, blocks: blocks.sort((a, b) => weight(b) - weight(a) || b.estimatedTokens - a.estimatedTokens) };
}
