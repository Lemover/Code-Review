import { z } from "zod";

import {
  reviewAnnotationSchema,
  reviewHunkLocationSchema,
  type LineComment,
  type ReviewAnnotation,
  type ReviewFileChange,
  type ReviewHunkLocation,
  type ReviewLineRange,
} from "../shared/ai-review";
import type { ReviewSourceFile } from "./ai-review-diff";
import { versionOf } from "./version";

const numberedAnchor = z.tuple([z.int().positive(), z.string()]);
const lineSpan = z.object({ start: z.int().nonnegative(), count: z.int().nonnegative() });
const changeRun = z.object({ old: lineSpan, new: lineSpan, hunkIndex: z.int().nonnegative().optional(), hash: z.string().optional() });
const reviewHunk = reviewHunkLocationSchema.extend({ hash: z.string(), oldLine: z.int().nonnegative() });
const reviewedFileContents = z.object({
  version: z.string().nullable().optional(),
  hunks: z.array(reviewHunk).optional(),
});
type ReviewHunk = z.infer<typeof reviewHunk>;
type LineSpan = z.infer<typeof lineSpan>;
type ChangeRun = z.infer<typeof changeRun>;

const fileRevision = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  worktreePath: z.string().optional(),
  version: z.string(),
  structure: z.string().optional(),
  old: z.array(numberedAnchor),
  new: z.array(numberedAnchor),
  hunks: z.array(reviewHunk).optional(),
  changes: z.array(changeRun).nullable().optional(),
  baseVersion: z.string().optional(),
  baseLines: z.array(numberedAnchor).optional(),
});
export const annotationAnchorSchema = reviewAnnotationSchema.pick({
  id: true, side: true, startLine: true, endLine: true, outdated: true, replacement: true,
});
export const pendingFileBaselineSchema = reviewedFileContents.extend({
  sectionId: z.string(),
  path: z.string(),
  file: fileRevision.optional(),
  annotationAnchors: z.array(annotationAnchorSchema).optional(),
});
export type PendingFileBaseline = z.infer<typeof pendingFileBaselineSchema>;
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
  const changes: ChangeRun[] = [];
  const baseLines: NumberedAnchor[] = [];
  for (const hunk of file.hunks ?? []) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    const hasOldLines = hunk.lines.some(({ kind }) => kind !== "added");
    const hasNewLines = hunk.lines.some(({ kind }) => kind !== "removed");
    let index = 0;
    const hashes: string[] = [];
    let location: (ReviewHunkLocation & { oldLine: number }) | undefined;
    while (index < hunk.lines.length) {
      const line = hunk.lines[index]!;
      if (line.kind === "context") {
        const hash = versionOf(JSON.stringify(line));
        if (file.baseVersion === undefined) baseLines.push([oldLine, versionOf(JSON.stringify([line.text, line.newline]))]);
        old.push([oldLine++, hash]);
        next.push([newLine++, hash]);
        index += 1;
        continue;
      }
      const start = index;
      while (index < hunk.lines.length && hunk.lines[index]!.kind !== "context") index += 1;
      const change = hunk.lines.slice(start, index);
      const removed = change.filter(({ kind }) => kind === "removed").length;
      const added = change.length - removed;
      const changeHash = versionOf(JSON.stringify(change));
      // In a zero-count hunk the header points to the line before the insertion or deletion.
      // Other cursors point to the next line on their side.
      changes.push({
        old: { start: oldLine - Number(hasOldLines), count: removed },
        new: { start: newLine - Number(hasNewLines), count: added },
        hunkIndex: hunks.length,
        hash: changeHash,
      });
      // A deleted line describes its replacement as well as its old text.
      location ??= change.some((line) => line.kind === "added")
        ? { side: "new", line: newLine, oldLine }
        : { side: "old", line: oldLine, oldLine };
      hashes.push(changeHash);
      for (const changed of change) {
        if (changed.kind === "removed") {
          if (file.baseVersion === undefined) baseLines.push([oldLine, versionOf(JSON.stringify([changed.text, changed.newline]))]);
          old.push([oldLine++, versionOf(JSON.stringify([changed, changeHash]))]);
        } else next.push([newLine++, versionOf(JSON.stringify(changed))]);
      }
    }
    if (location !== undefined) hunks.push({ ...location, hash: versionOf(JSON.stringify(hashes)) });
  }
  return {
    path: file.path, previousPath: file.previousPath, version: file.version,
    worktreePath: file.worktreePath,
    structure: file.structure,
    old, new: next, hunks, changes: file.hunks === undefined ? null : changes,
    baseVersion: file.baseVersion, baseLines: file.baseVersion === undefined ? baseLines : undefined,
  };
}

export function hasHunkRevisions(revision: SectionRevision | undefined): revision is SectionRevision {
  return revision !== undefined && revision.files.every((file) => file.changes !== undefined);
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
  const cached = new Map(previous?.files.map((file) => [file.path, file]));
  const revisions = files.map((file) => {
    const prior = cached.get(file.path);
    return prior?.version === file.version && prior.baseVersion === file.baseVersion && prior.structure === file.structure &&
      prior.worktreePath === file.worktreePath &&
      prior.changes !== undefined && prior.changes?.every(({ hash }) => hash !== undefined) !== false
      ? prior : anchorsOf(file);
  });
  return previous?.version === version && revisions.every((file) => file === cached.get(file.path))
    ? previous : { sectionId, version, files: revisions };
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

export function sameRebasedChanges(before: FileRevision | undefined, after: FileRevision | undefined): boolean {
  if (before?.structure === undefined || before.structure !== after?.structure || !before.changes?.length ||
    before.changes.length !== after.changes?.length) return false;
  const prior = before.changes.map(({ hash }) => hash).sort();
  const current = after.changes.map(({ hash }) => hash).sort();
  return prior.every((hash, index) => hash !== undefined && hash === current[index]);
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

function compareBase(before: FileRevision, after: FileRevision): "same" | "compatible" | undefined {
  if (before.baseVersion !== undefined && after.baseVersion !== undefined) {
    return before.baseVersion === after.baseVersion ? "same" : undefined;
  }
  const base = new Map(before.baseLines);
  let found = false;
  for (const [line, hash] of after.baseLines ?? []) {
    const previous = base.get(line);
    if (previous === undefined) continue;
    if (previous !== hash) return undefined;
    found = true;
  }
  return found ? "compatible" : undefined;
}

function overlapsBase(a: LineSpan, b: LineSpan): boolean {
  if (a.count === 0 && b.count === 0) return a.start === b.start;
  if (a.count === 0) return a.start >= b.start && a.start < b.start + b.count;
  if (b.count === 0) return b.start >= a.start && b.start < a.start + a.count;
  return a.start < b.start + b.count && b.start < a.start + a.count;
}

function intersects(span: LineSpan, startLine: number, endLine: number): boolean {
  return span.count > 0 && span.start < endLine && span.start + span.count >= startLine;
}

export function rebaseConflictRanges(file: FileRevision | undefined, ranges: readonly ReviewLineRange[]): ReviewLineRange[] {
  return [...ranges, ...(file?.changes ?? []).flatMap(({ old, new: next }) =>
    old.count > 0 && ranges.some(({ side, startLine, endLine }) => side === "new" && intersects(next, startLine, endLine))
      ? [{ side: "old" as const, startLine: old.start + 1, endLine: old.start + old.count }]
      : [],
  )];
}

export function hunksForRanges(file: FileRevision | undefined, ranges: readonly ReviewLineRange[]): ReviewHunkLocation[] {
  const matched = new Set((file?.changes ?? []).flatMap((change) =>
    change.hunkIndex !== undefined && ranges.some(({ side, startLine, endLine }) => intersects(change[side], startLine, endLine))
      ? [change.hunkIndex] : [],
  ));
  return (file?.hunks ?? []).flatMap(({ side, line }, index) => matched.has(index) ? [{ side, line }] : []);
}

function replacementFor(
  before: FileRevision,
  after: FileRevision,
  { side, startLine, endLine }: ReviewLineRange,
): ReviewLineRange | "removed" | undefined {
  const base = compareBase(before, after);
  if (before.changes == null || after.changes == null || base === undefined) return undefined;
  const original = before.changes.filter((change) => intersects(change[side], startLine, endLine));
  if (original.length === 0) return undefined;
  const fullyCovered = original.reduce((lines, change) => {
    const span = change[side];
    return lines + Math.min(endLine, span.start + span.count) - Math.max(startLine, span.start + 1) + 1;
  }, 0) === endLine - startLine + 1;
  const related = after.changes.filter((change) => original.some((prior) => overlapsBase(prior.old, change.old)));
  const candidates = related
    .map((change) => change[side])
    .filter(({ count }) => count > 0);
  if (candidates.length === 0) return base === "same" && fullyCovered ? "removed" : undefined;

  const start = candidates[0]!.start + 1;
  const last = candidates.at(-1)!;
  const end = last.start + last.count;
  // Unchanged neighbors can distinguish a deletion inside a replacement from rewritten code.
  const firstRun = original[0]!;
  const nextRun = related[0]!;
  const sameRun = original.length === 1 && related.length === 1 &&
    firstRun.old.start === nextRun.old.start && firstRun.old.count === nextRun.old.count;
  const previousMatch = relocate(before[side], after[side], startLine - 1, startLine - 1);
  const followingMatch = relocate(before[side], after[side], endLine + 1, endLine + 1);
  const previous = previousMatch ?? (sameRun && startLine === firstRun[side].start + 1 ? start - 1 : undefined);
  const following = followingMatch ?? (sameRun && endLine === firstRun[side].start + firstRun[side].count ? end + 1 : undefined);
  const firstLine = Math.max(start, (previous ?? start - 1) + 1);
  const lastLine = Math.min(end, (following ?? end + 1) - 1);
  if (firstLine <= lastLine) return { side, startLine: firstLine, endLine: lastLine };
  // Matching both adjacent lines proves the gap closed. A lone match outside the
  // candidate could be a line that moved to another part of the file.
  const reliableBounds = base === "same" || (previousMatch !== undefined && followingMatch !== undefined);
  return reliableBounds && fullyCovered && previous !== undefined && following === previous + 1 ? "removed" : undefined;
}

export function archiveAnnotation(annotation: ReviewAnnotation): ReviewAnnotation {
  return { ...annotation, archived: true, outdated: true, replacement: undefined };
}

type AnnotationRange = Pick<ReviewAnnotation, "side" | "startLine" | "endLine">;

function coveredReplacement(file: FileRevision | undefined, first: AnnotationRange, second: AnnotationRange): ChangeRun | undefined {
  if (first.side === second.side || first.startLine === undefined || second.startLine === undefined) return;
  const firstStart = first.startLine;
  const firstEnd = first.endLine ?? firstStart;
  const secondStart = second.startLine;
  const secondEnd = second.endLine ?? secondStart;
  return file?.changes?.find((change) => {
    const a = change[first.side];
    const b = change[second.side];
    return a.count > 0 && b.count > 0 &&
      firstStart <= a.start + 1 && firstEnd >= a.start + a.count &&
      secondStart <= b.start + 1 && secondEnd >= b.start + b.count;
  });
}

export function sameReplacement(file: FileRevision | undefined, first: AnnotationRange, second: AnnotationRange): boolean {
  const change = coveredReplacement(file, first, second);
  // A wider explanation can also cover adjacent edits. Match only the exact run.
  return change !== undefined && [first, second].every(({ side, startLine, endLine }) => {
    const span = change[side];
    return startLine === span.start + 1 && (endLine ?? startLine) === span.start + span.count;
  });
}

export function rangesOverlap(
  file: FileRevision | undefined,
  first: AnnotationRange,
  second: AnnotationRange,
): boolean {
  if (first.startLine === undefined || second.startLine === undefined) {
    return first.startLine === second.startLine;
  }
  if (first.side !== second.side) return coveredReplacement(file, first, second) !== undefined;
  return first.startLine <= (second.endLine ?? second.startLine) &&
    second.startLine <= (first.endLine ?? first.startLine);
}

export type ReviewLineMapper = (startLine: number, endLine: number) => number | undefined;
export type ReviewLineMappers = ReadonlyMap<string, Record<ReviewLineRange["side"], ReviewLineMapper>>;

function anchorMatchesAt(
  before: readonly NumberedAnchor[], after: readonly NumberedAnchor[], start: number, end: number, nextStart: number,
): boolean {
  const first = before.findIndex(([line]) => line === start);
  const next = after.findIndex(([line]) => line === nextStart);
  if (first === -1 || next === -1) return false;
  for (let offset = 0; offset <= end - start; offset += 1) {
    const original = before[first + offset];
    const mapped = after[next + offset];
    if (original?.[0] !== start + offset || mapped?.[0] !== nextStart + offset || original[1] !== mapped[1]) return false;
  }
  return true;
}

export function moveReviewThreads(previous: SectionRevision, next: SectionRevision, mappers?: ReviewLineMappers) {
  const oldFiles = new Map(previous.files.map((file) => [file.path, file]));
  const newFiles = new Map(next.files.map((file) => [file.path, file]));
  const pathsByOriginal = new Map<string, FileRevision[]>();
  for (const file of next.files) {
    const path = file.previousPath ?? file.path;
    const candidates = pathsByOriginal.get(path) ?? [];
    candidates.push(file);
    pathsByOriginal.set(path, candidates);
  }
  function move(item: ReviewAnnotation, originalFile?: FileRevision): ReviewAnnotation;
  function move(item: LineComment, originalFile?: FileRevision): LineComment;
  function move(item: LineComment | ReviewAnnotation, originalFile?: FileRevision): LineComment | ReviewAnnotation {
    if (item.sectionId !== previous.sectionId) return item;
    const annotation = "category" in item ? item : undefined;
    if (annotation?.archived === true || (annotation === undefined && item.outdated === true)) return item;
    const old = originalFile ?? oldFiles.get(item.path);
    if (old === undefined) return item;
    const alternatives = pathsByOriginal.get(old.previousPath ?? old.path) ?? pathsByOriginal.get(old.path) ?? [];
    const nextFile = newFiles.get(item.path) ?? (alternatives.length === 1 ? alternatives[0] : undefined);
    if (nextFile === undefined) {
      // Multiple copy/rename destinations leave the target ambiguous.
      return annotation !== undefined && alternatives.length === 0
        ? { ...item, ...archiveAnnotation(annotation) }
        : { ...item, outdated: true };
    }
    if (nextFile.version === old.version || item.startLine === undefined) {
      return nextFile.path === item.path ? item : { ...item, path: nextFile.path };
    }
    const anchor = annotation?.replacement ?? (item.outdated === true ? undefined : {
      side: item.side, startLine: item.startLine, endLine: item.endLine ?? item.startLine,
    });
    if (anchor === undefined) return { ...item, path: nextFile.path, outdated: true };
    const { side, startLine, endLine } = anchor;
    const mapped = old === oldFiles.get(item.path) && nextFile.path === item.path
      ? mappers?.get(item.path)?.[side](startLine, endLine) : undefined;
    const relocated = mapped !== undefined && anchorMatchesAt(old[side], nextFile[side], startLine, endLine, mapped)
      ? mapped : relocate(old[side], nextFile[side], startLine, endLine);
    if (relocated !== undefined) {
      const range = { side, startLine: relocated, endLine: relocated + endLine - startLine };
      return item.outdated === true
        ? { ...item, path: nextFile.path, replacement: range }
        : { ...item, path: nextFile.path, ...range };
    }
    if (annotation === undefined) return { ...item, path: nextFile.path, outdated: true };
    const replacement = replacementFor(old, nextFile, anchor);
    if (replacement === "removed") return archiveAnnotation({ ...annotation, path: nextFile.path });
    return { ...item, path: nextFile.path, outdated: true, replacement };
  }
  return move;
}
