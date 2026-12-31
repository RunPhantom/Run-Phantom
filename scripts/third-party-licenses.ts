import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

interface Package { name: string; version: string; license?: string; author?: string | { name?: string }; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
const manifest = (folder: string) => JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")) as Package;

function installed(from: string, name: string): string | null {
  for (let folder = from; ; folder = path.dirname(folder)) {
    const found = path.join(folder, "node_modules", name);
    if (existsSync(path.join(found, "package.json"))) return realpathSync(found);
    if (folder === path.dirname(folder)) return null;
  }
}

/**
 * The licence texts of every npm package that the program or its pages can hold, and of the fonts. It takes all that the
 * dependencies need and not only what the bundlers keep, so some packages are named that a build leaves out.
 */
export function thirdPartyLicenses(repoRoot: string): string {
  const packages = new Map<string, Package>(), app = path.join(repoRoot, "app");
  const add = (from: string, name: string, optional = false): void => {
    const folder = installed(from, name);
    // An optional package for another system is not installed.
    if (!folder) { if (optional) return; throw new Error(`${name} is not installed. Run bun install.`); }
    if (packages.has(folder)) return;
    const found = manifest(folder);
    packages.set(folder, found);
    for (const next of Object.keys(found.dependencies ?? {})) add(folder, next, next in (found.optionalDependencies ?? {}));
    for (const next of Object.keys(found.optionalDependencies ?? {})) add(folder, next, true);
  };
  for (const workspace of [repoRoot, app]) for (const name of Object.keys(manifest(workspace).dependencies ?? {})) add(workspace, name);
  // Build tools that leave code of their own in the pages: the CSS reset and the loader of the scripts.
  for (const name of ["tailwindcss", "vite"]) { const folder = installed(app, name); if (!folder) throw new Error(`${name} is not installed. Run bun install.`); packages.set(folder, manifest(folder)); }

  const owners = new Map<string, string[]>(), without: Package[] = [], byLicense = new Map<string, string>();
  const own = (text: string, owner: string) => { owners.set(text, [...owners.get(text) ?? [], owner]); };
  const title = ({ name, version, license }: Package) => `${name} ${version}${license ? ` (${license})` : ""}`;
  for (const [folder, found] of packages) {
    const files = readdirSync(folder).filter(name => /^(licen[cs]e|copying|notice)/i.test(name)).sort();
    if (!files.length) without.push(found);
    for (const file of files) {
      const text = readFileSync(path.join(folder, file), "utf8").trim();
      own(text, title(found));
      if (found.license && !byLicense.has(found.license) && /^licen[cs]e/i.test(file)) byLicense.set(found.license, text);
    }
  }
  for (const found of without) {
    const { license = "", author } = found, by = typeof author === "string" ? author : author?.name;
    // The repository is under the MIT licence too, and its terms are the same for everybody.
    const terms = license === "MIT" ? readFileSync(path.join(repoRoot, "LICENSE"), "utf8").replace(/^.*?(?=Permission is hereby granted)/s, "") : byLicense.get(license);
    if (!terms || !by) throw new Error(`${title(found)} has no licence text and no author. Look it up before you publish it.`);
    own(`The package holds no licence file. It names ${license} and this author: ${by}\n\n${terms.trim()}`, title(found));
  }
  const fonts = path.join(app, "public", "fonts");
  for (const file of readdirSync(fonts).filter(name => name.endsWith("-OFL.txt"))) own(readFileSync(path.join(fonts, file), "utf8").trim(), `Font ${file.replace("-OFL.txt", "")} (OFL-1.1)`);
  return [...owners].map(([text, names]) => [names.sort().join("\n"), text]).sort(([a], [b]) => a < b ? -1 : 1)
    .map(([names, text]) => `${"=".repeat(80)}\n${names}\n${"-".repeat(80)}\n\n${text.replaceAll("\r\n", "\n")}\n`).join("\n");
}
