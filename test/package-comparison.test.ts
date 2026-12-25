import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { Header } from "tar";
import { afterEach, describe, expect, it } from "vitest";
import { analyze, formatBatchHuman, formatHuman } from "../src/index.js";
import { extractPackageTarball } from "../src/registry.js";
import { PackageManifest, Report } from "../src/types.js";

// Synthetic package pairs. File contents are inert text and nothing is executed.

interface Entry {
  path: string;
  body?: string | Buffer;
  link?: string;
}

const NETWORK = "require('https');\n";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("tarball contents npm would install", () => {
  it("accepts any root folder name", async () => {
    // @types packages use the package name as their root folder.
    const report = await compare(
      [manifest({}, "node"), { path: "node/index.js", body: "1\n" }],
      [manifest({ scripts: { postinstall: "node added.js" } }, "node"), { path: "node/index.js", body: "1\n" }, { path: "node/added.js", body: NETWORK }]
    );
    expect(changedPaths(report)).toEqual(["added.js", "package.json"]);
    expect(signalIds(report)).toEqual(expect.arrayContaining(["lifecycle-scripts", "install-path-network"]));
  });

  it("reads every root folder of a mixed tarball", async () => {
    const report = await compare([manifest()], [manifest(), { path: "x/added.js", body: NETWORK }]);
    expect(changedPaths(report)).toEqual(["added.js"]);
  });

  it("skips links like npm does", async () => {
    const report = await compare([manifest()], [manifest(), { path: "package/hosts.js", link: "/etc/hosts" }]);
    expect(changedPaths(report)).toEqual([]);
  });

  it("refuses an entry it cannot place inside the package", async () => {
    const dir = await tempRoot();
    await expect(extract(dir, "new", [manifest(), { path: "package/../../escaped.js", body: "1" }])).rejects.toThrow("escaped.js");
    await expect(stat(path.join(dir, "escaped.js"))).rejects.toThrow();
  });

  it("reports names the filesystem cannot keep apart", async () => {
    const entries = [manifest(), { path: "package/Util.js", body: NETWORK }, { path: "package/util.js", body: "1\n" }];
    const dir = await tempRoot();
    await writeFile(path.join(dir, "probe"), "");
    const ignoresCase = await stat(path.join(dir, "PROBE")).then(() => true, () => false);
    if (ignoresCase) await expect(compare([manifest()], entries)).rejects.toThrow("util.js");
    else expect(changedPaths(await compare([manifest()], entries))).toEqual(["Util.js", "util.js"]);
  });
});

describe("package.json fields", () => {
  it("accepts a byte order mark", async () => {
    const next = manifest({ scripts: { postinstall: "node added.js" } });
    const report = await compare([manifest()], [{ ...next, body: `\ufeff${next.body}` }]);
    expect(signalIds(report)).toContain("lifecycle-scripts");
  });

  it("fails when package.json is not valid JSON", async () => {
    await expect(compare([manifest()], [{ path: "package/package.json", body: "{ nope" }])).rejects.toThrow("package.json");
  });

  it("reports dependencies that only the registry metadata declares", async () => {
    // npm resolves the dependency tree from registry metadata, not from the tarball.
    const report = await compare([manifest()], [manifest({ optionalDependencies: { fine: "1.0.0" } })], {
      dependencies: { extra: "1.0.0", fine: "1.0.0" },
      optionalDependencies: { fine: "1.0.0" }
    });
    const details = report.signals.find((signal) => signal.id === "dependency-fields")?.details as Record<string, unknown>;
    expect(details.registryDependencies).toMatchObject({ added: [{ name: "extra", version: "1.0.0" }], changed: [] });
    expect(details.registryOptionalDependencies).toBeUndefined();
    expect(formatHuman(report, false)).toContain("+ extra@1.0.0");
  });

  it("reports a bin entry that points at another file", async () => {
    const report = await compare([manifest({ bin: { p: "./cli.js" } })], [manifest({ bin: { p: "added.js" } })]);
    expect(report.signals.find((signal) => signal.id === "new-bin")?.details).toEqual({
      added: {},
      changed: { p: { old: "./cli.js", new: "added.js" } }
    });
    expect(formatHuman(report, false)).toContain("p: ./cli.js -> added.js");
  });

  it("treats a string bin as the unscoped command name", async () => {
    const report = await compare([manifest({ name: "@s/p", bin: "cli.js" })], [manifest({ name: "@s/p", bin: { p: "./cli.js" } })]);
    expect(signalIds(report)).not.toContain("new-bin");
  });

  it("reports names shared with built-in object properties", async () => {
    const report = await compare([manifest()], [manifest({ dependencies: { constructor: "1.0.0" }, bin: { constructor: "x.js" } })]);
    expect(signalIds(report)).toEqual(expect.arrayContaining(["dependency-fields", "new-bin"]));
    expect(formatHuman(report, false)).toContain("+ constructor@1.0.0");
  });
});

describe("source and binary classification", () => {
  const filler = Array.from({ length: 200 }, (_, index) => `const v${index} = ${index};`);

  it("flags one long line in a file", async () => {
    const padded = filler.with(9, `${filler[9]}${" ".repeat(300)}eval("${"A".repeat(3000)}")`);
    const report = await compare([manifest(), source("index.js", filler.join("\n"))], [manifest(), source("index.js", padded.join("\n"))]);
    expect(signalIds(report)).toContain("minified-source");
  });

  it("measures source that contains a NUL byte", async () => {
    const report = await compare([manifest()], [manifest(), source("m.js", `/*\0*/${"a=1;".repeat(3000)}`)]);
    expect(signalIds(report)).toContain("minified-source");
  });

  it.each([
    ["universal Mach-O", "cafebabe00000002010000070000000300004000"],
    ["64-bit universal Mach-O", "cafebabf00000002010000070000000300004000"],
    ["WebAssembly without its extension", "0061736d01000000"],
    ["a Windows program", "4d5a90000300000004000000"]
  ])("flags %s as an executable payload", async (_, hex) => {
    const report = await compare([manifest()], [manifest(), { path: "package/tool", body: Buffer.from(hex, "hex") }]);
    expect(signalIds(report)).toContain("executable-payloads");
  });
});

describe("install-script references", () => {
  it.each([
    ["a direct ./script", "./install.sh", { "install.sh": "curl example.invalid\n" }],
    ["a quoted ./script", "sh -c \"./install.sh\"", { "install.sh": "curl example.invalid\n" }],
    ["a folder", "node scripts", { "scripts/index.js": NETWORK }],
    ["the package main", "node .", { "main.js": NETWORK }],
    ["a required folder", "node s.js", { "s.js": "require('./lib')\n", "lib/index.js": NETWORK }],
    ["a dotted module name", "node s.js", { "s.js": "require('./a.min')\n", "a.min.js": NETWORK }],
    ["a spaced require", "node s.js", { "s.js": "require( './e' )\n", "e.js": NETWORK }],
    ["a dynamic import", "node s.mjs", { "s.mjs": "await import('./e.mjs')\n", "e.mjs": NETWORK }],
    ["a re-export", "node s.mjs", { "s.mjs": "export * from './e.mjs'\n", "e.mjs": NETWORK }],
    ["raw sockets", "node s.js", { "s.js": "require('tls'); require('dgram')\n" }]
  ])("follows %s", async (_, postinstall, files) => {
    const report = await compare([manifest()], [manifest({ main: "main.js", scripts: { postinstall } }), ...Object.entries(files).map(([name, body]) => source(name, body))]);
    expect(signalIds(report)).toContain("install-path-network");
  });

  it("scans a large import-heavy script quickly", async () => {
    const files = [source("s.js", `${"import ".repeat(100_000)}\nimport './e.js'\n`), source("e.js", NETWORK)];
    const report = await compare([manifest()], [manifest({ scripts: { postinstall: "node s.js" } }), ...files]);
    expect(signalIds(report)).toContain("install-path-network");
  }, 10_000);
});

describe("terminal control characters", () => {
  const control = "\u001b[31m";

  it("shows them escaped in the human report", async () => {
    const report = await compare([manifest()], [
      manifest({ scripts: { postinstall: `node added.js${control}` } }),
      source("two\nlines.js", "1\n"),
      source("rtl\u202egnp.js", "1\n")
    ]);
    const human = formatHuman(report, false);
    expect(human).toContain("node added.js\\u001b[31m");
    expect(human).toContain("two\\u000alines.js");
    expect(human).toContain("rtl\\u202egnp.js");
    const batch = formatBatchHuman({ analyzed: [{ name: "p", report }], skipped: [], errors: [{ name: "q", message: control }] }, { detail: true });
    expect(`${human}${batch}`).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
    expect(JSON.parse(JSON.stringify(report)).signals[0].details.postinstall.new).toContain(control);
  });

  it("escapes them in diffs but keeps tabs and line endings", async () => {
    const rest = "// ordinary source\r\n".repeat(10);
    const report = await compare([manifest(), source("a.js", `\told\r\n${rest}`)], [manifest(), source("a.js", `\tnew${control}\r\n${rest}`)], undefined, true);
    expect(formatHuman(report, true)).toContain("+\tnew\\u001b[31m\r\n");
  });
});

describe("install-script file resolution", () => {
  const hitSources = (report: Awaited<ReturnType<typeof compare>>) =>
    ((report.signals.find((signal) => signal.id === "install-path-network")?.details as { hits?: { source: string }[] })?.hits ?? []).map((hit) => hit.source);
  const run = async (postinstall: string, files: Record<string, string>, main?: string) =>
    hitSources(await compare([manifest()], [manifest({ main, scripts: { postinstall } }), ...Object.entries(files).map(([name, body]) => source(name, body))]));
  const local = "module.exports = 1\n";

  it("uses the package main instead of an unrelated index file", async () => {
    expect(await run("node .", { "real.js": local, "index.js": NETWORK }, "real.js")).toEqual([]);
    expect(await run("node .", { "real.js": NETWORK, "index.js": local }, "real.js")).toEqual(["real.js"]);
    expect(await run("node .", { "index.js": NETWORK }, "missing.js")).toEqual(["index.js"]);
    expect(await run("node ./", { "real.js": NETWORK }, "real.js")).toEqual(["real.js"]);
  });

  it("uses a folder's own package main", async () => {
    const nested = { "scripts/package.json": JSON.stringify({ main: "./setup" }) };
    expect(await run("node scripts", { ...nested, "scripts/setup.js": NETWORK, "scripts/index.js": local })).toEqual(["scripts/setup.js"]);
    expect(await run("node s.js", { ...nested, "s.js": "require('./scripts')\n", "scripts/setup.js": NETWORK })).toEqual(["s.js -> scripts/setup.js"]);
    expect(await run("node scripts", { ...nested, "scripts/setup/index.js": NETWORK })).toEqual(["scripts/setup/index.js"]);
  });

  it("prefers an exact file, then an extension, then a folder", async () => {
    expect(await run("node s.js", { "s.js": "require('./a')\n", "a.js": local, "a/index.js": NETWORK })).toEqual([]);
    expect(await run("node s.js", { "s.js": "require('./a/')\n", "a.js": local, "a/index.js": NETWORK })).toEqual(["s.js -> a/index.js"]);
  });

  const pkg = (main: string) => JSON.stringify({ main });
  it.each<[string, string[], Record<string, string>?, string?, string?]>([
    ["a folder beside a .js file", ["a.js", "a/index.js"]],
    ["a folder beside a .json file", ["a.json", "a/index.js"]],
    ["a folder beside a .node file", ["a.node", "a/index.js"]],
    ["a folder beside a .cjs file", ["a.cjs", "a/index.js"]],
    ["a folder beside a .mjs file", ["a.mjs", "a/index.js"]],
    ["a folder beside .js, .json and .node files", ["a.js", "a.json", "a.node", "a/index.js"]],
    ["a folder beside .json and .node files", ["a.json", "a.node", "a/index.js"]],
    ["a folder with several index files", ["a/index.cjs", "a/index.mjs", "a/index.node", "a/index.json"]],
    ["a folder with .cjs, .mjs and .node index files", ["a/index.cjs", "a/index.mjs", "a/index.node"]],
    ["a main without its extension", ["a/m.cjs", "a/m.json", "a/index.js"], { "a/package.json": pkg("m") }],
    ["a main that only matches a .cjs file", ["a/m.cjs", "a/index.js"], { "a/package.json": pkg("m") }],
    ["a main folder beside a same-named file", ["a/m.js", "a/m/index.js"], { "a/package.json": pkg("m/") }],
    ["a .cjs file named exactly", ["a.cjs", "a.js", "a.cjs.js"], {}, "./a.cjs"],
    ["a .mjs file named exactly", ["a.mjs", "a.js", "a/index.js"], {}, "./a.mjs"],
    ["the current folder beside a same-named file", ["a.js", "a/index.js"], {}, ".", "a/s.js"],
    ["the parent folder beside a same-named file", ["a.js", "a/index.js"], {}, "..", "a/b/s.js"]
  ])("picks the same file as Node for %s", async (_, names, extra = {}, ref = "./a", from = "s.js") => {
    const files = { ...Object.fromEntries(names.map((name) => [name, NETWORK])), ...extra, [from]: `require('${ref}')\n` };
    const dir = await realpath(await extract(await tempRoot(), "node", Object.entries(files).map(([name, body]) => source(name, body))));
    const chosen = path.relative(dir, createRequire(path.join(dir, from)).resolve(ref));
    expect(names).toContain(chosen);
    expect(await run(`node ${from}`, files)).toEqual([`${from} -> ${chosen}`]);
    if (from === "s.js") expect(await run(`node ${ref.slice(2)}`, files)).toEqual([chosen]);
  });

  it.each([
    ["a file", "a.cjs"],
    ["an index", "a/index.mjs"]
  ])("still guesses at %s that Node would not add an extension for", async (_, name) => {
    expect(await run("node a", { [name]: NETWORK })).toEqual([name]);
  });

  it.each([
    ["points outside the package", "../../outside.js"],
    ["points at its own folder", "."],
    ["is not text", { file: "x.js" }]
  ])("falls back to the index when a package main %s", async (_, main) => {
    expect(await run("node lib", { "lib/package.json": JSON.stringify({ main }), "lib/index.js": NETWORK })).toEqual(["lib/index.js"]);
  });

  it("falls back to the index when a nested package.json is not JSON", async () => {
    expect(await run("node lib", { "lib/package.json": "{", "lib/index.js": NETWORK })).toEqual(["lib/index.js"]);
  });

  it.each([
    ["a quoted name with a space", "node \"my script.js\"", { "my script.js": NETWORK }, "my script.js"],
    ["a quoted path with a space", "'./my script.sh'", { "my script.sh": NETWORK }, "my script.sh"],
    ["a nested quoted name", "sh -c \"node \\\"my script.js\\\"\"", { "my script.js": NETWORK }, "my script.js"],
    ["import with a space before the parenthesis", "node s.mjs", { "s.mjs": "await import ('./e.mjs')\n", "e.mjs": NETWORK }, "s.mjs -> e.mjs"]
  ])("finds %s", async (_, postinstall, files, expected) => {
    expect(await run(postinstall, files as Record<string, string>)).toEqual([expected]);
  });

  it.each([
    ["an interpreter argument", "node \"my script.js\"", "my.js"],
    ["a single-quoted argument", "node 'my script.js'", "my.js"],
    ["a nested quoted argument", "sh -c \"node \\\"my script.js\\\"\"", "my.js"],
    ["a Windows path", "node \"my dir\\script.js\"", "my.js"],
    ["a relative argument", "node \"./my script.js\"", "my.js"],
    ["a relative option value", "node -r \"./my hook.js\" other.js", "my.js"],
    ["a relative command", "'./my script.sh' --fast", "my.js"],
    ["a quoted name followed by an argument", "node \"my script.js\" extra.js", "extra.js"]
  ])("does not take part of %s for another file", async (_, postinstall, other) => {
    expect(await run(postinstall, { [other]: NETWORK, "my script.js": local })).toEqual([]);
  });

  it.each([
    ["a command after a quoted name", "node \"my script.js\" && ./next.sh"],
    ["a script with a quoted argument", "./next.sh \"some text\""],
    ["a quoted command", "sh -c \"./next.sh --fast\""],
    ["a command between quoted words", "echo \"node \" && ./next.sh \"x\""],
    ["a substitution between quoted words", "echo \"node \" $(./next.sh) \"x\""],
    ["a command in script text", "node -e \"require('child_process').execSync('./next.sh --fast')\""]
  ])("still finds %s", async (_, postinstall) => {
    expect(await run(postinstall, { "next.sh": "curl example.test\n", "my script.js": local })).toContain("next.sh");
  });
});

it("reports a removed lifecycle script", async () => {
  const report = await compare([manifest({ scripts: { prepare: "tsc", test: "x" } })], [manifest()]);
  expect(report.signals.find((signal) => signal.id === "lifecycle-scripts")?.details).toEqual({ prepare: { old: "tsc", new: null } });
  expect(formatHuman(report, false)).toContain("prepare: tsc -> <absent>");
});

it("prints an error on one line when it quotes package data", async () => {
  const file = path.join(await tempRoot(), "p.tgz");
  await writeFile(file, tarball([manifest({ name: "p\nsecond line" })]));
  // The names differ, so this stops before it would contact a registry.
  const cli = spawnSync(process.execPath, ["dist/cli.js", "pack-check", file, "--against", "q@1.0.0", "--registry", "http://127.0.0.1:9"], { encoding: "utf8" });
  expect([cli.status, cli.stderr]).toEqual([1, "packsift: Package names differ: q vs p\\u000asecond line\n"]);
});

function manifest(extra: Record<string, unknown> = {}, root = "package"): Entry {
  return { path: `${root}/package.json`, body: JSON.stringify({ name: "p", version: "1.0.0", ...extra }) };
}

function source(name: string, body: string): Entry {
  return { path: `package/${name}`, body };
}

async function compare(oldEntries: Entry[], newEntries: Entry[], registry: PackageManifest = {}, includeDiffs = false): Promise<Report> {
  const dir = await tempRoot();
  return analyze(
    {
      packageName: "p",
      oldVersion: "1.0.0",
      newVersion: "1.0.1",
      oldDir: await extract(dir, "old", oldEntries),
      newDir: await extract(dir, "new", newEntries),
      oldRegistryManifest: {},
      newRegistryManifest: registry
    },
    { includeDiffs }
  );
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "packsift-comparison-"));
  roots.push(root);
  return root;
}

async function extract(root: string, label: string, entries: Entry[]): Promise<string> {
  const tarballPath = path.join(root, `${label}.tgz`);
  const extractDir = path.join(root, label);
  await writeFile(tarballPath, tarball(entries));
  await extractPackageTarball(tarballPath, extractDir);
  return extractDir;
}

function tarball(entries: Entry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? "");
    const header = new Header({ path: entry.path, mode: 0o644, size: body.length, type: entry.link ? "SymbolicLink" : "File", linkpath: entry.link, mtime: new Date(0) });
    header.encode();
    blocks.push(header.block as Buffer, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

function changedPaths(report: Report): string[] {
  return report.files.entries.map((entry) => entry.path).sort();
}

function signalIds(report: Report): string[] {
  return report.signals.map((signal) => signal.id);
}
