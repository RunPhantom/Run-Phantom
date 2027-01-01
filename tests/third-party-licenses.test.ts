import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { thirdPartyLicenses } from "../scripts/third-party-licenses";

const root = path.resolve(import.meta.dir, "..");

test("every npm package inside the program has its licence text in the release", async () => {
  const built = await Bun.build({ entrypoints: ["index.ts", "query-worker.ts"].map(name => path.join(root, "src", name)), target: "bun", metafile: true,
    // Packaging makes these two files. They hold the pages and skills of this repository, and a fresh checkout has neither.
    plugins: [{ name: "files of a packaged program", setup: build => { build.onResolve({ filter: /(skills\.compiled|ui-bundle\.tgz)$/ }, file => ({ path: file.path, external: true })); } }] });
  const folders = new Set(Object.keys(built.metafile!.inputs).flatMap(file => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(file.replaceAll("\\", "/"))?.[0] ?? []));
  expect(folders.size).toBeGreaterThan(50);
  const text = thirdPartyLicenses(root), lines = new Set(text.split("\n").map(line => line.replace(/ \([^()]*(\([^()]*\))?[^()]*\)$/, "")));
  for (const folder of folders) {
    const { name, version } = JSON.parse(readFileSync(path.resolve(root, folder, "package.json"), "utf8")) as { name: string; version: string };
    expect(lines).toContain(`${name} ${version}`);
    const license = path.resolve(root, folder, "LICENSE");
    if (existsSync(license)) expect(text).toContain(readFileSync(license, "utf8").trim().replaceAll("\r\n", "\n"));
  }
}, 30_000);

test("the pages, their fonts and the packages without a licence file are in it too", () => {
  const text = thirdPartyLicenses(root);
  for (const name of ["react 19", "react-dom 19", "mermaid ", "katex ", "lucide-react ", "@fontsource-variable/inter ", "tailwindcss ", "vite ", "Font GeistMono", "Font syne"]) expect(text).toContain(`\n${name}`);
  expect(text).toContain("It names MIT and this author: TJ Holowaychuk <tj@learnboost.com>\n\nPermission is hereby granted, free of charge");
  expect(text).toMatch(/It names Apache-2\.0 and this author: Drizzle Team\n\n\s*Apache License/);
  expect(text).not.toContain("Divyam");
});

test("a package without a text and without an author stops the release", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "runphantom-licences-"));
  try {
    const put = (file: string, text: string) => { mkdirSync(path.dirname(path.join(folder, file)), { recursive: true }); writeFileSync(path.join(folder, file), text); };
    put("package.json", '{"dependencies":{"bare":"1"}}'); put("app/package.json", "{}"); put("LICENSE", "MIT\n\nPermission is hereby granted");
    for (const name of ["bare", "tailwindcss", "vite"]) put(`node_modules/${name}/package.json`, JSON.stringify({ name, version: "1.0.0", license: "MIT", ...(name === "bare" ? {} : { author: "Somebody" }) }));
    put("app/public/fonts/x-OFL.txt", "OFL");
    expect(() => thirdPartyLicenses(folder)).toThrow("bare 1.0.0 (MIT) has no licence text and no author.");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
