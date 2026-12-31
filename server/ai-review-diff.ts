import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { RpcInput, RpcOutput } from "@getpaseo/plugin";

import type {
  FileStatus,
  GitRepoTargetInput,
  ReviewSection,
  ReviewSearchHit,
  SectionCommit,
  SectionDiffStats,
  SectionFileDiff,
  SectionGitTarget,
  SectionPrLink,
  WorkspaceGitRepo,
  aiReviewFileLinesRpc,
  aiReviewGitReposRpc,
  aiReviewSearchRpc,
  aiReviewSectionCommitsRpc,
  aiReviewSectionDiffRpc,
  aiReviewSectionFilesRpc,
  aiReviewSectionLinksRpc,
} from "../shared/ai-review";
import { reviewSearchPageSize } from "../shared/ai-review";
import { largestContents } from "../shared/contents";
import { collapsed, generatedPaths } from "./collapse";
import { readContents } from "./contents";
import { diffOf } from "./diff";
import { ignoringWhitespace, type Changes } from "./file-changes";
import { git } from "./git";
import { highlightedTogether, highlightFileLines, type UnhighlightedDiff } from "./highlight";
import { isRename } from "./patch";
import { remotesConfigured } from "./remotes";
import { emptyTree, gitPathOf } from "./repository";
import { versionOf } from "./version";
import {
  hasCompletePatch,
  loadPullReview,
  loadPullReviewFiles,
  parsePullRequestUrl,
  readPullFileBytes,
  type PullRequestSource,
  type PullReviewFile,
} from "./github-review";

type GitDiffSource = Exclude<ReviewSection["source"], { kind: "patch" | "pull-request" }>;

function normalizeRelPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

// Strict ASCII / code-unit path order matching `git diff` and GitHub PR "Files changed".
function compareGitHubDiffPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveSectionDirectory(workspaceDirectory: string, sectionDirectory: string): string {
  return isAbsolute(sectionDirectory)
    ? sectionDirectory
    : resolve(workspaceDirectory, sectionDirectory);
}

async function hasHeadCommit(directory: string): Promise<boolean> {
  const out = await git(directory, "rev-parse", ["--verify", "--quiet", "HEAD"]).catch(
    () => Buffer.alloc(0),
  );

  return out.length > 0;
}

async function resolveCommitParent(directory: string, commit: string): Promise<string> {
  const parent = await git(directory, "rev-parse", ["--verify", "--quiet", `${commit}^`]).catch(
    () => Buffer.alloc(0),
  );
  const text = parent.toString("utf8").trim();

  if (text.length > 0) {
    return text;
  }

  return emptyTree(directory);
}

interface ListedPath {
  path: string;
  fileStatus?: FileStatus | undefined;
  renamedFrom?: string | undefined;
  untracked?: boolean | undefined;
}

function fileStatusFromCode(code: string): FileStatus {
  if (code.startsWith("A")) {
    return "added";
  }

  if (code.startsWith("D")) {
    return "deleted";
  }

  if (code.startsWith("R") || code.startsWith("C")) {
    return "renamed";
  }

  return "modified";
}

export function parseNameStatusZ(output: Buffer): ListedPath[] {
  const tokens = output.toString("utf8").split("\0");
  const files: ListedPath[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];

    if (status === undefined || status.length === 0) {
      continue;
    }

    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];

      if (oldPath !== undefined && newPath !== undefined) {
        files.push({
          path: normalizeRelPath(newPath),
          fileStatus: "renamed",
          renamedFrom: normalizeRelPath(oldPath),
        });
      }

      i += 2;
    } else {
      const filePath = tokens[i + 1];

      if (filePath !== undefined && filePath.length > 0) {
        files.push({
          path: normalizeRelPath(filePath),
          fileStatus: fileStatusFromCode(status),
        });
      }

      i += 1;
    }
  }

  return files;
}

async function listUntrackedPaths(directory: string, paths: readonly string[]): Promise<string[]> {
  const out = await git(directory, "ls-files", ["--others", "--exclude-standard"], paths);

  return out
    .toString("utf8")
    .split("\0")
    .map(normalizeRelPath)
    .filter((item) => item.length > 0);
}

function makeChanges(
  diff: Buffer,
  path: string,
  renamedFrom: string | undefined,
  untracked: boolean,
): Changes {
  return {
    diff,
    renamedFrom,
    paths: renamedFrom === undefined ? [path] : [renamedFrom, path],
    untracked,
    intentToAdd: false,
    repository: undefined,
  };
}

async function readSingleGitDiff(
  directory: string,
  baseArgs: readonly string[],
  entry: ListedPath,
  hideWhitespace: boolean | undefined,
): Promise<UnhighlightedDiff> {
  const ws = hideWhitespace === true ? ignoringWhitespace : [];

  if (entry.untracked === true) {
    const diff = await git(directory, "diff", ["--no-index", ...ws], ["/dev/null", entry.path]);

    return diffOf(makeChanges(diff, entry.path, undefined, true));
  }

  if (entry.renamedFrom !== undefined) {
    const renamed = await git(directory, "diff", [...baseArgs, ...ws], [
      entry.renamedFrom,
      entry.path,
    ]);

    if (isRename(renamed)) {
      return diffOf(makeChanges(renamed, entry.path, entry.renamedFrom, false));
    }
  }

  const diff = await git(directory, "diff", [...baseArgs, ...ws], [entry.path]);
  const parsed = diffOf(makeChanges(diff, entry.path, undefined, false));

  if (
    hideWhitespace === true &&
    diff.length === 0 &&
    entry.fileStatus === "modified" &&
    parsed.kind === "unchanged"
  ) {
    return { ...parsed, kind: "whitespace" };
  }

  return parsed;
}

interface ParsedPatchFile {
  path: string;
  fileStatus: FileStatus;
  diff: UnhighlightedDiff;
}

const standardHunkHeader =
  /^@@ -(?<oldStart>\d+)(?:,(?<oldCount>\d+))? \+(?<newStart>\d+)(?:,(?<newCount>\d+))? @@/u;

function stripAllSpaces(text: string): string {
  return text.replace(/\s+/gu, "");
}

// Filters whitespace-only removed/added pairs inside a raw unified patch (matching GitHub ?w=1)
// and re-narrows hunks to 3 lines of context.
function stripWhitespaceOnlyPatchHunks(
  hunks: UnhighlightedDiff["hunks"],
): UnhighlightedDiff["hunks"] {
  const contextLines = 3;
  const narrowed: UnhighlightedDiff["hunks"] = [];

  for (const hunk of hunks) {
    const rewritten: UnhighlightedDiff["hunks"][number]["lines"] = [];
    let i = 0;

    while (i < hunk.lines.length) {
      const cur = hunk.lines[i];

      if (cur === undefined || cur.kind === "context") {
        if (cur !== undefined) {
          rewritten.push(cur);
        }

        i += 1;
        continue;
      }

      const removedRun: typeof hunk.lines = [];
      const addedRun: typeof hunk.lines = [];

      while (i < hunk.lines.length && hunk.lines[i]?.kind === "removed") {
        const line = hunk.lines[i];

        if (line !== undefined) {
          removedRun.push(line);
        }

        i += 1;
      }

      while (i < hunk.lines.length && hunk.lines[i]?.kind === "added") {
        const line = hunk.lines[i];

        if (line !== undefined) {
          addedRun.push(line);
        }

        i += 1;
      }

      if (removedRun.length === 0 || addedRun.length === 0) {
        rewritten.push(...removedRun, ...addedRun);
        continue;
      }

      // Match removed/added lines in order when their non-whitespace content is identical.
      let rIdx = 0;
      let aIdx = 0;

      while (rIdx < removedRun.length || aIdx < addedRun.length) {
        if (rIdx >= removedRun.length) {
          rewritten.push(...addedRun.slice(aIdx));
          break;
        }

        if (aIdx >= addedRun.length) {
          rewritten.push(...removedRun.slice(rIdx));
          break;
        }

        const rLine = removedRun[rIdx];
        const aLine = addedRun[aIdx];

        if (rLine === undefined || aLine === undefined) {
          break;
        }

        const rKey = stripAllSpaces(rLine.text);
        const aKey = stripAllSpaces(aLine.text);

        if (rKey === aKey) {
          rewritten.push({ kind: "context", text: aLine.text, newline: aLine.newline });
          rIdx += 1;
          aIdx += 1;
          continue;
        }

        // Look ahead slightly to align when extra lines were inserted/removed around a whitespace-only line.
        let matchedAdded = -1;

        for (let k = aIdx + 1; k < addedRun.length; k += 1) {
          const cand = addedRun[k];

          if (cand !== undefined && stripAllSpaces(cand.text) === rKey) {
            matchedAdded = k;
            break;
          }
        }

        let matchedRemoved = -1;

        for (let k = rIdx + 1; k < removedRun.length; k += 1) {
          const cand = removedRun[k];

          if (cand !== undefined && stripAllSpaces(cand.text) === aKey) {
            matchedRemoved = k;
            break;
          }
        }

        if (
          matchedAdded !== -1 &&
          (matchedRemoved === -1 || matchedAdded - aIdx <= matchedRemoved - rIdx)
        ) {
          rewritten.push(...addedRun.slice(aIdx, matchedAdded));
          const paired = addedRun[matchedAdded];

          if (paired !== undefined) {
            rewritten.push({ kind: "context", text: paired.text, newline: paired.newline });
          }

          rIdx += 1;
          aIdx = matchedAdded + 1;
        } else if (matchedRemoved !== -1) {
          rewritten.push(...removedRun.slice(rIdx, matchedRemoved));
          rewritten.push({ kind: "context", text: aLine.text, newline: aLine.newline });
          rIdx = matchedRemoved + 1;
          aIdx += 1;
        } else {
          rewritten.push(rLine, aLine);
          rIdx += 1;
          aIdx += 1;
        }
      }
    }

    // Re-slice rewritten lines into 3-line-context hunks, dropping hunks with no non-ws changes.
    const ranges: [number, number][] = [];

    for (let idx = 0; idx < rewritten.length; idx += 1) {
      if (rewritten[idx]?.kind !== "context") {
        const last = ranges.at(-1);

        if (last !== undefined && idx - last[1] - 1 <= 2 * contextLines) {
          last[1] = idx;
        } else {
          ranges.push([idx, idx]);
        }
      }
    }

    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    let cursor = 0;

    for (const [first, last] of ranges) {
      const start = Math.max(0, first - contextLines);
      const end = Math.min(rewritten.length, last + contextLines + 1);

      for (let k = cursor; k < start; k += 1) {
        const line = rewritten[k];

        if (line !== undefined) {
          if (line.kind !== "added") {
            oldLine += 1;
          }

          if (line.kind !== "removed") {
            newLine += 1;
          }
        }
      }

      const slice = rewritten.slice(start, end);

      narrowed.push({
        oldStart: oldLine,
        newStart: newLine,
        lines: slice,
      });

      for (const line of slice) {
        if (line.kind !== "added") {
          oldLine += 1;
        }

        if (line.kind !== "removed") {
          newLine += 1;
        }
      }

      cursor = end;
    }
  }

  return narrowed;
}

function stripGitPrefix(raw: string): string {
  const cleaned = decodePatchPath(raw.trim().split("\t")[0] ?? "");

  if (cleaned.startsWith("a/") || cleaned.startsWith("b/")) {
    return normalizeRelPath(cleaned.slice(2));
  }

  return normalizeRelPath(cleaned);
}

function decodePatchPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const bytes: Buffer[] = [];
  const escapes: Record<string, string> = {
    a: "\x07",
    b: "\b",
    t: "\t",
    n: "\n",
    v: "\v",
    f: "\f",
    r: "\r",
    '"': '"',
    "\\": "\\",
  };
  const parts = path.slice(1, -1).match(/\\[0-7]{1,3}|\\.|[^\\]+/gu) ?? [];
  for (const part of parts) {
    if (/^\\[0-7]/u.test(part)) bytes.push(Buffer.from([Number.parseInt(part.slice(1), 8)]));
    else
      bytes.push(
        Buffer.from(part.startsWith("\\") ? (escapes[part.slice(1)] ?? part.slice(1)) : part),
      );
  }
  return Buffer.concat(bytes).toString("utf8");
}

// Delimit files using hunk line counts. A removed line may itself start with "--- ".
export function splitUnifiedPatch(patchText: string): string[][] {
  const blocks: string[][] = [];
  let current: string[] = [];
  let remainingOld = 0;
  let remainingNew = 0;
  let hasHunk = false;
  for (const line of patchText.replaceAll("\r\n", "\n").split("\n")) {
    const header = standardHunkHeader.exec(line)?.groups;
    const inHunk = remainingOld > 0 || remainingNew > 0;
    if (!inHunk && (line.startsWith("diff --git ") || (hasHunk && line.startsWith("--- ")))) {
      if (current.length > 0) blocks.push(current);
      current = [];
      hasHunk = false;
    }
    current.push(line);
    if (header !== undefined) {
      remainingOld = Number(header["oldCount"] ?? 1);
      remainingNew = Number(header["newCount"] ?? 1);
      hasHunk = true;
    } else if (inHunk) {
      const kind = line.charAt(0);
      if (kind === "-" || kind === " ") remainingOld -= 1;
      if (kind === "+" || kind === " ") remainingNew -= 1;
    }
  }
  if (current.length > 0) blocks.push(current);
  return blocks;
}

export function parseRawUnifiedPatch(
  patchText: string,
  hideWhitespace?: boolean | undefined,
): ParsedPatchFile[] {
  const blocks = splitUnifiedPatch(patchText);

  const results: ParsedPatchFile[] = [];

  for (const block of blocks) {
    let oldPath: string | undefined;
    let newPath: string | undefined;
    let renamedFrom: string | undefined;
    let oldMode: string | undefined;
    let newMode: string | undefined;
    let isNewFile = false;
    let isDeletedFile = false;
    let isBinary = false;

    const rawHunks: UnhighlightedDiff["hunks"] = [];
    let currentHunk: UnhighlightedDiff["hunks"][number] | undefined;

    for (let i = 0; i < block.length; i += 1) {
      const line = block[i] ?? "";

      if (currentHunk === undefined) {
        if (line.startsWith("diff --git ")) {
          const match = /^diff --git ("(?:\\.|[^"\\])*"|a\/.*?) ("(?:\\.|[^"\\])*"|b\/.*)$/u.exec(
            line,
          );
          if (match?.[1] !== undefined && match[2] !== undefined) {
            oldPath = stripGitPrefix(match[1]);
            newPath = stripGitPrefix(match[2]);
          }
        } else if (line.startsWith("rename from ")) {
          renamedFrom = normalizeRelPath(decodePatchPath(line.slice("rename from ".length).trim()));
        } else if (line.startsWith("rename to ")) {
          newPath = normalizeRelPath(decodePatchPath(line.slice("rename to ".length).trim()));
        } else if (line.startsWith("old mode ")) {
          oldMode = line.slice("old mode ".length).trim();
        } else if (line.startsWith("new mode ")) {
          newMode = line.slice("new mode ".length).trim();
        } else if (line.startsWith("new file mode ")) {
          isNewFile = true;
        } else if (line.startsWith("deleted file mode ")) {
          isDeletedFile = true;
        } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
          isBinary = true;
        } else if (line.startsWith("--- ")) {
          const parsed = line.slice(4).trim();

          if (parsed === "/dev/null") {
            isNewFile = true;
          } else {
            oldPath = stripGitPrefix(parsed);
          }
        } else if (line.startsWith("+++ ")) {
          const parsed = line.slice(4).trim();

          if (parsed === "/dev/null") {
            isDeletedFile = true;
          } else {
            newPath = stripGitPrefix(parsed);
          }
        }
      }

      const headerMatch = standardHunkHeader.exec(line);

      if (headerMatch?.groups !== undefined) {
        currentHunk = {
          oldStart: Number(headerMatch.groups["oldStart"] ?? "1"),
          newStart: Number(headerMatch.groups["newStart"] ?? "1"),
          lines: [],
        };
        rawHunks.push(currentHunk);
        continue;
      }

      if (currentHunk === undefined) {
        continue;
      }

      if (line.startsWith("\\")) {
        continue;
      }

      const prefix = line.charAt(0);
      const nextIsNoNewline = (block[i + 1] ?? "").startsWith("\\");

      if (prefix === "+" || prefix === "-" || prefix === " ") {
        const kind = prefix === "+" ? "added" : prefix === "-" ? "removed" : "context";

        currentHunk.lines.push({
          kind,
          text: line.slice(1),
          newline: !nextIsNoNewline,
        });
      }
    }

    const filePath = newPath ?? oldPath;

    if (filePath === undefined) {
      continue;
    }

    const hadTextChanges = rawHunks.some((h) => h.lines.some((l) => l.kind !== "context"));
    const hunks =
      hideWhitespace === true && !isNewFile && !isDeletedFile
        ? stripWhitespaceOnlyPatchHunks(rawHunks)
        : rawHunks;
    const allLines = hunks.flatMap((h) => h.lines);
    const added = allLines.filter((l) => l.kind === "added").length;
    const removed = allLines.filter((l) => l.kind === "removed").length;
    const fileStatus: FileStatus =
      renamedFrom !== undefined
        ? "renamed"
        : isNewFile
          ? "added"
          : isDeletedFile
            ? "deleted"
            : "modified";

    // Pad contents arrays so syntax highlighter indices align with 1-based hunk line numbers.
    const oldLines: string[] = [];
    const newLines: string[] = [];

    for (const hunk of hunks) {
      let oldIdx = Math.max(0, hunk.oldStart - 1);
      let newIdx = Math.max(0, hunk.newStart - 1);

      for (const line of hunk.lines) {
        if (line.kind !== "added") {
          while (oldLines.length < oldIdx) {
            oldLines.push("");
          }

          oldLines[oldIdx] = line.text;
          oldIdx += 1;
        }

        if (line.kind !== "removed") {
          while (newLines.length < newIdx) {
            newLines.push("");
          }

          newLines[newIdx] = line.text;
          newIdx += 1;
        }
      }
    }

    const kind: UnhighlightedDiff["kind"] = isBinary
      ? "binary"
      : hunks.length > 0
        ? "text"
        : hideWhitespace === true && hadTextChanges
          ? "whitespace"
          : renamedFrom !== undefined
            ? "renamed"
            : "unchanged";

    results.push({
      path: filePath,
      fileStatus,
      diff: {
        version: versionOf(hideWhitespace === true ? `w=1\n${block.join("\n")}` : block.join("\n")),
        kind,
        ...(renamedFrom !== undefined ? { renamedFrom } : {}),
        ...(oldMode !== undefined && newMode !== undefined
          ? { mode: { old: oldMode, new: newMode } }
          : {}),
        added,
        removed,
        hunks,
        contents: { old: oldLines, new: newLines },
      },
    });
  }

  return results.toSorted((a, b) => compareGitHubDiffPath(a.path, b.path));
}

interface PullFileContent extends PullReviewFile {
  rawPatch?: string | undefined;
  complete: boolean;
  baseVersion?: string | undefined;
}

async function pullReviewFiles(
  source: PullRequestSource,
  commitHash?: string,
): Promise<PullReviewFile[]> {
  return (await loadPullReviewFiles(source, commitHash)).files;
}

// Map GitHub's file metadata to exact patch text, recovering omitted/truncated hunks from the
// full PR diff when GitHub supplies it. Do not invent lines for an unavailable patch.
export async function pullReviewContent(
  source: PullRequestSource,
  commitHash?: string,
): Promise<PullFileContent[]> {
  const { files, fullPatch, baseCommit } = await loadPullReviewFiles(source, commitHash);
  const fullByPath = new Map<string, { rawPatch: string; diff: UnhighlightedDiff }>();
  if (fullPatch !== undefined) {
    for (const block of splitUnifiedPatch(fullPatch)) {
      const rawPatch = block.join("\n");
      for (const parsed of parseRawUnifiedPatch(rawPatch)) {
        fullByPath.set(parsed.path, { rawPatch, diff: parsed.diff });
      }
    }
  }
  return files.map((file) => {
    const baseVersion = file.fileStatus === "added" && file.previousPath === undefined ? "absent"
      : baseCommit === undefined ? undefined : `${baseCommit}:${file.previousPath ?? file.path}`;
    const full = fullByPath.get(file.path);
    if (
      full !== undefined &&
      full.diff.added === file.added &&
      full.diff.removed === file.removed
    ) {
      return { ...file, rawPatch: full.rawPatch, complete: true, baseVersion };
    }
    if (hasCompletePatch(file)) return { ...file, rawPatch: file.patch, complete: true, baseVersion };
    return { ...file, complete: false, baseVersion };
  });
}

async function readStoredPullDiff(
  source: PullRequestSource,
  resolvedDirectory: string,
  section: ReviewSection,
  hideWhitespace: boolean | undefined,
  expandedSet: ReadonlySet<string>,
  commitHash?: string,
): Promise<RpcOutput<typeof aiReviewSectionDiffRpc>> {
  try {
    const filter = section.files?.length ? new Set(section.files.map(normalizeRelPath)) : undefined;
    const content = (await pullReviewContent(source, commitHash)).filter(
      (file) => filter === undefined || filter.has(file.path),
    );
    const files: SectionFileDiff[] = await highlightedTogether((highlight) =>
      content.map(async (file) => {
        if (!file.complete) {
          return {
            path: file.path,
            error: "GitHub did not return the complete text diff for this file.",
          };
        }
        const diff = pullFileDiff(file, hideWhitespace);
        if (diff === undefined)
          return { path: file.path, error: "Unable to parse the GitHub diff." };
        const prepared = expandedSet.has(file.path) ? diff : collapsed(diff, false);
        return {
          ...(await highlight(prepared, file.path, false)),
          path: file.path,
          fileStatus: file.fileStatus,
        };
      }),
    );
    return { resolvedDirectory, files };
  } catch (error) {
    return {
      resolvedDirectory,
      files: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function pullFileDiff(file: PullFileContent, hideWhitespace?: boolean): UnhighlightedDiff | undefined {
  if (!file.complete) return undefined;
  const raw = file.rawPatch?.startsWith("diff --git ") === true
    ? file.rawPatch
    : `--- ${file.fileStatus === "added" ? "/dev/null" : "a/file"}\n` +
      `+++ ${file.fileStatus === "deleted" ? "/dev/null" : "b/file"}\n${file.rawPatch ?? ""}`;
  const diff = parseRawUnifiedPatch(raw, hideWhitespace)[0]?.diff;
  return diff !== undefined && file.previousPath !== undefined
    ? { ...diff, renamedFrom: file.previousPath }
    : diff;
}

function suppliedFiles(source: Extract<ReviewSection["source"], { kind: "patch" }>, hideWhitespace?: boolean): ParsedPatchFile[] {
  const contents = new Map(source.fileContents?.map(({ path, text }) => [normalizeRelPath(path), text]));
  return parseRawUnifiedPatch(source.patch, hideWhitespace).map((file) => {
    const text = contents.get(file.path);
    return text === undefined ? file : {
      ...file,
      diff: { ...file.diff, version: versionOf(`${file.diff.version}\0${text}`) },
    };
  });
}

async function readPullRequestCommits(
  source: PullRequestSource,
  resolvedDirectory: string,
): Promise<RpcOutput<typeof aiReviewSectionCommitsRpc>> {
  try {
    const snapshot = await loadPullReview(source.snapshotId);
    if (snapshot.url !== parsePullRequestUrl(source.url).url)
      throw new Error("The PR URL does not match its saved snapshot.");
    const baseStats = snapshot.files.reduce(
      (stats, file) => ({
        files: stats.files + 1,
        added: stats.added + file.added,
        removed: stats.removed + file.removed,
      }),
      { files: 0, added: 0, removed: 0 },
    );
    return {
      resolvedDirectory,
      branch: snapshot.headRef,
      baseRef: snapshot.baseRef,
      headRef: snapshot.headRef,
      baseStats,
      totalCommits: snapshot.totalCommits,
      commits: snapshot.commits,
    };
  } catch (error) {
    return {
      resolvedDirectory,
      commits: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function listGitFilesForSection(
  directory: string,
  source: GitDiffSource,
  paths: readonly string[],
): Promise<{ baseArgs: string[]; entries: ListedPath[] }> {
  const listWorking = async (baseArgs: string[]) => {
    const [trackedRaw, untracked] = await Promise.all([
      git(directory, "diff", ["--name-status", "-z", ...baseArgs], paths),
      listUntrackedPaths(directory, paths),
    ]);
    const tracked = parseNameStatusZ(trackedRaw);
    const trackedSet = new Set(tracked.map((item) => item.path));
    const extra: ListedPath[] = untracked
      .filter((item) => !trackedSet.has(item))
      .map((path) => ({ path, fileStatus: "added", untracked: true }));

    return { baseArgs, entries: [...tracked, ...extra] };
  };

  switch (source.kind) {
    case "working": {
      const base = (await hasHeadCommit(directory)) ? "HEAD" : await emptyTree(directory);
      return listWorking([base]);
    }

    case "staged": {
      const base = (await hasHeadCommit(directory)) ? "HEAD" : await emptyTree(directory);
      const baseArgs = ["--cached", base];
      const raw = await git(directory, "diff", ["--name-status", "-z", ...baseArgs], paths);

      return { baseArgs, entries: parseNameStatusZ(raw) };
    }

    case "unstaged": {
      return listWorking([]);
    }

    case "commit": {
      const parent = await resolveCommitParent(directory, source.commit);
      const baseArgs = [parent, source.commit];
      const raw = await git(directory, "diff", ["--name-status", "-z", ...baseArgs], paths);

      return { baseArgs, entries: parseNameStatusZ(raw) };
    }

    case "range": {
      const to = source.to ?? "HEAD";
      const isWorktree = to === "WORKTREE";
      const mergeBaseOut = await git(directory, "merge-base", [
        source.from,
        isWorktree ? "HEAD" : to,
      ]).catch(() => Buffer.alloc(0));
      const mergeBase = mergeBaseOut.toString("utf8").split("\n")[0]?.trim() ?? "";
      const effectiveFrom = mergeBase.length > 0 ? mergeBase : source.from;
      if (isWorktree) {
        return listWorking([effectiveFrom]);
      }
      const baseArgs = [effectiveFrom, to];
      const trackedRaw = await git(directory, "diff", ["--name-status", "-z", ...baseArgs], paths);

      return { baseArgs, entries: parseNameStatusZ(trackedRaw) };
    }
  }
}

function effectiveGitTarget(
  section: ReviewSection,
  override?: SectionGitTarget | undefined,
): SectionGitTarget {
  return {
    worktree: override?.worktree ?? section.git?.worktree,
    branch: override?.branch ?? section.git?.branch,
    baseBranch: override?.baseBranch ?? section.git?.baseBranch,
  };
}

function relativeInside(root: string, path: string): string | undefined {
  const rel = relative(root, path);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)
    ? undefined
    : normalizeRelPath(rel);
}

async function canonicalScope(path: string): Promise<string> {
  const physical = await realpath(path).catch(() => undefined);
  if (physical !== undefined) return physical;
  const parent = dirname(path);
  return parent === path ? path : resolve(await canonicalScope(parent), relative(parent, path));
}

async function repositoryRoot(directory: string, allowMissing = false): Promise<string> {
  let candidate = directory;
  while (allowMissing && !(await stat(candidate).catch(() => null))?.isDirectory()) {
    const parent = dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  const root =
    (await git(candidate, "rev-parse", ["--show-toplevel"]))
      .toString("utf8")
      .split("\n")[0]
      ?.trim() ?? "";
  if (root.length === 0) throw new Error(`No Git repository at ${directory}`);
  return resolve(root);
}

interface GitSectionLocation {
  repoDir: string;
  directory: string;
  prefix: string;
}

// A worktree binding selects the repository/ref, while section.directory defines the path scope.
// Both can be present in older reviews, with annotations and file whitelists relative to the scope.
async function gitSectionLocation(
  workspaceDirectory: string,
  section: ReviewSection,
  target: SectionGitTarget,
): Promise<GitSectionLocation> {
  const declared = await canonicalScope(
    resolveSectionDirectory(workspaceDirectory, section.directory),
  );
  const bound =
    target.worktree === undefined
      ? declared
      : resolveSectionDirectory(workspaceDirectory, target.worktree);
  const repoDir = await canonicalScope(await repositoryRoot(bound, target.worktree === undefined));
  let prefix = relativeInside(repoDir, declared);
  if (prefix === undefined) {
    const originalRoot = await repositoryRoot(declared, true).catch(() =>
      section.git?.worktree === undefined
        ? declared
        : resolveSectionDirectory(workspaceDirectory, section.git.worktree),
    );
    prefix = relativeInside(originalRoot, declared) ?? "";
  }
  return { repoDir, directory: resolve(repoDir, prefix), prefix };
}

function sectionPath(prefix: string, repoPath: string): string {
  return prefix.length > 0 && repoPath.startsWith(`${prefix}/`)
    ? repoPath.slice(prefix.length + 1)
    : repoPath;
}

function repoPath(prefix: string, path: string): string {
  const normalized = normalizeRelPath(path);
  return prefix.length > 0 && !normalized.startsWith(`${prefix}/`)
    ? `${prefix}/${normalized}`
    : normalized;
}

interface ScopedEntry extends ListedPath {
  displayPath: string;
}

async function sectionGitChanges(
  workspaceDirectory: string,
  section: ReviewSection,
  gitOverride: SectionGitTarget | undefined,
  commitHash: string | undefined,
): Promise<{ location: GitSectionLocation; baseArgs: string[]; entries: ScopedEntry[] }> {
  const target = effectiveGitTarget(section, gitOverride);
  const location = await gitSectionLocation(workspaceDirectory, section, target);
  const source =
    commitHash !== undefined
      ? { kind: "commit" as const, commit: commitHash }
      : await effectiveDiffSource(location.repoDir, section, gitOverride);
  const paths = location.prefix.length > 0 ? [`${location.prefix}/`] : [];
  const { baseArgs, entries } = await listGitFilesForSection(location.repoDir, source, paths);
  const whitelist =
    section.files !== undefined && section.files.length > 0
      ? new Map(
          section.files.map((path) => [repoPath(location.prefix, path), normalizeRelPath(path)]),
        )
      : undefined;
  const scoped = entries.flatMap((entry): ScopedEntry[] => {
    const listed =
      whitelist?.get(entry.path) ??
      (entry.renamedFrom !== undefined ? whitelist?.get(entry.renamedFrom) : undefined);
    const displayPath =
      listed ??
      (whitelist === undefined || commitHash !== undefined
        ? sectionPath(location.prefix, entry.path)
        : undefined);
    return displayPath === undefined ? [] : [{ ...entry, displayPath }];
  });
  return { location, baseArgs, entries: scoped };
}

export interface ReviewSourceFile {
  path: string;
  previousPath?: string | undefined;
  worktreePath?: string | undefined;
  version: string;
  baseVersion?: string | undefined;
  structure?: string | undefined;
  hunks?: UnhighlightedDiff["hunks"] | undefined;
}

export async function liveReviewWorktree(workspaceDirectory: string, section: ReviewSection) {
  if (section.source.kind !== "range" && section.source.kind !== "working") return;
  const location = await gitSectionLocation(workspaceDirectory, section, effectiveGitTarget(section));
  const refs = await reviewRefs(location.repoDir, section);
  if (refs.branch === "HEAD" || !refs.live) return;
  if (section.git?.branch !== undefined && await resolveSymbolicName(location.repoDir, section.git.branch) !== refs.branch) return;
  return { ...location, branch: refs.branch, baseRef: refs.baseRef };
}

export async function reviewRebaseInProgress(workspaceDirectory: string, section: ReviewSection): Promise<boolean> {
  if (section.source.kind !== "range" && section.source.kind !== "working") return false;
  const { repoDir } = await gitSectionLocation(workspaceDirectory, section, effectiveGitTarget(section));
  for (const name of ["rebase-merge", "rebase-apply"]) {
    const path = await gitPathOf(repoDir, name);
    if ((await stat(path).catch(() => null))?.isDirectory()) return true;
  }
  return false;
}

export function reviewPathOf(section: ReviewSection, prefix: string, path: string): string | undefined {
  if (prefix && !path.startsWith(`${prefix}/`)) return;
  if (!section.files?.length) return sectionPath(prefix, path);
  return section.files.find((file) => repoPath(prefix, file) === path);
}

// Use the canonical source, independent of whitespace, file expansion, and commit preview settings.
export async function readReviewSourceFiles(
  workspaceDirectory: string,
  section: ReviewSection,
  paths?: ReadonlySet<string>,
): Promise<ReviewSourceFile[]> {
  const included = (path: string) => paths === undefined || paths.has(path);
  const storedFileIncluded = (path: string) => included(path) &&
    (section.files === undefined || section.files.length === 0 || section.files.includes(path));
  if (section.source.kind === "pull-request") {
    return (await pullReviewContent(section.source)).filter(({ path }) => storedFileIncluded(path)).map((file) => {
      const diff = pullFileDiff(file);
      const { baseVersion, ...patch } = file;
      return {
        path: file.path,
        previousPath: file.previousPath,
        version: versionOf(JSON.stringify(patch)),
        baseVersion,
        hunks: diff !== undefined && textDiffKinds.has(diff.kind) &&
          (file.rawPatch !== undefined || file.fileStatus === "renamed") ? diff.hunks : undefined,
      };
    });
  }
  if (section.source.kind === "patch") {
    return suppliedFiles(section.source).filter(({ path }) => storedFileIncluded(path)).map(({ path, diff, fileStatus }) => ({
      path,
      previousPath: diff.renamedFrom,
      version: diff.version,
      baseVersion: fileStatus === "added" ? "absent" : undefined,
      hunks: textDiffKinds.has(diff.kind) ? diff.hunks : undefined,
    }));
  }
  const { location, baseArgs, entries } = await sectionGitChanges(workspaceDirectory, section, undefined, undefined);
  const files: ReviewSourceFile[] = [];
  const picked = entries.filter(({ displayPath }) => included(displayPath));
  for (let offset = 0; offset < picked.length; offset += 16) {
    files.push(...await Promise.all(picked.slice(offset, offset + 16).map(async (entry) => {
      const diff = await readSingleGitDiff(location.repoDir, baseArgs, entry, false);
      return {
        path: entry.displayPath,
        worktreePath: entry.path,
        previousPath: entry.renamedFrom === undefined ? undefined : sectionPath(location.prefix, entry.renamedFrom),
        version: diff.version,
        structure: JSON.stringify([entry.fileStatus, diff.kind, diff.mode, entry.renamedFrom]),
        baseVersion: entry.fileStatus === "added" ? "absent" : diff.kind === "text"
          ? versionOf(JSON.stringify(diff.hunks.flatMap(({ lines }) =>
            lines.filter(({ kind }) => kind !== "added").map(({ text, newline }) => [text, newline]),
          ))) : undefined,
        hunks: textDiffKinds.has(diff.kind) ? diff.hunks : undefined,
      };
    })));
  }
  return files.sort((a, b) => compareGitHubDiffPath(a.path, b.path));
}

type FileLinesInput = RpcInput<typeof aiReviewFileLinesRpc>;
type FileSide = "old" | "new";
const textDiffKinds = new Set(["text", "whitespace", "mode", "renamed", "unchanged"]);

function checkedFileText(bytes: Buffer): string {
  if (bytes.length > largestContents) throw new Error("The file is too large to display.");
  if (bytes.subarray(0, 8000).includes(0)) throw new Error("This file is binary.");
  return bytes.toString("utf8");
}

function completePatchText(diff: UnhighlightedDiff, status: FileStatus): string | undefined {
  if (status !== "added" && status !== "deleted") return undefined;
  const side = status === "added" ? "new" : "old";
  let nextLine = 1;
  const text: string[] = [];
  for (const hunk of diff.hunks) {
    const start = side === "new" ? hunk.newStart : hunk.oldStart;
    const lines = hunk.lines.filter(({ kind }) => kind !== (side === "old" ? "added" : "removed"));
    if (lines.length === 0) continue;
    if (start !== nextLine) return undefined;
    nextLine += lines.length;
    for (const line of lines) text.push(line.text + (line.newline ? "\n" : ""));
  }
  return text.join("");
}

async function localReviewedText(input: FileLinesInput) {
  const { location, baseArgs, entries } = await sectionGitChanges(input.workspaceDirectory, input.section, input.gitOverride, input.commitHash);
  const entry = entries.find(({ displayPath }) => displayPath === input.path);
  if (entry === undefined) throw new Error("This file is no longer in the selected diff.");
  const diff = await readSingleGitDiff(location.repoDir, baseArgs, entry, input.hideWhitespace);
  if (!textDiffKinds.has(diff.kind)) throw new Error("This file does not have a text view.");
  const side: FileSide = entry.fileStatus === "deleted" ? "old" : "new";
  const staged = baseArgs[0] === "--cached";
  const ref = side === "old" ? (staged ? baseArgs[1] ?? "" : baseArgs[0] ?? "")
    : staged ? "" : baseArgs[1];
  const repoPath = side === "old" ? entry.renamedFrom ?? entry.path : entry.path;
  if (ref !== undefined) {
    const object = (await git(location.repoDir, "rev-parse", ["--verify", "--end-of-options", `${ref}:${repoPath}`])).toString("utf8").trim();
    const size = Number((await git(location.repoDir, "cat-file", ["-s", object])).toString("utf8"));
    if (size > largestContents) throw new Error("The file is too large to display.");
    const bytes = await git(location.repoDir, "cat-file", ["blob", object]);
    return { side, text: checkedFileText(bytes), diff };
  }
  const filePath = resolve(location.repoDir, repoPath);
  if (!(await lstat(filePath)).isFile()) throw new Error("This worktree path is not a regular file.");
  const physical = await canonicalScope(filePath);
  const path = relativeInside(location.repoDir, physical);
  if (path === undefined) throw new Error("This file is outside the selected worktree.");
  const contents = await readContents({ directory: location.repoDir, path });
  if (contents.status !== "read") throw new Error(`The worktree file cannot be displayed (${contents.status}).`);
  return { side, text: contents.text, diff };
}

async function storedReviewedText(input: FileLinesInput) {
  const { source } = input.section;
  if (source.kind !== "patch" && source.kind !== "pull-request") throw new Error("Expected a stored review source.");
  const whitelist = input.section.files;
  if ((source.kind === "pull-request" || input.commitHash === undefined) && whitelist?.length && !whitelist.includes(input.path)) {
    throw new Error("This file is outside the selected review section.");
  }
  if (source.kind === "patch") {
    const file = suppliedFiles(source, input.hideWhitespace).find(({ path }) => path === input.path);
    if (file === undefined || !textDiffKinds.has(file.diff.kind)) throw new Error("This patch has no text file at this path.");
    const text = source.fileContents?.find(({ path }) => normalizeRelPath(path) === input.path)?.text ?? completePatchText(file.diff, file.fileStatus);
    if (text === undefined) throw new Error("The supplied patch omits the rest of this file. Include fileContents with the patch to display it.");
    return { side: file.fileStatus === "deleted" ? "old" as const : "new" as const, text, diff: file.diff };
  }
  const file = (await pullReviewContent(source, input.commitHash)).find(({ path }) => path === input.path);
  if (file === undefined) throw new Error("This file is no longer in the selected pull request diff.");
  const diff = pullFileDiff(file, input.hideWhitespace);
  if (diff !== undefined && !textDiffKinds.has(diff.kind)) throw new Error("This file does not have a text view.");
  const fromPatch = diff === undefined ? undefined : completePatchText(diff, file.fileStatus);
  const text = fromPatch ? fromPatch : checkedFileText(await readPullFileBytes(source, file, input.commitHash));
  return { side: file.fileStatus === "deleted" ? "old" as const : "new" as const, text, diff };
}

export async function readAiReviewFileLines(input: FileLinesInput): Promise<RpcOutput<typeof aiReviewFileLinesRpc>> {
  try {
    const isStored = input.section.source.kind === "pull-request" ||
      (input.section.source.kind === "patch" && input.commitHash === undefined);
    const { side, text, diff } = await (isStored ? storedReviewedText(input) : localReviewedText(input));
    if (input.version !== undefined && diff?.version !== input.version) {
      throw new Error("The file changed. Refresh the diff and try again.");
    }
    if (Buffer.byteLength(text) > largestContents) throw new Error("The file is too large to display.");
    const endsInNewline = text.endsWith("\n");
    const lines = text.length === 0 ? [] : text.split("\n");
    if (endsInNewline) lines.pop();
    for (const hunk of diff?.hunks ?? []) {
      let index = (side === "new" ? hunk.newStart : hunk.oldStart) - 1;
      for (const line of hunk.lines) {
        if (line.kind === (side === "new" ? "removed" : "added")) continue;
        const actual = lines[index];
        const ignoreSpaces = line.kind === "context" && input.hideWhitespace === true;
        const sameText = actual !== undefined && (ignoreSpaces
          ? stripAllSpaces(actual) === stripAllSpaces(line.text)
          : actual.replace(/\r$/u, "") === line.text.replace(/\r$/u, ""));
        if (!sameText) {
          throw new Error("The file contents do not match the displayed diff. Refresh the diff and try again.");
        }
        index += 1;
      }
    }
    const offset = input.startLine - 1;
    const highlighted = await highlightFileLines(lines, input.path, offset, input.limit);
    return {
      status: "read",
      side,
      totalLines: lines.length,
      lines: highlighted.map((line, index) => ({
        ...line,
        number: input.startLine + index,
        newline: endsInNewline || input.startLine + index < lines.length,
      })),
    };
  } catch (error) {
    return { status: "unavailable", reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function readAiReviewSectionDiff({
  workspaceDirectory,
  section,
  hideWhitespace,
  commitHash,
  gitOverride,
  expandPaths,
}: RpcInput<typeof aiReviewSectionDiffRpc>): Promise<RpcOutput<typeof aiReviewSectionDiffRpc>> {
  const resolvedDirectory = resolveSectionDirectory(workspaceDirectory, section.directory);
  const trimmedCommit = commitHash?.trim();
  const isSingleCommit = trimmedCommit !== undefined && trimmedCommit.length > 0;
  const expandedSet = new Set((expandPaths ?? []).map(normalizeRelPath));
  const filterSet =
    !isSingleCommit && section.files !== undefined && section.files.length > 0
      ? new Set(section.files.map(normalizeRelPath))
      : undefined;

  if (section.source.kind === "pull-request") {
    return readStoredPullDiff(
      section.source,
      resolvedDirectory,
      section,
      hideWhitespace,
      expandedSet,
      isSingleCommit ? trimmedCommit : undefined,
    );
  }

  if (!isSingleCommit && section.source.kind === "patch") {
    const parsed = suppliedFiles(section.source, hideWhitespace).filter(
      (item) => filterSet === undefined || filterSet.has(item.path),
    );
    const files: SectionFileDiff[] = await highlightedTogether((highlight) =>
      parsed.map(async ({ path, fileStatus, diff }) => {
        const prepared = expandedSet.has(path) ? diff : collapsed(diff, false);
        const shown = await highlight(prepared, path, false);

        return { ...shown, path, fileStatus };
      }),
    );

    return { resolvedDirectory, files };
  }

  try {
    const { location, baseArgs, entries } = await sectionGitChanges(
      workspaceDirectory,
      section,
      gitOverride,
      isSingleCommit ? trimmedCommit : undefined,
    );
    const sortedFiltered = entries.toSorted((a, b) =>
      compareGitHubDiffPath(a.displayPath, b.displayPath),
    );

    const [generated, rawResults] = await Promise.all([
      sortedFiltered.length > 0
        ? generatedPaths(
            location.repoDir,
            sortedFiltered.map((entry) => entry.path),
          ).catch(() => new Set<string>())
        : Promise.resolve(new Set<string>()),
      Promise.all(
        sortedFiltered.map(async (entry) => {
          try {
            const read = await readSingleGitDiff(location.repoDir, baseArgs, entry, hideWhitespace);

            return {
              path: entry.displayPath,
              repoPath: entry.path,
              fileStatus: entry.fileStatus,
              read,
            };
          } catch (error) {
            return {
              path: entry.displayPath,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      ),
    ]);

    const files: SectionFileDiff[] = await highlightedTogether((highlight) =>
      rawResults.map(async (item) => {
        if ("error" in item && item.error !== undefined) {
          return { path: item.path, error: item.error };
        }

        const prepared = expandedSet.has(item.path)
          ? item.read
          : collapsed(item.read, generated.has(item.repoPath));
        const shown = await highlight(prepared, item.path, false);

        return {
          ...shown,
          path: item.path,
          ...(item.fileStatus !== undefined ? { fileStatus: item.fileStatus } : {}),
        };
      }),
    );

    return { resolvedDirectory: location.directory, files };
  } catch (error) {
    return {
      resolvedDirectory,
      files: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

type SearchInput = RpcInput<typeof aiReviewSearchRpc>;

async function* diffsForSearch(
  { workspaceDirectory, hideWhitespace }: SearchInput,
  { section, gitOverride }: SearchInput["sections"][number],
): AsyncGenerator<{ path: string; diff: UnhighlightedDiff | undefined }> {
  const files = new Set(section.files?.map(normalizeRelPath));
  const includes = (path: string) => files.size === 0 || files.has(path);

  if (section.source.kind === "pull-request") {
    const content = await pullReviewContent(section.source);
    for (const file of content.toSorted((a, b) => compareGitHubDiffPath(a.path, b.path))) {
      if (includes(file.path)) yield { path: file.path, diff: pullFileDiff(file, hideWhitespace) };
    }
    return;
  }
  if (section.source.kind === "patch") {
    for (const { path, diff } of suppliedFiles(section.source, hideWhitespace)) {
      if (includes(path)) yield { path, diff };
    }
    return;
  }

  const { location, baseArgs, entries } = await sectionGitChanges(workspaceDirectory, section, gitOverride, undefined);
  const sorted = entries.toSorted((a, b) => compareGitHubDiffPath(a.displayPath, b.displayPath));
  for (let start = 0; start < sorted.length; start += 16) {
    yield* await Promise.all(sorted.slice(start, start + 16).map(async (entry) => ({
      path: entry.displayPath,
      diff: await readSingleGitDiff(location.repoDir, baseArgs, entry, hideWhitespace).catch(() => undefined),
    })));
  }
}

export async function searchAiReview(input: SearchInput): Promise<RpcOutput<typeof aiReviewSearchRpc>> {
  const needle = new RegExp(input.query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "iu");
  const hits: ReviewSearchHit[] = [];
  const unavailableSections: string[] = [];
  let lineCount = 0;
  let fileCount = 0;
  let skippedFiles = 0;

  for (const scope of input.sections) {
    const sectionId = scope.section.id;
    try {
      for await (const { path, diff } of diffsForSearch(input, scope)) {
        if (diff === undefined || !textDiffKinds.has(diff.kind)) {
          skippedFiles += 1;
          continue;
        }
        const previousCount = lineCount;
        for (const [hunkIndex, hunk] of diff.hunks.entries()) {
          let oldLine = hunk.oldStart;
          let newLine = hunk.newStart;
          for (const { kind, text } of hunk.lines) {
            const side = kind === "removed" ? "old" : "new";
            const line = side === "old" ? oldLine : newLine;
            if (kind !== "added") oldLine += 1;
            if (kind !== "removed") newLine += 1;
            if (kind === "context" || line < 1) continue;

            const match = needle.exec(text);
            if (match === null) continue;
            lineCount += 1;
            if (lineCount <= input.offset || hits.length >= reviewSearchPageSize) continue;

            const column = match.index;
            const end = column + match[0].length;
            const from = Math.max(0, column - 64);
            const to = Math.min(text.length, end + 96);
            hits.push({
              sectionId, path, side, line, hunkIndex, column, version: diff.version,
              before: (from === 0 ? "" : "…") + text.slice(from, column),
              match: match[0],
              after: text.slice(end, to) + (to === text.length ? "" : "…"),
            });
          }
        }
        if (lineCount > previousCount) fileCount += 1;
      }
    } catch {
      unavailableSections.push(sectionId);
    }
  }

  return { hits, lineCount, fileCount, skippedFiles, unavailableSections };
}

export async function listAiReviewSectionFiles({
  workspaceDirectory,
  section,
  gitOverride,
  commitHash,
}: RpcInput<typeof aiReviewSectionFilesRpc>): Promise<RpcOutput<typeof aiReviewSectionFilesRpc>> {
  const directory = resolveSectionDirectory(workspaceDirectory, section.directory);
  try {
    const filter =
      section.files === undefined || section.files.length === 0
        ? undefined
        : new Set(section.files.map(normalizeRelPath));
    if (section.source.kind === "pull-request") {
      const files = await pullReviewFiles(section.source, commitHash);
      return {
        directory,
        files: files
          .filter((file) => filter === undefined || filter.has(file.path))
          .map(({ path, fileStatus }) => ({ path, fileStatus })),
      };
    }
    if (section.source.kind === "patch" && commitHash === undefined) {
      const files = parseRawUnifiedPatch(section.source.patch);
      return {
        directory,
        files: files
          .filter((file) => filter === undefined || filter.has(file.path))
          .map(({ path, fileStatus }) => ({ path, fileStatus })),
      };
    }
    const { location, entries } = await sectionGitChanges(
      workspaceDirectory,
      section,
      gitOverride,
      commitHash,
    );
    return {
      directory: location.directory,
      watchDirectory: location.repoDir,
      files: entries.map((entry) => ({
        path: entry.displayPath,
        fileStatus: entry.fileStatus ?? "modified",
        treePath: sectionPath(location.prefix, entry.path),
      })),
    };
  } catch (error) {
    return { directory, files: [], error: error instanceof Error ? error.message : String(error) };
  }
}

const skippedRepoScanDirs = new Set([
  "node_modules",
  "build",
  "out",
  "dist",
  "target",
  "workloads",
  "__pycache__",
  "worktrees",
  "jobs",
  "artifacts",
  "bitstream",
  "ready-to-run",
  "reference",
  "tmp",
  "runtime",
]);

const commitHashPattern = /^[0-9a-f]{7,64}$/u;

async function gitMarkerKind(dir: string): Promise<"dir" | "file" | null> {
  try {
    const info = await lstat(join(dir, ".git"));

    return info.isDirectory() ? "dir" : "file";
  } catch {
    return null;
  }
}

async function resolveGitRefToPickable(
  repoDir: string,
  refName: string | undefined,
): Promise<string | undefined> {
  const trimmed = refName?.trim();

  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }

  if (trimmed === "worktree" || trimmed === "WORKTREE") {
    return "worktree";
  }

  if (trimmed === "default") {
    return "default";
  }

  const symbolic = (
    await git(repoDir, "rev-parse", ["--verify", "--symbolic-full-name", trimmed]).catch(() =>
      Buffer.alloc(0),
    )
  )
    .toString("utf8")
    .split("\n")[0]
    ?.trim();

  if (symbolic !== undefined && symbolic.startsWith("refs/")) {
    return symbolic;
  }

  const verifiedHash = (
    await git(repoDir, "rev-parse", ["--verify", `${trimmed}^{commit}`]).catch(() => Buffer.alloc(0))
  )
    .toString("utf8")
    .split("\n")[0]
    ?.trim();

  if (verifiedHash !== undefined && commitHashPattern.test(verifiedHash)) {
    return verifiedHash;
  }

  return undefined;
}

function displayPathFromWorkspace(workspaceDirectory: string, repoDir: string): string {
  const rel = relative(resolve(workspaceDirectory), resolve(repoDir)).replace(/\\/gu, "/");

  if (rel === "") {
    return ".";
  }

  if (!rel.startsWith("..") && !isAbsolute(rel)) {
    return rel;
  }

  return resolve(repoDir);
}

async function inspectGitTarget(
  workspaceDirectory: string,
  target: GitRepoTargetInput,
): Promise<WorkspaceGitRepo | null> {
  try {
    const rawPath = target.worktree ?? target.directory;
    const candidateDir = resolveSectionDirectory(workspaceDirectory, rawPath);
    const info = await stat(candidateDir);

    if (!info.isDirectory()) {
      return null;
    }

    const topOut = (await git(candidateDir, "rev-parse", ["--show-toplevel"]))
      .toString("utf8")
      .split("\n")[0]
      ?.trim();

    if (topOut === undefined || topOut.length === 0) {
      return null;
    }

    const repoDir = resolve(topOut);
    const [marker, branchBuf, pickedHead, pickedBase] = await Promise.all([
      gitMarkerKind(repoDir),
      git(repoDir, "rev-parse", ["--abbrev-ref", "HEAD"]).catch(() =>
        git(repoDir, "rev-parse", ["--short", "HEAD"]).catch(() => Buffer.from("HEAD")),
      ),
      resolveGitRefToPickable(repoDir, target.branch),
      resolveGitRefToPickable(repoDir, target.baseBranch),
    ]);

    const branchTrimmed = branchBuf.toString("utf8").split("\n")[0]?.trim() ?? "";
    const branch =
      branchTrimmed === "HEAD"
        ? (
            (
              await git(repoDir, "rev-parse", ["--short", "HEAD"]).catch(() => Buffer.from("HEAD"))
            )
              .toString("utf8")
              .split("\n")[0]
              ?.trim() ?? "HEAD"
          )
        : branchTrimmed || "HEAD";

    const relativePath = displayPathFromWorkspace(workspaceDirectory, repoDir);
    const label =
      target.label !== undefined && target.label.trim().length > 0
        ? target.label.trim()
        : relativePath;

    const reqParts: string[] = [];

    if (target.baseBranch !== undefined && target.baseBranch.trim().length > 0) {
      reqParts.push(target.baseBranch.trim());
    }

    if (target.branch !== undefined && target.branch.trim().length > 0) {
      reqParts.push(target.branch.trim());
    }

    const requestedRefLabel =
      reqParts.length === 2
        ? `${reqParts[0]}..${reqParts[1]}`
        : reqParts.length === 1
          ? target.baseBranch !== undefined
            ? `vs ${reqParts[0]}`
            : reqParts[0]
          : undefined;

    // When the requested branch is the exact branch currently checked out in this worktree, keep
    // `pickedHead: "worktree"` so Better Diff shows both uncommitted changes and every commit on
    // the branch (identical to the live worktree state used by AI Review).
    const effectivePickedHead =
      pickedHead === `refs/heads/${branch}` ? "worktree" : pickedHead;

    const realDir = await realpath(repoDir).catch(() => repoDir);
    const id = `${realDir}|${pickedBase ?? ""}|${effectivePickedHead ?? ""}`;

    return {
      id,
      label,
      relativePath,
      directory: repoDir,
      branch,
      ...(effectivePickedHead !== undefined ? { pickedHead: effectivePickedHead } : {}),
      ...(pickedBase !== undefined ? { pickedBase } : {}),
      ...(requestedRefLabel !== undefined ? { requestedRefLabel } : {}),
      ...(target.fromAi === true ? { fromAi: true } : {}),
      ...(marker === "file" ? { isWorktree: true } : {}),
    };
  } catch {
    return null;
  }
}

async function verifyCommitRef(repoDir: string, ref: string): Promise<boolean> {
  const out = (
    await git(repoDir, "rev-parse", ["--verify", "--quiet", `${ref}^{commit}`]).catch(() =>
      Buffer.alloc(0),
    )
  )
    .toString("utf8")
    .split("\n")[0]
    ?.trim();

  return out !== undefined && commitHashPattern.test(out);
}

function parseLogCommitsZ(buf: Buffer): SectionCommit[] {
  const records = buf.toString("utf8").split("\0");
  const commits: SectionCommit[] = [];

  for (const raw of records) {
    const record = raw.trim();

    if (record.length === 0) {
      continue;
    }

    const parts = record.split("\x1f");
    const hash = parts[0]?.trim() ?? "";
    const short = parts[1]?.trim() ?? "";
    const subject = parts[2]?.trim() ?? "";
    const author = parts[3]?.trim() ?? "";
    const authoredAt = Number.parseInt(parts[4]?.trim() ?? "0", 10);
    const parents = (parts[5]?.trim() ?? "").split(" ").filter(Boolean);

    if (hash.length === 0) {
      continue;
    }

    commits.push({
      hash,
      short: short || hash.slice(0, 8),
      subject: subject || "(no subject)",
      author,
      authoredAt: Number.isFinite(authoredAt) ? authoredAt : 0,
      parents,
    });
  }

  return commits;
}

async function resolveSymbolicName(repoDir: string, ref: string): Promise<string | undefined> {
  const out = (
    await git(repoDir, "rev-parse", ["--abbrev-ref", ref]).catch(() => Buffer.alloc(0))
  )
    .toString("utf8")
    .split("\n")[0]
    ?.trim();

  return out !== undefined && out.length > 0 ? out : undefined;
}

function remoteBranchShortName(remoteRef: string): string {
  const slash = remoteRef.indexOf("/");

  return slash === -1 ? remoteRef : remoteRef.slice(slash + 1);
}

interface ReviewRefs {
  branch: string;
  headRef: string;
  baseRef?: string | undefined;
  live: boolean;
}

async function reviewRefs(
  repoDir: string,
  section: ReviewSection,
  override?: SectionGitTarget,
  ignoreBase = false,
): Promise<ReviewRefs> {
  const target = effectiveGitTarget(section, override);
  const branch = (await resolveSymbolicName(repoDir, "HEAD")) ?? "HEAD";
  const source = section.source;
  const rangeHead = source.kind === "range" && source.to !== "WORKTREE" ? source.to : undefined;
  const headRef =
    override?.branch ??
    rangeHead ??
    target.branch ??
    (source.kind === "commit" ? source.commit : "HEAD");
  const resolvedHead = headRef === "WORKTREE" ? "HEAD" : headRef;
  if (!(await verifyCommitRef(repoDir, resolvedHead))) {
    throw new Error(`Unknown target branch or commit: ${resolvedHead}`);
  }
  const symbol = await resolveSymbolicName(repoDir, resolvedHead);
  const live = resolvedHead === "HEAD" || (branch !== "HEAD" && symbol === branch);
  if (ignoreBase) return { branch, headRef: resolvedHead, live };
  const requestedBase =
    override?.baseBranch ??
    (source.kind === "range" ? source.from : target.baseBranch) ??
    (source.kind === "working" ? source.baseCommit : undefined);

  if (requestedBase !== undefined) {
    if (!(await verifyCommitRef(repoDir, requestedBase))) {
      throw new Error(`Unknown comparison base: ${requestedBase}`);
    }
    const baseRef =
      requestedBase === "@{u}" || requestedBase.endsWith("/HEAD")
        ? ((await resolveSymbolicName(repoDir, requestedBase)) ?? requestedBase)
        : requestedBase;
    return { branch, headRef: resolvedHead, baseRef, live };
  }

  const upstreamQuery = resolvedHead === "HEAD" ? "@{u}" : `${resolvedHead}@{u}`;
  const upstreamName = await resolveSymbolicName(repoDir, upstreamQuery);
  const localDevName = symbol ?? resolvedHead;
  if (
    upstreamName !== undefined &&
    upstreamName !== upstreamQuery &&
    remoteBranchShortName(upstreamName) !== localDevName &&
    (await verifyCommitRef(repoDir, upstreamName))
  ) {
    return { branch, headRef: resolvedHead, baseRef: upstreamName, live };
  }

  for (const candidate of [
    "upstream/HEAD",
    "origin/HEAD",
    "upstream/master",
    "origin/master",
    "upstream/main",
    "origin/main",
    "master",
    "main",
  ]) {
    const baseRef = candidate.endsWith("/HEAD")
      ? await resolveSymbolicName(repoDir, candidate)
      : candidate;
    if (
      baseRef !== undefined &&
      !baseRef.endsWith("/HEAD") &&
      baseRef !== branch &&
      baseRef !== localDevName &&
      baseRef !== resolvedHead &&
      remoteBranchShortName(baseRef) !== localDevName &&
      (await verifyCommitRef(repoDir, baseRef))
    ) {
      return { branch, headRef: resolvedHead, baseRef, live };
    }
  }
  return { branch, headRef: resolvedHead, live };
}

// A working review follows the selected development branch after a commit. Range reviews with
// WORKTREE include both committed and dirty changes, but never dirty changes from another branch.
async function effectiveDiffSource(
  repoDir: string,
  section: ReviewSection,
  override?: SectionGitTarget,
): Promise<GitDiffSource> {
  const source = section.source;
  if (source.kind === "patch" || source.kind === "pull-request") {
    throw new Error("This section contains a stored diff.");
  }
  if (source.kind !== "working" && source.kind !== "range") return source;
  if (source.kind === "working" && !(await hasHeadCommit(repoDir))) return source;
  const refs = await reviewRefs(repoDir, section, override);
  if (refs.baseRef === undefined) {
    if (!refs.live) throw new Error("A base reference is required to compare another branch.");
    return source;
  }
  const wantsWorktree = source.kind === "working" || source.to === "WORKTREE";
  return {
    kind: "range",
    from: refs.baseRef,
    to: wantsWorktree && refs.live ? "WORKTREE" : refs.headRef,
  };
}

// Preserve the starting point of a working review even in a repository with no distinct base
// branch. Explicit branch comparison ranges remain live and use their supplied base reference.
export async function captureWorkingBase(
  workspaceDirectory: string,
  section: ReviewSection,
): Promise<ReviewSection> {
  if (
    section.source.kind !== "working" ||
    section.source.baseCommit !== undefined ||
    section.git?.baseBranch !== undefined
  )
    return section;
  try {
    const { repoDir } = await gitSectionLocation(
      workspaceDirectory,
      section,
      effectiveGitTarget(section),
    );
    const refs = await reviewRefs(repoDir, section);
    const commit =
      (await git(repoDir, "rev-parse", [refs.baseRef ?? refs.headRef]))
        .toString("utf8")
        .split("\n")[0]
        ?.trim() ?? "";
    if (commitHashPattern.test(commit)) {
      return { ...section, source: { kind: "working", baseCommit: commit } };
    }
  } catch {
    // Missing repositories or unborn branches still support direct patch/working reviews.
  }
  return section;
}

function parseDiffNumstat(buf: Buffer): SectionDiffStats {
  let files = 0;
  let added = 0;
  let removed = 0;

  for (const raw of buf.toString("utf8").split("\n")) {
    const line = raw.trim();

    if (line.length === 0) {
      continue;
    }

    const parts = line.split("\t");

    if (parts.length < 3) {
      continue;
    }

    files += 1;
    const addNum = Number.parseInt(parts[0] ?? "", 10);
    const remNum = Number.parseInt(parts[1] ?? "", 10);

    if (Number.isFinite(addNum)) {
      added += addNum;
    }

    if (Number.isFinite(remNum)) {
      removed += remNum;
    }
  }

  return { files, added, removed };
}

export async function listAiReviewSectionCommits({
  workspaceDirectory,
  section,
  gitOverride,
  hideWhitespace,
  history,
  limit = 100,
}: RpcInput<typeof aiReviewSectionCommitsRpc>): Promise<
  RpcOutput<typeof aiReviewSectionCommitsRpc>
> {
  const target = effectiveGitTarget(section, gitOverride);
  const declaredDirectory = resolveSectionDirectory(workspaceDirectory, section.directory);
  if (section.source.kind === "pull-request") {
    return readPullRequestCommits(section.source, declaredDirectory);
  }
  if (
    section.source.kind === "patch" &&
    target.worktree === undefined &&
    target.branch === undefined &&
    target.baseBranch === undefined
  ) {
    return { resolvedDirectory: declaredDirectory, commits: [], totalCommits: 0 };
  }
  try {
    const { repoDir } = await gitSectionLocation(workspaceDirectory, section, target);
    const refs = await reviewRefs(repoDir, section, gitOverride, history === true);
    const range = refs.baseRef === undefined ? undefined : refs.baseRef + ".." + refs.headRef;
    const logFormat = "--format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1f%P";
    const headRef = refs.headRef === "HEAD" ? refs.branch : refs.headRef;
    const historyOnly =
      history === true || (range === undefined && section.source.kind !== "commit");
    const logTarget = historyOnly ? refs.headRef : range;
    const [out, numstatOut, countOut] = await Promise.all([
      git(
        repoDir,
        "log",
        logTarget === undefined
          ? ["-n", "1", logFormat, refs.headRef]
          : ["--reverse", "--topo-order", `--max-count=${limit}`, logFormat, logTarget],
      ),
      refs.baseRef === undefined || historyOnly
        ? Promise.resolve(undefined)
        : git(repoDir, "diff", [
            "--numstat",
            ...(hideWhitespace === true ? ignoringWhitespace : []),
            refs.baseRef + "..." + refs.headRef,
          ]),
      logTarget === undefined
        ? Promise.resolve(undefined)
        : git(repoDir, "rev-list", ["--count", logTarget]),
    ]);
    const commits = parseLogCommitsZ(out);
    const totalCommits =
      countOut === undefined ? commits.length : Number(countOut.toString("utf8").trim());
    if (!Number.isSafeInteger(totalCommits) || totalCommits < 0)
      throw new Error("Invalid Git commit count");
    return {
      resolvedDirectory: repoDir,
      branch: refs.branch,
      headRef,
      ...(refs.baseRef !== undefined ? { baseRef: refs.baseRef } : {}),
      ...(numstatOut !== undefined ? { baseStats: parseDiffNumstat(numstatOut) } : {}),
      ...(historyOnly ? { historyOnly: true } : {}),
      totalCommits,
      commits,
    };
  } catch (error) {
    return {
      resolvedDirectory: declaredDirectory,
      commits: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function discoverWorkspaceGitRepos({
  workspaceDirectory,
  targets = [],
  extraDirectories = [],
  scanWorkspace,
}: RpcInput<typeof aiReviewGitReposRpc>): Promise<RpcOutput<typeof aiReviewGitReposRpc>> {
  const root = resolve(workspaceDirectory);
  const explicitTargets: GitRepoTargetInput[] = [
    ...targets,
    ...extraDirectories.map((directory) => ({ directory })),
  ];

  // Inspect explicit targets (AI sections + user-pinned worktrees) first; each takes only a few
  // milliseconds because we avoid running `git status --porcelain` across NFS trees.
  const explicitInspected = await Promise.all(
    explicitTargets.map((target) => inspectGitTarget(root, target)),
  );

  const repos: WorkspaceGitRepo[] = [];
  const seenIds = new Set<string>();
  const seenDirs = new Set<string>();

  for (const repo of explicitInspected) {
    if (repo === null || seenIds.has(repo.id)) {
      continue;
    }

    seenIds.add(repo.id);
    seenDirs.add(await realpath(repo.directory).catch(() => repo.directory));
    repos.push(repo);
  }

  // Only scan shallow top-level subdirectories when explicitly requested or when no explicit target
  // resolved, and always skip worktree/job/artifact swamps.
  const shouldScan = scanWorkspace ?? repos.length === 0;

  if (shouldScan) {
    const scanDirs: string[] = [];

    if ((await gitMarkerKind(root)) !== null) {
      scanDirs.push(root);
    }

    try {
      const entries = await readdir(root, { withFileTypes: true });

      for (const entry of entries) {
        if (scanDirs.length >= 16) {
          break;
        }

        if (
          !entry.isDirectory() ||
          entry.name.startsWith(".") ||
          skippedRepoScanDirs.has(entry.name)
        ) {
          continue;
        }

        const child = join(root, entry.name);

        if ((await gitMarkerKind(child)) !== null) {
          scanDirs.push(child);
        }
      }
    } catch {
      // Ignore unreadable workspace directory.
    }

    const scanned = await Promise.all(
      scanDirs.map((directory) => inspectGitTarget(root, { directory })),
    );

    const extraScanned: WorkspaceGitRepo[] = [];

    for (const repo of scanned) {
      if (repo === null) {
        continue;
      }

      const realDir = await realpath(repo.directory).catch(() => repo.directory);

      if (seenDirs.has(realDir) || seenIds.has(repo.id)) {
        continue;
      }

      seenDirs.add(realDir);
      seenIds.add(repo.id);
      extraScanned.push(repo);
    }

    extraScanned.sort((a, b) => {
      if (a.relativePath === ".") {
        return -1;
      }

      if (b.relativePath === ".") {
        return 1;
      }

      return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
    });

    repos.push(...extraScanned);
  }

  return { repos };
}

const remoteUrlPattern =
  /^(?:[a-z+]+:\/\/(?<authority>[^/]+)\/|(?<login>[^/:]+):(?!\/\/))\/*(?<path>.*?)(?:\.git)?\/*$/iu;
const prUrlPattern = /https?:\/\/[^\s)>"'`]+\/(?:pull|merge_requests)\/(\d+)\b[^\s)>"'`]*/giu;

const repoPrPattern = /(?:[a-zA-Z0-9._-]+\/)?(?<repo>[a-zA-Z0-9._-]+)#(?<num>\d+)\b/u;
const urlRepoPrPattern = /\/(?<repo>[^/]+)\/(?:pull|merge_requests)\/(?<num>\d+)\b/iu;

function shortPrLabelOf(section: ReviewSection, prUrl?: string, prNumber?: string): string {
  const trimmed = section.label.trim();
  const labelPr = repoPrPattern.exec(trimmed)?.groups;

  if (labelPr?.["repo"] && labelPr["num"]) {
    return `${labelPr["repo"]}#${labelPr["num"]}`;
  }

  if (prUrl !== undefined) {
    const urlPr = urlRepoPrPattern.exec(prUrl)?.groups;

    if (urlPr?.["repo"] && urlPr["num"]) {
      return `${urlPr["repo"]}#${urlPr["num"]}`;
    }
  }

  const head = trimmed
    .split(/\s+[—–-]\s+|[:：]\s*/u)[0]
    ?.replace(/\s*\((?:OPEN|CLOSED|MERGED|DRAFT)\)\s*$/iu, "")
    .trim();

  if (head !== undefined && head.length > 0 && head.length <= 24) {
    return head;
  }

  if (prNumber !== undefined && prNumber.length > 0) {
    const repoName = section.directory.split("/").filter(Boolean).at(-1) ?? section.id;

    return `${repoName}#${prNumber}`;
  }

  return (head && head.length > 0 ? head : trimmed).slice(0, 24);
}

function prUrlFromRemoteUrl(remoteUrl: string, prNumber: string): string | null {
  const groups = remoteUrlPattern.exec(remoteUrl.trim())?.groups;
  const repoPath = groups?.["path"]?.replace(/^\/+|\/+$/gu, "");

  if (repoPath === undefined || repoPath.length === 0 || !repoPath.includes("/")) {
    return null;
  }

  const rawHost = [groups?.["authority"] ?? "", groups?.["login"] ?? ""]
    .join("")
    .replaceAll(/.*@|:\d*$/gu, "")
    .toLowerCase();

  if (rawHost.length === 0) {
    return null;
  }

  const host = rawHost === "ssh.github.com" ? "github.com" : rawHost;
  const segment = host.includes("gitlab") ? "-/merge_requests" : "pull";

  return `https://${host}/${repoPath}/${segment}/${prNumber}`;
}

function extractPrUrls(text: string): { url: string; number: string }[] {
  const found: { url: string; number: string }[] = [];

  for (const match of text.matchAll(prUrlPattern)) {
    const url = match[0];
    const number = match[1];

    if (url !== undefined && number !== undefined) {
      found.push({ url, number });
    }
  }

  return found;
}

export async function resolveAiReviewSectionLinks({
  workspaceDirectory,
  sections,
  summary,
}: RpcInput<typeof aiReviewSectionLinksRpc>): Promise<RpcOutput<typeof aiReviewSectionLinksRpc>> {
  const summaryUrls = summary !== undefined ? extractPrUrls(summary) : [];
  const links: SectionPrLink[] = [];
  const seenUrls = new Set<string>();

  for (const section of sections) {
    const explicit = (section.prUrl ?? (section.source.kind === "pull-request" ? section.source.url : undefined))?.trim();

    if (explicit !== undefined && /^https?:\/\//iu.test(explicit)) {
      if (!seenUrls.has(explicit)) {
        seenUrls.add(explicit);
        const numMatch = /\/(?:pull|merge_requests)\/(\d+)/iu.exec(explicit);

        links.push({
          sectionId: section.id,
          label: shortPrLabelOf(section, explicit, numMatch?.[1]),
          url: explicit,
        });
      }

      continue;
    }

    const sectionUrls = extractPrUrls(`${section.label}\n${section.summary ?? ""}`);
    const firstInSection = sectionUrls[0];

    if (firstInSection !== undefined) {
      if (!seenUrls.has(firstInSection.url)) {
        seenUrls.add(firstInSection.url);
        links.push({
          sectionId: section.id,
          label: shortPrLabelOf(section, firstInSection.url, firstInSection.number),
          url: firstInSection.url,
        });
      }

      continue;
    }

    const prNumMatch = /#(\d+)\b/u.exec(section.label);
    const prNumber = prNumMatch?.[1];

    if (prNumber === undefined) {
      continue;
    }

    const summaryMatch = summaryUrls.find((item) => item.number === prNumber);

    if (summaryMatch !== undefined) {
      if (!seenUrls.has(summaryMatch.url)) {
        seenUrls.add(summaryMatch.url);
        links.push({
          sectionId: section.id,
          label: shortPrLabelOf(section, summaryMatch.url, prNumber),
          url: summaryMatch.url,
        });
      }

      continue;
    }

    // Use the configured Git remotes to turn a pull request reference into a GitHub URL.
    const candidateDir = resolveSectionDirectory(
      workspaceDirectory,
      section.git?.worktree ?? section.directory,
    );
    const remotes = (await remotesConfigured(candidateDir).catch(() => [])).filter(
      (item) => item.remote.length > 0 && item.url.length > 0,
    );
    const orderedRemotes = [
      ...remotes.filter((r) => r.remote === "upstream"),
      ...remotes.filter((r) => r.remote === "origin"),
      ...remotes.filter((r) => r.remote !== "upstream" && r.remote !== "origin"),
    ];

    for (const remote of orderedRemotes) {
      const built = prUrlFromRemoteUrl(remote.url, prNumber);

      if (built !== null) {
        if (!seenUrls.has(built)) {
          seenUrls.add(built);
          links.push({
            sectionId: section.id,
            label: shortPrLabelOf(section, built, prNumber),
            url: built,
          });
        }

        break;
      }
    }
  }

  return { links };
}
