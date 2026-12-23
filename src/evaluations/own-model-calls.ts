import { AGENT_NAME_KEYS } from "../run-agent";
import type { ToolEvidenceSpan } from "./requested-tools";
import { firstText, object, parseWhole } from "./tool-response";

type Attributes = Readonly<Record<string, unknown>>;
const OPERATIONS = ["llm.request.type", "gen_ai.operation.name"], ENDPOINTS = ["url", "url.path", "url.full", "http.url", "http.target", "http.route"];
const REPLYLESS_OPERATION = /(?:^|[._\s-])(?:embed\w*|rerank\w*|moderat\w*|images?|audio|speech|transcri\w*|tts)(?=$|[._\s-])/i;
const REPLYLESS_ENDPOINT = /\/(?:embeddings|rerank|moderations|images\/(?:generations|edits|variations)|audio\/(?:speech|transcriptions|translations))\/?(?:\?|$)/;
/** Families whose models take no tools. A name that only holds such a word, as a fine-tune can, says nothing. */
const REPLYLESS_MODEL = /^(?:dall-e|(?:chat)?gpt-image|imagen|stable-(?:diffusion|image)|sdxl|flux[-.](?:\d|pro|dev|schnell|kontext)|sora-|veo-|(?:omni|text)-moderation|whisper(?:$|-(?:\d|large|medium|small|base|tiny))|tts-|text-?embedding|multimodalembedding|(?:nomic|mxbai|jina|cohere|snowflake-arctic|titan)[\w-]*embed|embed-|rerank-|voyage-|bge-|e5-|gte-)|-embed(?:ding)?s?(?=$|[-:@.])|-(?:transcribe|tts)(?=$|[:@-])/i;
const CHAT_MODEL = /chat|instruct|^ft:/i;
const MODEL_KEYS = ["gen_ai.response.model", "gen_ai.request.model", "llm.model_name", "ai.model.id"];

/** What the image and moderation endpoints of OpenAI return. A model can also answer with such lists, but never with these envelopes. */
function isReplylessBody(text: unknown): boolean {
  if (typeof text !== "string" || !/"(?:data|results)"\s*:/.test(text)) return false;
  const body = object(parseWhole(text));
  return Array.isArray(body.data) && typeof body.created === "number" && body.data.every(item => ["url", "b64_json"].some(key => typeof object(item)[key] === "string"))
    || Array.isArray(body.results) && String(body.id).startsWith("modr-");
}
const isReplylessModel = (model: string | null) => { const name = model?.trim().split("/").at(-1) ?? "", own = name.replace(/^(?:[a-z]+\.)+/i, ""); return [name, own].some(text => REPLYLESS_MODEL.test(text)) && !CHAT_MODEL.test(name); };
/** Whether a call returns only vectors, scores, labels, pictures or sound. Such a model can never ask for a tool, so its call says nothing about tools. */
export function isReplyless(attributes: Attributes | null, output?: string | null): boolean {
  const of = (key: string) => String(attributes?.[key] ?? "");
  return OPERATIONS.some(key => REPLYLESS_OPERATION.test(of(key)) && !/chat|completion/i.test(of(key)))
    || /^(?:embedding|rerank|image generation)/i.test(of("logfire.msg_template")) || /^ai\.(?:embed|rerank|generateImage|generateSpeech|generateVideo|transcribe)/.test(of("ai.operationId"))
    || ENDPOINTS.some(key => REPLYLESS_ENDPOINT.test(of(key))) || isReplylessModel(firstText(...MODEL_KEYS.map(key => attributes?.[key])))
    || [output, attributes?.response_data, attributes?.["output.value"]].some(isReplylessBody);
}

const agentName = ({ attributes, label }: ToolEvidenceSpan) => firstText(...AGENT_NAME_KEYS.map(key => attributes?.[key])) ?? (/^invoke_agent\s+(\S.*)$/.exec(label.trim())?.[1] ?? null);
/** Spelling and the word "agent" differ between a wrapper and the library inside it. A library that was given no name writes only that word. */
const identity = (span: ToolEvidenceSpan) => agentName(span)?.toLowerCase().replace(/(?<![a-z])(?:ai|agent|assistant|bot)(?![a-z])|(?:agent|assistant|bot)$|[^\p{L}\p{N}]+/gu, "") || null;
const scope = ({ attributes }: ToolEvidenceSpan) => attributes?.["otel.scope.name"];
/**
 * Whether an outer agent has no model call of its own, although an agent with another name has one. Frameworks also put an
 * agent span around the same agent, so two names that differ in more than spelling are needed. A library that records its model calls shows by their
 * absence that the outer agent made none, as a sequence of agents does.
 */
export function onlyOtherAgentsAsked(spans: readonly ToolEvidenceSpan[], asked: readonly ToolEvidenceSpan[]): boolean {
  const byId = new Map(spans.map(span => [span.id, span]));
  const agents = (from: ToolEvidenceSpan): ToolEvidenceSpan[] => {
    const found: ToolEvidenceSpan[] = [], seen = new Set<string>();
    for (let span: ToolEvidenceSpan | undefined = from; span && !seen.has(span.id); span = span.parent === null ? undefined : byId.get(span.parent)) {
      seen.add(span.id);
      if (span.type === "AGENT_ROOT" && !span.delegated && identity(span) !== null) found.push(span);
    }
    return found;
  };
  const owners = asked.map(span => ({ span, owner: agents(span)[0] }));
  if (!owners.length || owners.some(({ owner }) => !owner)) return false;
  const outermost = spans.filter(span => span.type === "AGENT_ROOT" && agents(span).length === 1 && agents(span)[0] === span);
  return outermost.some(agent => !owners.some(({ span, owner }) => identity(owner) === identity(agent) || !!scope(agent) && scope(agent) === scope(span)));
}
