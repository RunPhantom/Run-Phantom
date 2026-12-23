import { Component, useMemo, useRef, useState, type ReactNode } from "react";
import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { math } from "@streamdown/math";
import { defaultRehypePlugins, parseMarkdownIntoBlocks, Streamdown } from "streamdown";
import { Copy, Check } from "lucide-react";
import { assertTreeWithinLimits, limitMaths, markdownHold, MAX_FORMULA_LENGTH, MAX_MATHS_LENGTH, MAX_REQUESTED_LENGTH, type TreeNode } from "../utils/markdown-guard";
import { escapeXmlTags, normalizeMarkdownBullets } from "../utils/markdown-normalize";
import { Button } from "./ui/button";

type Pluggable = NonNullable<React.ComponentProps<typeof Streamdown>["rehypePlugins"]>[number];

// Repairing unfinished syntax while text streams in rescans the whole text for every bracket.
const MAX_REPAIR_LENGTH = 8_000;

const MAX_BLOCKS = 500;
const FENCE = /^ {0,3}(?:`{3}|~{3})(?!\s*[m&])/i;
/**
 * Each block gets its own parser run and its own limits. One run is cheaper for thousands of tiny blocks, and counts the
 * maths in them together. A block with raw HTML always keeps its own run, because a tag that never closes can hide
 * everything after it.
 */
function splitBlocks(text: string): string[] {
  const blocks = parseMarkdownIntoBlocks(text);
  // A class attribute can turn raw HTML into maths. In a code block it is only text.
  const canHoldMaths = (block: string) => !FENCE.test(block) && /\$\$|[`~]{3}\s*[m&]|class(?:name)?\s*=/i.test(block);
  const lengthOf = (list: string[]) => list.filter(canHoldMaths).reduce((length, block) => length + block.length, 0);
  const maths = lengthOf(blocks), html = blocks.filter(block => block.includes("<"));
  if (blocks.length <= MAX_BLOCKS && maths <= MAX_FORMULA_LENGTH) return blocks;
  // The message is then shown as plain text.
  if (lengthOf(html.filter(block => /language-math|math-(?:display|inline)|\$\$/i.test(block))) > MAX_MATHS_LENGTH) throw new Error("Message has too much maths to format");
  if (html.length > 2 * MAX_BLOCKS) throw new Error("Message has too many parts to format");
  const runs: string[] = [];
  let joined = false;
  for (const block of blocks) {
    const alone = block.includes("<");
    if (joined && !alone) runs[runs.length - 1] += block; else runs.push(block);
    joined = !alone;
  }
  return runs;
}

const [katex, katexOptions] = math.rehypePlugin as [(options: object) => (tree: TreeNode, file: unknown) => void, object];

// Maths renders last, so this sees the finished tree.
function katexWithinLimits() {
  const render = katex({ ...katexOptions, strict: "ignore" });
  return (tree: TreeNode, file: unknown) => {
    limitMaths(tree);
    render(tree, file);
    assertTreeWithinLimits(tree);
  };
}

const plugins = { cjk, code, math: { ...math, rehypePlugin: katexWithinLimits as Pluggable } };

// Captured text is untrusted, and an image loads as soon as it renders, with no action from the reader.
const [harden, hardenOptions] = defaultRehypePlugins.harden as [Pluggable, Record<string, unknown>];
const rehypePlugins = Object.values({
  ...defaultRehypePlugins,
  harden: [harden, { ...hardenOptions, allowedImagePrefixes: [] }],
}) as Pluggable[];

function CodeBlock({ children, ...props }: React.HTMLAttributes<HTMLPreElement>) {
  const [copied, setCopied] = useState(false);
  const pre = useRef<HTMLPreElement>(null);

  const handleCopy = () => {
    navigator.clipboard.writeText(pre.current?.textContent ?? "");
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="group relative my-2 overflow-hidden rounded-sm border border-rp-line bg-rp-canvas-blue">
      <button
        type="button"
        aria-label={copied ? "Code copied" : "Copy code"}
        className="absolute right-2 top-2 grid min-h-7 min-w-7 place-items-center rounded-control border border-rp-line bg-rp-surface opacity-0 transition-[opacity,background-color] duration-250 ease-standard hover:bg-rp-wash focus-visible:opacity-100 group-hover:opacity-100"
        onClick={handleCopy}
      >
        {copied ? <Check aria-hidden="true" className="size-3 text-rp-success" /> : <Copy aria-hidden="true" className="size-3 text-rp-ink-muted" />}
      </button>
      <pre ref={pre} className="sb overflow-auto p-3 font-mono text-[12px] leading-5 text-rp-ink" {...props}>
        {children}
      </pre>
    </div>
  );
}

const components = {
  code: ({ children, className, ...props }: React.HTMLAttributes<HTMLElement>) => {
    if (className?.startsWith("language-")) {
      return <code className={className} {...props}>{children}</code>;
    }
    return (
      <code className="rounded-sm border border-rp-line-muted bg-rp-canvas-blue px-1 py-0.5 font-mono text-[0.88em] text-rp-ink"
        {...props}>
        {children}
      </code>
    );
  },
  pre: ({ children, ...props }: React.HTMLAttributes<HTMLPreElement>) => (
    <CodeBlock {...props}>{children}</CodeBlock>
  ),
};

const linkSafety = { enabled: true, allowedSchemes: ["http", "https", "mailto"] };

function PlainMessage({ text, note, onFormat }: { text: string; note: string; onFormat?: () => void }) {
  return (
    <div data-markdown-plain>
      <div role="note" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-sm border border-rp-line-muted bg-rp-canvas px-2.5 py-1.5 text-12 leading-5 text-rp-ink-soft">
        <span className="min-w-0">{note}</span>
        {onFormat && <Button type="button" size="sm" variant="outline" className="[@media(pointer:coarse)]:min-h-11" onClick={onFormat}>Show formatting anyway</Button>}
      </div>
      {/* The interface font's contextual forms make wrapping one long line of brackets take seconds. */}
      <div className="whitespace-pre-wrap break-words [font-variant-ligatures:none]">{text}</div>
    </div>
  );
}

class FormattingBoundary extends Component<{ text: string; children: ReactNode }, { text: string; failed: boolean }> {
  state = { text: this.props.text, failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: { text: string }, state: { text: string }) {
    return props.text === state.text ? null : { text: props.text, failed: false };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <PlainMessage text={this.props.text} note="Formatting is off because this message is too large or deeply nested to format." />;
  }
}

/** `source` is the captured text, for callers that change it before it is formatted. Plain text always shows the source. */
export function Markdown({ children, source = children }: { children: string; source?: string }) {
  const [requested, setRequested] = useState<string | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const cleaned = useMemo(
    () => children.length > MAX_REQUESTED_LENGTH ? children : normalizeMarkdownBullets(escapeXmlTags(children)), [children],
  );
  const hold = useMemo(() => markdownHold(cleaned), [cleaned]);
  // A streamed message only grows, so the request still applies to its longer text.
  const plain = hold === "unsafe" || (hold === "slow" && (requested === null || !children.startsWith(requested)));
  const format = () => {
    container.current?.focus();
    setRequested(children);
  };
  return (
    <div ref={container} tabIndex={hold ? -1 : undefined} className="outline-none">
      {plain ? (
        <PlainMessage
          text={source}
          note={`Formatting is off because this message is large or deeply nested.${hold === "slow" ? " Showing it may freeze the page for a while." : ""}`}
          onFormat={hold === "slow" ? format : undefined}
        />
      ) : (
        <FormattingBoundary text={source}>
          <div className="streamdown">
            <Streamdown
              plugins={plugins}
              rehypePlugins={rehypePlugins}
              linkSafety={linkSafety}
              components={components}
              parseIncompleteMarkdown={cleaned.length <= MAX_REPAIR_LENGTH}
              parseMarkdownIntoBlocksFn={splitBlocks}
            >
              {cleaned}
            </Streamdown>
          </div>
        </FormattingBoundary>
      )}
    </div>
  );
}
