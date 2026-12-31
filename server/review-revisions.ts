import { z } from "zod";

import { reviewHunkLocationSchema, type LineComment, type ReviewAnnotation, type ReviewFileChange, type ReviewHunkLocation } from "../shared/ai-review";
import type { ReviewSourceFile } from "./ai-review-diff";
import { versionOf } from "./version";

const numberedAnchor = z.tuple([z.int().positive(), z.string()]);
const reviewHunk = reviewHunkLocationSchema.extend({ hash: z.string(), oldLine: z.int().nonnegative() });
const reviewedFileContents = z.object({
  version: z.string().nullable().optional(),
  hunks: z.array(reviewHunk).optional(),
});
export const pendingFileBaselineSchema = reviewedFileContents.extend({ sectionId: z.string(), path: z.string() });
export type PendingFileBaseline = z.infer<typeof pendingFileBaselineSchema>;
type ReviewHunk = z.infer<typeof reviewHunk>;

const fileRevision = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  version: z.string(),
  old: z.array(numberedAnchor),
  new: z.array(numberedAnchor),
  hunks: z.array(reviewHunk).optional(),
});
export const sectionRevisionSchema = z.object({
  sectionId: z.string(),
  version: z.string(),
  files: z.array(fileRevision),
});
export type SectionRevision = z.infer<typeof sectionRevisionSchema>;
type FileRevision = z.infer<typeof fileRevision>;
type NumberedAnchor = z.infer<typeof numberedAnchor>;

function anchorsOf(file: ReviewSourceFile): FileRevision {
  const old: NumberedAnchor[] = [];
  const next: NumberedAnchor[] = [];
  const hunks: ReviewHunk[] = [];
  for (const hunk of file.hunks ?? []) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    let index = 0;
    const hashes: string[] = [];
    let location: (ReviewHunkLocation & { oldLine: number }) | undefined;
    while (index < hunk.lines.length) {
      const line = hunk.lines[index]!;
      if (line.kind === "context") {
        const hash = versionOf(JSON.stringify(line));
        old.push([oldLine++, hash]);
        next.push([newLine++, hash]);
        index += 1;
        continue;
      }
      const start = index;
      while (index < hunk.lines.length && hunk.lines[index]!.kind !== "context") index += 1;
      const change = hunk.lines.slice(start, index);
      // A deleted line describes its replacement as well as its old text.
      const changeHash = versionOf(JSON.stringify(change));
      location ??= change.some((line) => line.kind === "added")
        ? { side: "new", line: newLine, oldLine }
        : { side: "old", line: oldLine, oldLine };
      hashes.push(changeHash);
      for (const changed of change) {
        if (changed.kind === "removed") old.push([oldLine++, versionOf(JSON.stringify([changed, changeHash]))]);
        else next.push([newLine++, versionOf(JSON.stringify(changed))]);
      }
    }
    if (location !== undefined) hunks.push({ ...location, hash: versionOf(JSON.stringify(hashes)) });
  }
  return { path: file.path, previousPath: file.previousPath, version: file.version, old, new: next, hunks };
}

export function hasHunkRevisions(revision: SectionRevision | undefined): revision is SectionRevision {
  return revision !== undefined && revision.files.every((file) => file.hunks !== undefined);
}

export function sourceVersion(files: readonly Pick<ReviewSourceFile, "path" | "version">[]): string {
  const ordered = files.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return versionOf(JSON.stringify(ordered.map(({ path, version }) => [path, version])));
}

export function sectionRevision(
  sectionId: string,
  files: readonly ReviewSourceFile[],
  previous?: SectionRevision,
): SectionRevision {
  const version = sourceVersion(files);
  if (hasHunkRevisions(previous) && previous.version === version) return previous;
  const cached = new Map(previous?.files.map((file) => [file.path, file]));
  return {
    sectionId,
    version,
    files: files.map((file) => {
      const prior = cached.get(file.path);
      return prior?.version === file.version && prior.hunks !== undefined ? prior : anchorsOf(file);
    }),
  };
}

export function changedHunks(
  previous: readonly ReviewHunk[] = [],
  next: readonly ReviewHunk[] = [],
): ReviewHunkLocation[] {
  const byLocation = new Map<string, number>();
  const byContent = new Map<string, number>();
  const keyOf = ({ hash, oldLine }: ReviewHunk) => `${hash}:${oldLine}`;
  for (const hunk of previous) {
    const key = keyOf(hunk);
    byLocation.set(key, (byLocation.get(key) ?? 0) + 1);
    byContent.set(hunk.hash, (byContent.get(hunk.hash) ?? 0) + 1);
  }
  // Prefer the same base location before matching hunks that have moved.
  const unmatched = next.filter((hunk) => {
    const key = keyOf(hunk);
    const count = byLocation.get(key) ?? 0;
    if (count === 0) return true;
    byLocation.set(key, count - 1);
    byContent.set(hunk.hash, (byContent.get(hunk.hash) ?? 1) - 1);
    return false;
  });
  return unmatched.flatMap(({ hash, side, line }) => {
    const count = byContent.get(hash) ?? 0;
    if (count === 0) return [{ side, line }];
    byContent.set(hash, count - 1);
    return [];
  });
}

export function changedFiles(previous: SectionRevision, next: SectionRevision): ReviewFileChange[] {
  const oldVersions = new Map(previous.files.map(({ path, version }) => [path, version]));
  const newPaths = new Set(next.files.map(({ path }) => path));
  return [
    ...next.files.filter(({ path, version }) => oldVersions.get(path) !== version)
      .map(({ path }) => ({ sectionId: next.sectionId, path, removed: false })),
    ...previous.files.filter(({ path }) => !newPaths.has(path))
      .map(({ path }) => ({ sectionId: next.sectionId, path, removed: true })),
  ];
}

function matchingStarts(lines: readonly NumberedAnchor[], pattern: readonly NumberedAnchor[]): number[] {
  const origin = pattern[0]![0];
  const matches: number[] = [];
  for (let index = 0; index <= lines.length - pattern.length; index += 1) {
    const start = lines[index]![0];
    if (pattern.every(([number, hash], offset) => {
      const candidate = lines[index + offset]!;
      return candidate[0] - start === number - origin && candidate[1] === hash;
    })) matches.push(start);
    if (matches.length > 1) break;
  }
  return matches;
}

function relocate(
  before: readonly NumberedAnchor[],
  after: readonly NumberedAnchor[],
  start: number,
  end: number,
): number | undefined {
  const first = before.findIndex(([number]) => number === start);
  const length = end - start + 1;
  if (first < 0 || length <= 0 || before[first + length - 1]?.[0] !== end) return undefined;

  const surrounding = [
    before.slice(first, first + length),
    before.slice(Math.max(0, first - 2), first + length + 2),
  ];
  for (const pattern of surrounding) {
    if (matchingStarts(before, pattern).length !== 1) continue;
    const matches = matchingStarts(after, pattern);
    if (matches.length === 1) return matches[0]! + start - pattern[0]![0];
  }
  return undefined;
}

export function moveReviewThreads(previous: SectionRevision, next: SectionRevision) {
  const oldFiles = new Map(previous.files.map((file) => [file.path, file]));
  const newFiles = new Map(next.files.map((file) => [file.path, file]));
  const pathsByOriginal = new Map<string, FileRevision[]>();
  for (const file of next.files) {
    const path = file.previousPath ?? file.path;
    const candidates = pathsByOriginal.get(path) ?? [];
    candidates.push(file);
    pathsByOriginal.set(path, candidates);
  }
  return <T extends LineComment | ReviewAnnotation>(item: T): T => {
    if (item.sectionId !== previous.sectionId || item.outdated === true) return item;
    const old = oldFiles.get(item.path);
    if (old === undefined) return item;
    const alternatives = pathsByOriginal.get(old.previousPath ?? old.path);
    const nextFile = newFiles.get(item.path) ?? (alternatives?.length === 1 ? alternatives[0] : undefined);
    if (nextFile?.version === old.version) return item;
    if (nextFile === undefined || item.startLine === undefined) {
      return { ...item, path: nextFile?.path ?? item.path, outdated: true };
    }
    const endLine = item.endLine ?? item.startLine;
    const startLine = relocate(old[item.side], nextFile[item.side], item.startLine, endLine);
    return startLine === undefined
      ? { ...item, path: nextFile.path, outdated: true }
      : { ...item, path: nextFile.path, startLine, endLine: startLine + endLine - item.startLine };
  };
}
