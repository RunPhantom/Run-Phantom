import path from "node:path";

const KEY = "BUN_RUNTIME_TRANSPILER_CACHE_PATH";
const directory = path.resolve(import.meta.dir, "../../node_modules/.cache/runphantom-tests");
/**
 * Bun keeps compiled sources in the home directory. A test that gives a daemon or a command a home of its own made it compile
 * and write all of the source again. A path that is already set stays, and `0` means that a test wants no cache.
 */
export const compiledSources = (): Record<string, string> => ({ [KEY]: process.env[KEY] ?? directory });
