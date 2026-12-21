import { randomBytes } from "node:crypto";
import path from "node:path";
import type { CodingHookStore, InstallationBinding } from "../../src/coding-hooks/store";

const root = path.sep === "\\" ? "C:\\private" : "/private";
export const storeFixtureBinding: InstallationBinding = {
  installationId: "a".repeat(32), scope: "local", captureMode: "full",
  workspace: path.join(root, "project"), registeredWorkspace: path.join(root, "project"),
  transcriptRoot: path.join(root, "projects"), projectDirectory: path.join(root, "projects", "project"),
  homeDirectory: path.join(root, "home"), settingsPath: path.join(root, "project", ".claude", "settings.local.json"),
  executable: path.join(root, "bin", "runphantom"),
};

/** SQL authority for store and transport tests. No private capability file is installed. */
export function seedHookInstallation(store: CodingHookStore, binding: InstallationBinding) {
  const token = randomBytes(32).toString("hex"), configSha256 = "c".repeat(64);
  const receipt = store.prepareInstallation(binding, token, configSha256);
  store.commitInstallation(binding.installationId, receipt.installationGeneration, token, configSha256, receipt.ownerGeneration);
  return { token, installationGeneration: receipt.installationGeneration, ownerGeneration: receipt.ownerGeneration };
}
