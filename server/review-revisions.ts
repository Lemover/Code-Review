import { z } from "zod";

import type { LineComment, ReviewAnnotation, ReviewFileChange } from "../shared/ai-review";
import type { ReviewSourceFile } from "./ai-review-diff";
import { versionOf } from "./version";

const numberedAnchor = z.tuple([z.int().positive(), z.string()]);
const fileRevision = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  version: z.string(),
  old: z.array(numberedAnchor),
  new: z.array(numberedAnchor),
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
  for (const hunk of file.hunks ?? []) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    let index = 0;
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
      for (const changed of change) {
        if (changed.kind === "removed") old.push([oldLine++, versionOf(JSON.stringify([changed, changeHash]))]);
        else next.push([newLine++, versionOf(JSON.stringify(changed))]);
      }
    }
  }
  return { path: file.path, previousPath: file.previousPath, version: file.version, old, new: next };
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
  if (previous?.version === version) return previous;
  const cached = new Map(previous?.files.map((file) => [file.path, file]));
  return {
    sectionId,
    version,
    files: files.map((file) => {
      const prior = cached.get(file.path);
      return prior?.version === file.version ? prior : anchorsOf(file);
    }),
  };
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
