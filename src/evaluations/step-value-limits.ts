import type { SerializationLimits } from "../verification/serialization";
import { EVALUATION_LIMITS as L } from "./protocol";

/**
 * Tool results stay on this computer and are bounded in bytes, so a long page or a list of 101 rows is no reason to drop them.
 * Not for tool inputs: they are never left out of a full experiment, so longer ones would get it refused.
 */
export const STEP_VALUE_LIMITS: SerializationLimits = { characters: L.MAX_TEXT_BYTES, text: L.MAX_TEXT_BYTES, error: L.MAX_TEXT_BYTES, items: 5000, keys: 5000, nodes: 5000, depth: 16 };
