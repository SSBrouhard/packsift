import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { FileInfo } from "./types.js";

export async function buildFileManifest(root: string): Promise<Map<string, FileInfo>> {
  const out = new Map<string, FileInfo>();
  await walk(root, root, out);
  return out;
}

async function walk(root: string, dir: string, out: Map<string, FileInfo>): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(root, absolute, out);
      continue;
    }
    if (!entry.isFile()) continue;

    const bytes = await readFile(absolute);
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    out.set(relative, {
      path: relative,
      hash: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.byteLength
    });
  }
}

/** Undefined only when the file is absent: an unreadable one must not pass for a missing one. */
export async function readJsonIfExists<T>(root: string, relative: string): Promise<T | undefined> {
  if (!(await fileExists(root, relative))) return undefined;
  try {
    return parsePackageJson<T>(await readFile(path.join(root, relative), "utf8"));
  } catch (error) {
    throw new Error(`Could not read ${relative} from the tarball: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** npm ignores a leading byte order mark; JSON.parse rejects it. */
export function parsePackageJson<T>(text: string): T {
  return JSON.parse(text.replace(/^\ufeff/, "")) as T;
}

export async function readText(root: string, relative: string): Promise<string> {
  return readFile(path.join(root, relative), "utf8");
}

export async function fileExists(root: string, relative: string): Promise<boolean> {
  try {
    const info = await stat(path.join(root, relative));
    return info.isFile();
  } catch {
    return false;
  }
}
