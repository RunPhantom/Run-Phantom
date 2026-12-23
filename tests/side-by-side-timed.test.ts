import { runSideBySide, suites } from "./helpers/side-by-side";

// Bun starts this file when no other one is at work.
runSideBySide(suites.timed, process.platform === "win32" ? 3 : 5);
