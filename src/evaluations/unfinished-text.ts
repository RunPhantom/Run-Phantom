import { isForeign } from "./run-review/wording";

/** A reply that stops on one of these was going to continue. */
const UNFINISHED_TEXT = /(?:[,({[–—]|\b(?:and|or|the|because))\s*$/i, NEEDS_A_NOUN = /\b(?:and|or|of|with|is|for|in|to|as|from|by)\s+an?\s*$/;
/** "Best regards," is the end of a letter. */
const SIGNED = /(?:^|\n)\s*(?:(?:best|kind|warm|many|yours|with)\s+)*(?:regards|wishes|thanks|thank you|cheers|sincerely|truly|faithfully|love|best)\s*,\s*$/i;
const MAX_SIGNATURE = 200;
/** Whether a reply stops inside a sentence or a code block. */
export const stopsInside = (reply: string): boolean => (reply.match(/`{3,}/g)?.length ?? 0) % 2 === 1 || !isForeign(reply) && (UNFINISHED_TEXT.test(reply) || NEEDS_A_NOUN.test(reply)) && !SIGNED.test(reply.slice(-MAX_SIGNATURE));
