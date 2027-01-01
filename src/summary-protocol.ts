import { mask } from "./evaluations/run-review/private";
import { REDACTED_VALUE, scrubSecretText } from "./verification/redaction";

/** The only provider summary the daemon will send, and only with matching consent in the request. */
export const PROVIDER_SUMMARY = { provider: "anthropic", providerLabel: "Anthropic", model: "claude-haiku-4-5-20251001", maxFieldChars: 1500, maxContentChars: 4500 } as const;
export interface ProviderSummaryConsent { provider: typeof PROVIDER_SUMMARY.provider; model: typeof PROVIDER_SUMMARY.model }
export type ProviderSummaryResult = { summary: string } | { summary: null; available: false; reason: "empty_content" | "consent_required" | "missing_provider_key" | "provider_error" | "provider_unavailable" };
export function hasProviderSummaryConsent(value: unknown): value is ProviderSummaryConsent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const consent = value as Record<string, unknown>;
  return Object.keys(consent).length === 2 && consent.provider === PROVIDER_SUMMARY.provider && consent.model === PROVIDER_SUMMARY.model;
}

const WORD = /[^\s"'`,;(){}[\]<>:=|\\]+/g;
/** A summary never shows a word that the scrub for shared traces hides. That scrub reads the text as it came, because a mask can cover the name of the next secret. */
export function maskForSummary(text: string): string {
  const shown = new Set(scrubSecretText(text).match(WORD)).add("REDACTED").add("UNAVAILABLE");
  return scrubSecretText(mask(text, REDACTED_VALUE)).replace(WORD, word => shown.has(word) ? word : REDACTED_VALUE);
}
/**
 * Exactly what a provider reads. The dialog shows it and the server applies it once more, so it is repeated until nothing changes: a second
 * pass then always gives the same text. A text that never settles is not sent.
 */
export function summaryContent(text: string): string {
  for (let round = 0; round < 8; round++) {
    const next = maskForSummary(text).slice(0, PROVIDER_SUMMARY.maxContentChars);
    if (next === text) return text;
    text = next;
  }
  return REDACTED_VALUE;
}
