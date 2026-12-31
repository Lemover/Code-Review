import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import type { ReviewLineRange } from "../shared/ai-review";
import { largestContents } from "../shared/contents";
import { parseNameStatusZ } from "./ai-review-diff";
import { git } from "./git";
import { gitPathOf } from "./repository";

const span = z.object({ start: z.int().nonnegative(), count: z.int().nonnegative() });
type LineSpan = z.infer<typeof span>;
type LineEdit = { old: LineSpan; new: LineSpan };
const conflictStop = z.object({ paths: z.array(z.string()), autoMerge: z.string().optional() });
type ConflictStop = z.infer<typeof conflictStop>;

export const activeRebaseSchema = z.object({
  directory: z.string(),
  branch: z.string(),
  originalHead: z.string(),
  upstream: z.string(),
  onto: z.string(),
  ontoRef: z.string(),
  sections: z.array(z.object({ id: z.string(), prefix: z.string(), base: z.string() })),
  stopped: conflictStop.optional(),
  resolutions: z.array(z.object({ tree: z.string(), path: z.string(), spans: z.array(span) })),
});
export type ActiveRebase = z.infer<typeof activeRebaseSchema>;

export async function resolveRebaseCommit(directory: string, ref: string): Promise<string> {
  const oid = (await git(directory, "rev-parse", ["--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).toString().trim();
  if (!oid) throw new Error(`Unknown commit: ${ref}`);
  return oid;
}

export async function rebaseIdentity(directory: string) {
  for (const name of ["rebase-merge", "rebase-apply"]) {
    const path = await gitPathOf(directory, name);
    const head = await readFile(join(path, "head-name"), "utf8").catch(() => undefined);
    if (head === undefined) continue;
    const [onto, origHead] = await Promise.all([
      readFile(join(path, "onto"), "utf8"),
      readFile(join(path, "orig-head"), "utf8"),
    ]);
    return { branch: head.trim(), onto: onto.trim(), originalHead: origHead.trim() };
  }
  return undefined;
}

export async function unmergedPaths(directory: string): Promise<string[]> {
  const entries = (await git(directory, "ls-files", ["--unmerged"])).toString().split("\0").filter(Boolean);
  return [...new Set(entries.map((entry) => entry.slice(entry.indexOf("\t") + 1)))];
}

export async function recordConflictStop(directory: string, paths: string[], previous?: ConflictStop): Promise<ConflictStop> {
  const autoMerge = (await git(directory, "rev-parse", ["--verify", "--quiet", "AUTO_MERGE^{tree}"])).toString().trim();
  return { paths: [...new Set([...(previous?.paths ?? []), ...paths])], autoMerge: autoMerge || previous?.autoMerge };
}

async function lineEdits(directory: string, before: string, after: string, paths: string[]): Promise<LineEdit[]> {
  const diff = await git(directory, "diff", ["--unified=0", "--inter-hunk-context=0", before, after], paths);
  const edits: LineEdit[] = [];
  for (const match of diff.toString().matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu)) {
    const oldCount = Number(match[2] ?? 1);
    const newCount = Number(match[4] ?? 1);
    edits.push({
      old: { start: Number(match[1]) - Number(oldCount > 0), count: oldCount },
      new: { start: Number(match[3]) - Number(newCount > 0), count: newCount },
    });
  }
  return edits;
}

function projectBoundary(boundary: number, edits: readonly LineEdit[], edge: "start" | "end"): number {
  let offset = 0;
  for (const edit of edits) {
    if (boundary < edit.old.start) break;
    if (boundary === edit.old.start) {
      return edit.new.start + (edit.old.count === 0 && edge === "start" ? edit.new.count : 0);
    }
    if (boundary < edit.old.start + edit.old.count) {
      return edit.new.start + (edge === "end" ? edit.new.count : 0);
    }
    offset = edit.new.start + edit.new.count - edit.old.start - edit.old.count;
  }
  return boundary + offset;
}

function projectSpan(range: LineSpan, edits: readonly LineEdit[]): LineSpan | undefined {
  const start = projectBoundary(range.start, edits, "start");
  const end = projectBoundary(range.start + range.count, edits, "end");
  return end > start ? { start, count: end - start } : undefined;
}

export async function unchangedLineMapper(directory: string, before: string, after: string, path: string) {
  const edits = before === after ? [] : await lineEdits(directory, before, after, [path]);
  return (startLine: number, endLine: number): number | undefined => {
    const start = startLine - 1;
    const end = endLine;
    const touched = edits.some(({ old }) => old.count === 0
      ? old.start > start && old.start < end
      : old.start < end && old.start + old.count > start);
    return touched ? undefined : projectBoundary(start, edits, "start") + 1;
  };
}

function conflictBlocks(text: string): LineSpan[] {
  const blocks: LineSpan[] = [];
  let start: number | undefined;
  let size = 0;
  let separator = false;
  for (const [index, line] of text.split("\n").entries()) {
    const marker = /^(<{3,}|={3,}|>{3,})(?: |\r?$)/u.exec(line)?.[1];
    if (marker?.startsWith("<")) {
      start = index;
      size = marker.length;
      separator = false;
    } else if (start !== undefined && marker?.length === size) {
      if (marker.startsWith("=")) separator = true;
      if (marker.startsWith(">")) {
        if (separator) blocks.push({ start, count: index - start + 1 });
        start = undefined;
      }
    }
  }
  return blocks;
}

async function conflictSpans(directory: string, before: string, after: string, path: string): Promise<LineSpan[]> {
  const object = `${before}:${path}`;
  const size = Number((await git(directory, "cat-file", ["-s", object])).toString());
  if (size > largestContents) return [];
  const blob = await git(directory, "cat-file", ["blob", object]);
  if (blob.includes(0)) return [];
  const ranges = conflictBlocks(blob.toString());
  if (ranges.length === 0) return [];
  const edits = await lineEdits(directory, before, after, [path]);
  return ranges.flatMap((range) => projectSpan(range, edits) ?? []);
}

export async function resolvedConflicts(directory: string, stop: ConflictStop, tree: string) {
  const { autoMerge } = stop;
  return Promise.all(stop.paths.map(async (path) => ({
    tree,
    path,
    spans: autoMerge === undefined ? [] : await conflictSpans(directory, autoMerge, tree, path).catch(() => []),
  })));
}

export async function finalRebaseConflicts(state: ActiveRebase, head: string): Promise<Map<string, ReviewLineRange[]>> {
  const { directory, stopped, resolutions } = state;
  const sources = stopped === undefined ? resolutions : [...resolutions, ...await resolvedConflicts(directory, stopped, head)];
  const trees = new Map<string, Promise<Map<string, string>>>();
  const files = new Map<string, ReviewLineRange[]>();
  for (const { tree, path, spans } of sources) {
    let renames = trees.get(tree);
    if (renames === undefined) {
      renames = git(directory, "diff", ["--name-status", "-z", tree, head])
        .then((raw) => new Map(parseNameStatusZ(raw).flatMap(({ path, renamedFrom }) =>
          renamedFrom === undefined ? [] : [[renamedFrom, path]])));
      trees.set(tree, renames);
    }
    const finalPath = (await renames).get(path) ?? path;
    const paths = finalPath === path ? [path] : [path, finalPath];
    const edits = spans.length === 0 || tree === head ? [] : await lineEdits(directory, tree, head, paths);
    const ranges = files.get(finalPath) ?? [];
    for (const span of spans) {
      const mapped = projectSpan(span, edits);
      if (mapped === undefined) continue;
      const range = { side: "new" as const, startLine: mapped.start + 1, endLine: mapped.start + mapped.count };
      if (!ranges.some(({ startLine, endLine }) => startLine === range.startLine && endLine === range.endLine)) ranges.push(range);
    }
    files.set(finalPath, ranges);
  }
  return files;
}
