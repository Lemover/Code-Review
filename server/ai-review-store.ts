import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  RpcInput,
  RpcOutput,
  SubscriptionEvent,
  SubscriptionInput,
} from "@getpaseo/plugin";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import { z } from "zod";

import { captureWorkingBase, liveReviewWorktree, readReviewSourceFiles, reviewPathOf, reviewRebaseInProgress } from "./ai-review-diff";
import { loadPullReview, refreshPullReview } from "./github-review";
import { git } from "./git";
import {
  activeRebaseSchema,
  finalRebaseConflicts,
  rebaseIdentity,
  recordConflictStop,
  resolvedConflicts,
  resolveRebaseCommit,
  unchangedLineMapper,
  unmergedPaths,
  type ActiveRebase,
} from "./review-rebase";
import {
  annotationAnchorSchema,
  archiveAnnotation,
  changedFiles,
  changedHunks,
  hasHunkRevisions,
  hunksForRanges,
  moveReviewThreads,
  pendingFileBaselineSchema,
  rangesOverlap,
  rebaseConflictRanges,
  sameRebasedChanges,
  sameReplacement,
  sectionRevision,
  sectionRevisionSchema,
  type PendingFileBaseline,
  type ReviewLineMapper,
  type ReviewLineMappers,
  type SectionRevision,
} from "./review-revisions";
import { versionOf } from "./version";

import {
  aiReviewDocumentSchema,
  type AiReviewDocument,
  type AiReviewReplyAction,
  type AnnotationCategory,
  type LineComment,
  type PrCommentTranslations,
  type PrMessageTranslations,
  type ReviewAnnotation,
  type ReviewFileChange,
  type ReviewRebaseConflict,
  type ReviewSection,
  type ThreadReply,
  type aiReviewDeleteRpc,
  type aiReviewListRpc,
  type aiReviewMarkSentRpc,
  type aiReviewReplyRpc,
  type aiReviewRefreshRpc,
  type aiReviewWatchRpc,
} from "../shared/ai-review";

const maxReviewsPerWorkspace = 20;

const storedReviewSchema = aiReviewDocumentSchema.extend({
  generalReplies: aiReviewDocumentSchema.shape.generalReplies.default([]),
  sourceRevisions: z.array(sectionRevisionSchema).optional(),
  pendingFileBaselines: z.array(pendingFileBaselineSchema).optional(),
  activeRebase: activeRebaseSchema.optional(),
});
type StoredReview = z.infer<typeof storedReviewSchema>;

const workspaceFileSchema = z.object({
  reviews: z.array(storedReviewSchema),
});

export interface AnnotationInput {
  id?: string | undefined;
  sectionId: string;
  path: string;
  side?: "new" | "old" | undefined;
  startLine?: number | undefined;
  endLine?: number | undefined;
  title?: string | undefined;
  body: string;
  category?: AnnotationCategory | undefined;
  order?: number | undefined;
  resolved?: boolean | undefined;
  mergeAnnotationIds?: string[] | undefined;
}

export interface PublishReviewInput {
  workspaceId: string;
  workspaceDirectory?: string | undefined;
  sourceAgentId: string | null;
  sourceAgentTitle: string | null;
  reviewId?: string | undefined;
  title: string;
  summary: string;
  prMessageTranslations?: PrMessageTranslations | undefined;
  prCommentTranslations?: PrCommentTranslations | undefined;
  sections: ReviewSection[];
  annotations: AnnotationInput[];
  replace?: boolean | undefined;
}

export interface UpdateReviewInput {
  workspaceId: string;
  workspaceDirectory?: string | undefined;
  sourceAgentId: string | null;
  sourceAgentTitle: string | null;
  reviewId?: string | undefined;
  title?: string | undefined;
  summary?: string | undefined;
  prMessageTranslations?: PrMessageTranslations | undefined;
  prCommentTranslations?: PrCommentTranslations | undefined;
  reviewedRevision?: string | undefined;
  upsertSections?: ReviewSection[] | undefined;
  upsertAnnotations?: AnnotationInput[] | undefined;
  removeAnnotationIds?: string[] | undefined;
  aiReplies?:
    | {
        annotationId: string;
        body: string;
        resolve?: boolean | undefined;
      }[]
    | undefined;
  commentReplies?:
    | {
        commentId: string;
        body: string;
        resolve?: boolean | undefined;
      }[]
    | undefined;
  globalReply?: string | undefined;
}

type WatchEvent = { version: number; reviews: AiReviewDocument[] };
type WatchListener = (event: WatchEvent) => void;

const storeDir = join(homedir(), ".paseo", "ai-code-review");
const workspaceLocks = new Map<string, Promise<unknown>>();
const listenersByWorkspace = new Map<string, Set<WatchListener>>();
let eventVersion = 0;

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function normalizeGitTarget(git: NonNullable<ReviewSection["git"]>): ReviewSection["git"] {
  const worktree = git.worktree?.trim();
  const branch = git.branch?.trim();
  const baseBranch = git.baseBranch?.trim();
  const normalized = {
    ...(worktree !== undefined && worktree.length > 0 ? { worktree } : {}),
    ...(branch !== undefined && branch.length > 0 ? { branch } : {}),
    ...(baseBranch !== undefined && baseBranch.length > 0 ? { baseBranch } : {}),
  };

  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeSection(section: ReviewSection): ReviewSection {
  const normalizedGit = section.git !== undefined ? normalizeGitTarget(section.git) : undefined;
  const prUrl = section.prUrl?.trim();

  return {
    id: section.id.trim(),
    label: section.label.trim(),
    directory: section.directory.trim() || ".",
    source: section.source,
    ...(normalizedGit !== undefined ? { git: normalizedGit } : {}),
    ...(prUrl !== undefined && prUrl.length > 0 ? { prUrl } : {}),
    ...(section.files !== undefined
      ? { files: section.files.map((item) => normalizePath(item.trim())).filter(Boolean) }
      : {}),
    ...(section.summary !== undefined ? { summary: section.summary } : {}),
  };
}

async function prepareSection(
  input: ReviewSection,
  previous: ReviewSection | undefined,
  workspaceDirectory: string | undefined,
): Promise<ReviewSection> {
  const section = normalizeSection(input);
  if (
    section.source.kind !== "working" ||
    section.source.baseCommit !== undefined ||
    section.git?.baseBranch !== undefined
  )
    return section;
  if (
    previous?.source.kind === "working" &&
    previous.source.baseCommit !== undefined &&
    previous.directory === section.directory &&
    previous.git?.worktree === section.git?.worktree &&
    previous.git?.branch === section.git?.branch
  ) {
    return { ...section, source: previous.source };
  }
  return workspaceDirectory === undefined
    ? section
    : captureWorkingBase(workspaceDirectory, section);
}

function safeWorkspaceFilename(workspaceId: string): string {
  const cleaned = workspaceId.replaceAll(/[^a-zA-Z0-9._-]/gu, "_");

  return `${cleaned.length > 0 ? cleaned : "workspace"}.json`;
}

function filePathFor(workspaceId: string): string {
  return join(storeDir, safeWorkspaceFilename(workspaceId));
}

async function withWorkspaceLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const previous = workspaceLocks.get(workspaceId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);

  workspaceLocks.set(workspaceId, next);

  try {
    return await next;
  } finally {
    if (workspaceLocks.get(workspaceId) === next) {
      workspaceLocks.delete(workspaceId);
    }
  }
}

async function readWorkspaceReviews(workspaceId: string): Promise<StoredReview[]> {
  try {
    const raw = await readFile(filePathFor(workspaceId), "utf8");
    const parsed = workspaceFileSchema.safeParse(JSON.parse(raw));

    return parsed.success ? parsed.data.reviews : [];
  } catch {
    return [];
  }
}

function publicReview({
  sourceRevisions: _revisions, pendingFileBaselines: _baselines, activeRebase, ...review
}: StoredReview): AiReviewDocument {
  if (activeRebase === undefined) return review;
  const rebaseSections = new Map(activeRebase.sections.map((scope) => [scope.id, scope]));
  const displayedConflicts = review.rebaseConflicts?.filter(({ sectionId }) => !rebaseSections.has(sectionId)) ?? [];
  const paths = new Set([...activeRebase.resolutions.map(({ path }) => path), ...(activeRebase.stopped?.paths ?? [])]);
  const sections = review.sections.map((section): ReviewSection => {
    const scope = rebaseSections.get(section.id);
    if (scope === undefined) return section;
    for (const path of paths) {
      const displayPath = reviewPathOf(section, scope.prefix, path);
      if (displayPath !== undefined) displayedConflicts.push({ sectionId: section.id, path: displayPath, ranges: [] });
    }
    return { ...section, source: { kind: "range", from: scope.base, to: activeRebase.originalHead } };
  });
  return { ...review, sections, rebaseInProgress: true, rebaseConflicts: displayedConflicts };
}

async function writeWorkspaceReviews(
  workspaceId: string,
  reviews: StoredReview[],
): Promise<void> {
  await mkdir(storeDir, { recursive: true });
  const target = filePathFor(workspaceId);
  const temp = `${target}.${randomUUID()}.tmp`;
  const trimmed = reviews.slice(0, maxReviewsPerWorkspace);

  await writeFile(temp, `${JSON.stringify({ reviews: trimmed }, null, 2)}\n`, "utf8");
  await rename(temp, target);

  eventVersion += 1;
  const payload: WatchEvent = { version: eventVersion, reviews: trimmed.map(publicReview) };
  const listeners = listenersByWorkspace.get(workspaceId);

  if (listeners !== undefined) {
    for (const listener of listeners) {
      listener(payload);
    }
  }
}

function buildAnnotation(
  input: AnnotationInput,
  now: number,
  existing?: ReviewAnnotation,
): ReviewAnnotation {
  const startLine = input.startLine;
  const endLine =
    startLine === undefined
      ? undefined
      : Math.max(startLine, input.endLine ?? startLine);

  return {
    id: input.id?.trim() || existing?.id || `ann_${randomUUID().slice(0, 8)}`,
    sectionId: input.sectionId.trim(),
    path: normalizePath(input.path.trim()),
    side: input.side ?? existing?.side ?? "new",
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(input.title !== undefined && input.title.trim().length > 0
      ? { title: input.title.trim() }
      : {}),
    body: input.body,
    category: input.category ?? existing?.category ?? "explanation",
    ...(input.order !== undefined
      ? { order: input.order }
      : existing?.order !== undefined
        ? { order: existing.order }
        : {}),
    resolved: input.resolved ?? existing?.resolved ?? false,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    replies: existing?.replies ?? [],
  };
}

function findTargetReviewIndex(
  reviews: readonly AiReviewDocument[],
  reviewId: string | undefined,
  sourceAgentId: string | null,
): number {
  if (reviewId !== undefined) {
    return reviews.findIndex((item) => item.id === reviewId);
  }

  if (sourceAgentId !== null) {
    const byAgent = reviews.findIndex((item) => item.sourceAgentId === sourceAgentId);

    if (byAgent !== -1) {
      return byAgent;
    }
  }

  return -1;
}

async function translationsForSections(
  sections: readonly ReviewSection[],
  previous: AiReviewDocument | undefined,
  incoming: PrMessageTranslations | undefined,
  incomingComments: PrCommentTranslations | undefined,
): Promise<Pick<AiReviewDocument, "prMessageTranslations" | "prCommentTranslations">> {
  const translations: PrMessageTranslations = {};
  const commentTranslations: PrCommentTranslations = {};
  const messages = { ...previous?.prMessageTranslations, ...incoming };
  const comments = { ...previous?.prCommentTranslations, ...incomingComments };
  const pullSources = sections.flatMap(({ source }) => source.kind === "pull-request" ? [source] : []);
  const ids = new Set(pullSources.map((source) => source.snapshotId));
  for (const snapshotId of ids) {
    const translation = messages[snapshotId];
    if (translation !== undefined) translations[snapshotId] = translation;
    const snapshot = await loadPullReview(snapshotId).catch(() => undefined);
    if (snapshot === undefined) continue;
    for (const comment of snapshot.comments ?? []) {
      const translated = comments[comment.translationKey];
      if (translated !== undefined) commentTranslations[comment.translationKey] = translated;
    }
    if (translation !== undefined) continue;
    // A translation request can finish after the PR is refreshed.
    for (const [earlierId, earlierTranslation] of Object.entries(messages)) {
      if (earlierId === snapshotId) continue;
      const earlier = await loadPullReview(earlierId).catch(() => undefined);
      if (earlier?.url === snapshot.url && earlier.title === snapshot.title && earlier.description === snapshot.description) {
        translations[snapshotId] = earlierTranslation;
        break;
      }
    }
  }
  return {
    prMessageTranslations: Object.keys(translations).length > 0 ? translations : undefined,
    prCommentTranslations: Object.keys(commentTranslations).length > 0 ? commentTranslations : undefined,
  };
}

function revisionFor(review: StoredReview, sectionId: string): SectionRevision | undefined {
  return review.sourceRevisions?.find((entry) => entry.sectionId === sectionId);
}

async function captureSource(
  directory: string | undefined,
  section: ReviewSection,
  previous?: SectionRevision,
): Promise<SectionRevision | undefined> {
  if (directory === undefined && section.source.kind !== "pull-request" && section.source.kind !== "patch") return;
  return sectionRevision(section.id, await readReviewSourceFiles(directory ?? ".", section), previous);
}

type SectionUpdate = {
  section: ReviewSection;
  before: SectionRevision | undefined;
  after: SectionRevision | undefined;
  rebase?: { conflicts: readonly ReviewRebaseConflict[]; mappers: ReviewLineMappers };
};

function reviewFileKey({ sectionId, path }: Pick<ReviewFileChange, "sectionId" | "path">): string {
  return JSON.stringify([sectionId, path]);
}

type AnnotationCheckpoint = {
  file: NonNullable<PendingFileBaseline["file"]>;
  anchor: z.infer<typeof annotationAnchorSchema>;
};

function savedAnnotationAnchors(baselines: Iterable<PendingFileBaseline>, sectionId: string) {
  const checkpoints = new Map<string, AnnotationCheckpoint>();
  for (const { sectionId: id, file, annotationAnchors } of baselines) {
    if (id !== sectionId || file === undefined) continue;
    for (const anchor of annotationAnchors ?? []) checkpoints.set(anchor.id, { anchor, file });
  }
  return checkpoints;
}

function discardEditedAnchors(
  baselines: readonly PendingFileBaseline[] | undefined,
  annotationIds: ReadonlySet<string>,
): PendingFileBaseline[] | undefined {
  if (annotationIds.size === 0) return baselines?.slice();
  return baselines?.map((baseline) => {
    if (baseline.annotationAnchors === undefined) return baseline;
    const remaining = baseline.annotationAnchors.filter(({ id }) => !annotationIds.has(id));
    return remaining.length === 0
      ? { ...baseline, file: undefined, annotationAnchors: undefined }
      : { ...baseline, annotationAnchors: remaining };
  });
}

function applySourceUpdates(review: StoredReview, updates: readonly SectionUpdate[]): StoredReview {
  const sections = new Map(review.sections.map((section) => [section.id, section]));
  const revisions = new Map(review.sourceRevisions?.map((entry) => [entry.sectionId, entry]));
  const pending = new Map(review.pendingChanges?.map((file) => [reviewFileKey(file), file]));
  const baselines = new Map(review.pendingFileBaselines?.map((baseline) => [reviewFileKey(baseline), baseline]));
  const notices = new Map(review.fileUpdates?.map((file) => [reviewFileKey(file), file]));
  const conflictHistory = new Map(review.rebaseConflicts?.map((file) => [reviewFileKey(file), file]));
  let { annotations, lineComments } = review;
  for (const { section, before, after, rebase } of updates) {
    sections.set(section.id, after === undefined ? section : { ...section, revision: after.version });
    if (after === undefined) continue;
    revisions.set(section.id, after);
    if (before === undefined || (before.version === after.version && !rebase?.conflicts.length)) continue;
    const move = moveReviewThreads(before, after, rebase?.mappers);
    const checkpoints = savedAnnotationAnchors(baselines.values(), section.id);
    const annotationsByPath = new Map<string, ReviewAnnotation[]>();
    for (const annotation of annotations) {
      if (annotation.sectionId !== section.id || annotation.archived || checkpoints.has(annotation.id)) continue;
      const items = annotationsByPath.get(annotation.path) ?? [];
      items.push(annotation);
      annotationsByPath.set(annotation.path, items);
    }
    const previousFiles = new Map(before.files.map((file) => [file.path, file]));
    const currentFiles = new Map(after.files.map((file) => [file.path, file]));
    const changes = new Map(changedFiles(before, after).map((change) => [change.path, change]));
    const conflicts = new Map(rebase?.conflicts.map((conflict) => [conflict.path, conflict.ranges]));
    for (const path of conflicts.keys()) {
      changes.set(path, { sectionId: section.id, path, removed: !currentFiles.has(path) });
    }
    const affected = new Set<string>();
    for (const change of changes.values()) {
      const key = reviewFileKey(change);
      const previous = previousFiles.get(change.path);
      const current = currentFiles.get(change.path);
      const conflict = conflicts.get(change.path);
      const onlyMoved = rebase !== undefined && conflict === undefined && sameRebasedChanges(previous, current);
      const historicalConflict = conflictHistory.get(key);
      if (historicalConflict !== undefined && previous?.version !== current?.version) {
        conflictHistory.set(key, { ...historicalConflict, ranges: [] });
      }
      if (!onlyMoved) affected.add(change.path);
      if (onlyMoved && !pending.has(key)) continue;
      const anchors = annotationsByPath.get(change.path)?.map((annotation) => annotationAnchorSchema.parse(annotation));
      const baseline: PendingFileBaseline = baselines.get(key) ?? {
        sectionId: change.sectionId,
        path: change.path,
        // Reviews saved before hunk tracking may already have an unknown pending baseline.
        version: pending.has(key) ? undefined : previous?.version ?? null,
        hunks: pending.has(key) ? undefined : previous?.hunks,
        ...(previous !== undefined && anchors?.length ? { file: previous, annotationAnchors: anchors } : {}),
      };
      const hunks = changedHunks(baseline.hunks, current?.hunks);
      for (const hunk of hunksForRanges(current, conflict ?? [])) {
        if (!hunks.some(({ side, line }) => side === hunk.side && line === hunk.line)) hunks.push(hunk);
      }
      if (conflict === undefined && baseline.version === (current?.version ?? null)) {
        pending.delete(key);
        baselines.delete(key);
      } else {
        pending.set(key, { ...change, hunks });
        baselines.set(key, baseline);
      }
      const existingNotice = notices.get(key);
      if (onlyMoved && existingNotice === undefined) continue;
      notices.delete(key);
      notices.set(key, { ...change, hunks, id: onlyMoved ? existingNotice!.id : randomUUID() });
    }
    function reopen<T extends ReviewAnnotation | LineComment>(item: T, previous: T): T {
      if (rebase === undefined || item.sectionId !== section.id || item.resolved !== true) return item;
      const ranges = conflicts.get(item.path);
      const touchesConflict = item.startLine !== undefined && ranges?.some((range) =>
        range.side === item.side && range.startLine <= (item.endLine ?? item.startLine!) && range.endLine >= item.startLine!);
      return touchesConflict || (affected.has(item.path) &&
        (item.startLine === undefined || (item.outdated === true && previous.outdated !== true)))
        ? { ...item, resolved: false } : item;
    }
    // Re-evaluate pending explanations from the version their text describes. This also
    // restores their original anchors when a file or hunk returns before review.
    annotations = annotations.map((annotation) => {
      const checkpoint = checkpoints.get(annotation.id);
      if (checkpoint === undefined) return reopen(move(annotation), annotation);
      const { file, anchor } = checkpoint;
      return reopen(move({
        ...annotation, path: file.path, side: anchor.side,
        startLine: anchor.startLine, endLine: anchor.endLine,
        outdated: anchor.outdated, replacement: anchor.replacement, archived: undefined,
      }, file), annotation);
    });
    lineComments = lineComments.map((comment) => reopen(move(comment), comment));
  }
  return {
    ...review,
    sections: [...sections.values()],
    sourceRevisions: [...revisions.values()],
    pendingChanges: [...pending.values()],
    pendingFileBaselines: [...baselines.values()],
    fileUpdates: [...notices.values()],
    rebaseConflicts: conflictHistory.size ? [...conflictHistory.values()] : undefined,
    annotations,
    lineComments,
  };
}

async function priorSource(
  directory: string | undefined,
  review: StoredReview,
  section: ReviewSection | undefined,
): Promise<SectionRevision | undefined> {
  if (section === undefined) return;
  const saved = revisionFor(review, section.id);
  if (hasHunkRevisions(saved) || (section.source.kind !== "pull-request" && section.source.kind !== "patch")) return saved;
  return captureSource(directory, section, saved).catch(() => saved);
}

export function pendingReviewRevision(review: AiReviewDocument): string {
  const pending = new Set(review.pendingChanges?.map(reviewFileKey));
  return versionOf(JSON.stringify([
    review.pendingChanges ?? [],
    review.sections.map(({ id, revision }) => [id, revision]),
    review.annotations.filter((annotation) => !annotation.archived && pending.has(reviewFileKey(annotation)))
      .map(({ id, path, side, startLine, endLine, replacement, title, body, outdated }) =>
        [id, path, side, startLine, endLine, replacement, title, body, outdated]),
  ]));
}

export async function findAiReview(workspaceId: string, reviewId: string): Promise<StoredReview> {
  const review = (await readWorkspaceReviews(workspaceId)).find((item) => item.id === reviewId);
  if (review === undefined) throw new Error("This Code Review no longer exists in the workspace.");
  return review;
}

type RefreshInput = RpcInput<typeof aiReviewRefreshRpc>;
type RefreshOutput = RpcOutput<typeof aiReviewRefreshRpc>;
const refreshingReviews = new Map<string, Promise<RefreshOutput>>();

export function refreshAiReview(input: RefreshInput): Promise<RefreshOutput> {
  if (input.scope === "all") {
    return Promise.all([
      refreshAiReview({ ...input, scope: "local" }),
      refreshAiReview({ ...input, scope: "remote" }),
    ]).then((results) => ({ errors: results.flatMap(({ errors }) => errors) }));
  }
  const key = JSON.stringify([input.workspaceId, input.reviewId, input.scope]);
  const active = refreshingReviews.get(key);
  if (active !== undefined) return active;
  const pending = refreshSources(input).finally(() => refreshingReviews.delete(key));
  refreshingReviews.set(key, pending);
  return pending;
}

async function refreshSources({ workspaceId, workspaceDirectory, reviewId, scope }: RefreshInput): Promise<RefreshOutput> {
  const review = (await readWorkspaceReviews(workspaceId)).find((item) => item.id === reviewId);
  if (review === undefined) return { errors: [] };
  const candidates = review.sections.filter(({ source }) => source.kind === "pull-request"
    ? scope === "remote"
    : source.kind !== "patch" && scope === "local");
  const errors: string[] = [];
  const updates = (await Promise.all(candidates.map(async (original) => {
    try {
      if (scope === "local" && (review.activeRebase?.sections.some(({ id }) => id === original.id) ||
        await reviewRebaseInProgress(workspaceDirectory, original))) return;
      const source = original.source.kind === "pull-request" ? await refreshPullReview(original.source) : original.source;
      const saved = revisionFor(review, original.id);
      if (source.kind === "pull-request" && original.source.kind === "pull-request" &&
        source.snapshotId === original.source.snapshotId && hasHunkRevisions(saved)) return;
      const section = { ...original, source };
      const before = await priorSource(workspaceDirectory, review, original);
      const after = source.kind === "pull-request" && original.source.kind === "pull-request" &&
        source.codeRevision === original.source.codeRevision && hasHunkRevisions(before)
        ? before
        : await captureSource(workspaceDirectory, section, before);
      if (scope === "local" && await reviewRebaseInProgress(workspaceDirectory, section)) return;
      return after === saved && JSON.stringify(source) === JSON.stringify(original.source)
        ? undefined
        : { section, before, after };
    } catch (error) {
      errors.push(`${original.label}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }))).filter((update) => update !== undefined);
  if (updates.length === 0) return { errors };

  await withWorkspaceLock(workspaceId, async () => {
    const reviews = await readWorkspaceReviews(workspaceId);
    const current = reviews.find((item) => item.id === reviewId);
    if (current === undefined) return;
    const applicable = updates.filter(({ section }) =>
      !current.activeRebase?.sections.some(({ id }) => id === section.id) &&
      revisionFor(current, section.id)?.version === revisionFor(review, section.id)?.version &&
      JSON.stringify(current.sections.find(({ id }) => id === section.id)) ===
        JSON.stringify(review.sections.find(({ id }) => id === section.id)),
    );
    if (applicable.length === 0) return;
    const updated = applySourceUpdates(current, applicable);
    const translations = await translationsForSections(updated.sections, current, undefined, undefined);
    const next = { ...updated, ...translations, updatedAt: Date.now() };
    await writeWorkspaceReviews(workspaceId, reviews.map((item) => item.id === reviewId ? next : item));
  });
  return { errors };
}

async function prepareSourceUpdates(
  directory: string | undefined,
  sections: readonly ReviewSection[],
  review?: StoredReview,
): Promise<SectionUpdate[]> {
  return Promise.all(sections.map(async (section) => {
    const original = review?.sections.find(({ id }) => id === section.id);
    const before = review === undefined ? undefined : await priorSource(directory, review, original);
    const after = await captureSource(directory, section, before).catch(() => undefined);
    return { section, before, after };
  }));
}

type RebaseReviewInput = {
  workspaceId: string;
  workspaceDirectory: string;
  reviewId?: string | undefined;
  sourceAgentId: string;
  action: "start" | "continue" | "abort";
  sectionId?: string | undefined;
  onto?: string | undefined;
  signal?: AbortSignal | undefined;
};

async function startRebaseState(review: StoredReview, input: RebaseReviewInput) {
  const { workspaceDirectory, sectionId } = input;
  if (review.activeRebase !== undefined) throw new Error("This review already has a rebase in progress. Continue or abort it first.");
  const sections = await Promise.all(review.sections.map(async (section) => ({
    section,
    worktree: await liveReviewWorktree(workspaceDirectory, section).catch(() => undefined),
  })));
  const liveSections = sections.filter(({ worktree }) => worktree !== undefined);
  const worktrees = new Set(liveSections.map(({ worktree }) => worktree!.repoDir));
  if (sectionId === undefined && worktrees.size > 1) {
    throw new Error(`Select a worktree using its section ID (${liveSections.map(({ section }) => `${section.id}: ${section.label}`).join(", ")}).`);
  }
  const selected = sectionId === undefined ? liveSections[0] : liveSections.find(({ section }) => section.id === sectionId);
  const target = selected?.worktree;
  if (target === undefined) throw new Error("Choose a live review section for the checked-out development branch.");

  const directory = target.repoDir;
  const ontoRef = input.onto ?? target.baseRef;
  if (ontoRef === undefined) throw new Error("Specify the commit or ref to rebase onto.");
  const [originalHead, onto, branch] = await Promise.all([
    resolveRebaseCommit(directory, "HEAD"),
    resolveRebaseCommit(directory, ontoRef),
    git(directory, "symbolic-ref", ["--quiet", "HEAD"]).then((raw) => raw.toString().trim()),
  ]);
  if (!branch.startsWith("refs/heads/")) throw new Error("Check out the development branch before starting its rebase.");
  if (onto === originalHead) throw new Error("Choose a rebase target other than the current branch tip.");

  async function mergeBase(ref: string | undefined): Promise<string> {
    const oid = await resolveRebaseCommit(directory, ref ?? onto);
    const result = (await git(directory, "merge-base", [originalHead, oid])).toString().trim();
    if (!result) throw new Error("The development branch and its comparison base have no common commit.");
    return result;
  }

  const worktreeScopes = sections.filter(({ worktree }) => worktree?.repoDir === directory && worktree.branch === target.branch);
  const scopes = await Promise.all(worktreeScopes.map(async ({ section, worktree }) => ({
    id: section.id,
    prefix: worktree!.prefix,
    base: await mergeBase(worktree!.baseRef ?? target.baseRef),
  })));
  const comparisonBase = scopes.find(({ id }) => id === selected?.section.id)!.base;
  const upstream = comparisonBase === originalHead ? await mergeBase(onto) : comparisonBase;
  const state: ActiveRebase = { directory, branch, originalHead, upstream, onto, ontoRef, sections: scopes, resolutions: [] };
  return { state, sections: worktreeScopes.map(({ section }) => section) };
}

const rebasingWorktrees = new Set<string>();

export async function rebaseAiReview(input: RebaseReviewInput) {
  return withWorkspaceLock(input.workspaceId, async () => {
    const reviews = await readWorkspaceReviews(input.workspaceId);
    const index = findTargetReviewIndex(reviews, input.reviewId, input.sourceAgentId);
    const original = reviews[index] ?? (input.reviewId === undefined && reviews.length === 1 ? reviews[0] : undefined);
    if (original === undefined) throw new Error(input.reviewId === undefined && reviews.length > 1
      ? `Specify the Code Review ID (${reviews.map(({ id, title }) => `${id}: ${title}`).join(", ")}).`
      : "No matching Code Review in this workspace.");
    const reviewId = original.id;
    const starting = input.action === "start" ? await startRebaseState(original, input) : undefined;
    let state = starting?.state ?? original.activeRebase;
    if (state === undefined) throw new Error("This review has no tracked rebase.");
    const { directory, branch, originalHead, upstream, onto } = state;
    if (rebasingWorktrees.has(directory)) throw new Error("Another Code Review action is rebasing this worktree.");
    rebasingWorktrees.add(directory);
    let review = original;
    const save = async (next: StoredReview) => {
      const updated = { ...next, updatedAt: Date.now() };
      await writeWorkspaceReviews(input.workspaceId, reviews.map((item) => item.id === reviewId ? updated : item));
      review = updated;
    };
    async function readIdentity() {
      const identity = await rebaseIdentity(directory);
      if (identity !== undefined && (identity.branch !== branch || identity.originalHead !== originalHead || identity.onto !== onto)) {
        throw new Error("The worktree has a different rebase in progress.");
      }
      return identity;
    }
    try {
      const identity = await rebaseIdentity(directory);
      const currentBranch = (await git(directory, "symbolic-ref", ["--quiet", "HEAD"])).toString().trim();
      let options: string[] | undefined;
      if (starting !== undefined) {
        if (identity !== undefined || currentBranch !== branch) throw new Error("Finish the current Git operation before rebasing the development branch.");
        const dirty = await git(directory, "status", ["--porcelain", "--untracked-files=no"]);
        if (dirty.length > 0) throw new Error("Commit or stash tracked changes before rebasing this review.");
        const updates = await prepareSourceUpdates(input.workspaceDirectory, starting.sections, review);
        if (updates.some(({ after }) => after === undefined)) throw new Error("Could not capture the entire review before rebasing.");
        if (await resolveRebaseCommit(directory, "HEAD") !== originalHead) throw new Error("The branch moved before the rebase started. Try again.");
        await save({ ...applySourceUpdates(review, updates), activeRebase: state });
        options = ["--merge", "--no-autostash", "--no-update-refs", "--no-autosquash", "--onto", onto, upstream];
      } else if (identity !== undefined) {
        await readIdentity();
        if (input.action === "continue") {
          const paths = await unmergedPaths(directory);
          if (paths.length > 0) {
            state = { ...state, stopped: await recordConflictStop(directory, paths, state.stopped) };
            await save({ ...review, activeRebase: state });
            return { status: "conflict" as const, reviewId, paths };
          }
          if (state.stopped !== undefined) {
            const tree = (await git(directory, "write-tree", [])).toString().trim();
            const resolutions = await resolvedConflicts(directory, state.stopped, tree);
            state = { ...state, stopped: undefined, resolutions: [...state.resolutions, ...resolutions] };
            await save({ ...review, activeRebase: state });
          }
        }
        options = [input.action === "abort" ? "--abort" : "--continue"];
      } else if (currentBranch !== branch) {
        throw new Error("Check out the original development branch to update this review.");
      }

      let failure: unknown;
      if (options !== undefined) {
        try {
          await git(directory, "rebase", options, [], { signal: input.signal });
        } catch (error) {
          failure = error;
        }
      }

      if (await readIdentity() !== undefined) {
        const paths = await unmergedPaths(directory);
        if (paths.length > 0) {
          const stopped = await recordConflictStop(directory, paths);
          await save({ ...review, activeRebase: { ...state, stopped } });
          return { status: "conflict" as const, reviewId, paths };
        }
        return { status: "stopped" as const, reviewId, detail: failure instanceof Error ? failure.message : undefined };
      }

      const head = await resolveRebaseCommit(directory, "HEAD");
      const finalBranch = (await git(directory, "symbolic-ref", ["--quiet", "HEAD"])).toString().trim();
      if (finalBranch !== branch) throw new Error("The original development branch is not checked out after the rebase.");
      if (input.action === "abort" && options === undefined && head !== originalHead) {
        throw new Error("The branch has moved. Continue to reconcile the completed rebase with its review.");
      }
      const ancestor = (await git(directory, "merge-base", [head, onto])).toString().trim() === onto;
      if (input.action === "abort" || (head === originalHead && (failure !== undefined || !ancestor))) {
        await save({ ...review, activeRebase: undefined });
        if (failure !== undefined) throw failure;
        return { status: "aborted" as const, reviewId };
      }
      if (!ancestor) throw new Error("The current branch does not contain the selected rebase target.");

      const result = await refreshRebasedReview(input.workspaceDirectory, review, state, head);
      await save(result);
      return { status: "complete" as const, reviewId, head, pendingFiles: result.pendingChanges?.length ?? 0,
        conflictFiles: result.rebaseConflicts?.length ?? 0 };
    } finally {
      rebasingWorktrees.delete(directory);
    }
  });
}

async function refreshRebasedReview(directory: string, review: StoredReview, state: ActiveRebase, head: string): Promise<StoredReview> {
  const finalConflicts = await finalRebaseConflicts(state, head);
  const matchingRef = await resolveRebaseCommit(state.directory, state.ontoRef).catch(() => undefined);
  const from = matchingRef === state.onto ? state.ontoRef : state.onto;
  const rebased = new Set(state.sections.map(({ id }) => id));
  const updates: SectionUpdate[] = [];
  const carriedConflicts = review.rebaseConflicts?.filter(({ sectionId }) => !rebased.has(sectionId)) ?? [];
  for (const scope of state.sections) {
    const original = review.sections.find(({ id }) => id === scope.id);
    if (original === undefined) continue;
    const section: ReviewSection = { ...original,
      source: { kind: "range", from, to: "WORKTREE" },
      git: { ...original.git, branch: state.branch.slice("refs/heads/".length), baseBranch: from },
    };
    const before = revisionFor(review, section.id);
    const after = await captureSource(directory, section, before);
    if (after === undefined) throw new Error("Could not read the rebased review diff.");
    const files = new Map(after.files.map((file) => [file.path, file]));
    const worktreeFiles = new Map(after.files.map((file) => [file.worktreePath, file]));
    const conflicts = [...finalConflicts].flatMap(([path, ranges]) => {
      const displayPath = worktreeFiles.get(path)?.path ?? reviewPathOf(section, scope.prefix, path);
      return displayPath === undefined ? [] : [{ sectionId: section.id, path: displayPath,
        ranges: rebaseConflictRanges(files.get(displayPath), ranges) }];
    });
    const mappers = new Map<string, Record<"old" | "new", ReviewLineMapper>>();
    const threadedPaths = new Set([...review.annotations, ...review.lineComments].flatMap((item) =>
      item.sectionId === scope.id && item.startLine !== undefined ? [item.path] : []));
    for (const path of threadedPaths) {
      const repoPath = files.get(path)?.worktreePath;
      if (repoPath === undefined || before?.files.find((file) => file.path === path)?.worktreePath !== repoPath) continue;
      const [old, next] = await Promise.all([
        unchangedLineMapper(state.directory, scope.base, state.onto, repoPath),
        unchangedLineMapper(state.directory, state.originalHead, head, repoPath),
      ]);
      mappers.set(path, { old, new: next });
    }
    carriedConflicts.push(...conflicts);
    updates.push({ section, before, after, rebase: { conflicts, mappers } });
  }
  const updated = applySourceUpdates(review, updates);
  return { ...updated, activeRebase: undefined, rebaseConflicts: carriedConflicts };
}

export async function publishAiReview(input: PublishReviewInput): Promise<AiReviewDocument> {
  return withWorkspaceLock(input.workspaceId, async () => {
    const now = Date.now();
    const reviews = await readWorkspaceReviews(input.workspaceId);
    const existingIndex = findTargetReviewIndex(reviews, input.reviewId, input.sourceAgentId);
    const previous = existingIndex === -1 ? undefined : reviews[existingIndex];
    if (previous?.activeRebase !== undefined) throw new Error("Complete or abort the tracked rebase before republishing this review.");
    const replace = input.replace ?? true;
    const normalizedSections = await Promise.all(input.sections.map((section) =>
      prepareSection(section, previous?.sections.find((item) => item.id === section.id), input.workspaceDirectory),
    ));
    const sourceUpdates = await prepareSourceUpdates(input.workspaceDirectory, normalizedSections, previous);
    const existing = previous === undefined ? undefined : applySourceUpdates(previous, sourceUpdates);
    const sections = replace || existing === undefined
      ? sourceUpdates.map(({ section, after }) => ({ ...section, revision: after?.version }))
      : existing.sections;
    const sourceRevisions = replace || existing === undefined
      ? sourceUpdates.flatMap(({ after }) => after === undefined ? [] : [after])
      : existing.sourceRevisions;
    const existingAnnotationsById = new Map((existing?.annotations ?? []).map((ann) => [ann.id, ann]));

    const builtIncoming = input.annotations.map((ann) =>
      buildAnnotation(
        ann,
        now,
        ann.id !== undefined ? existingAnnotationsById.get(ann.id) : undefined,
      ),
    );

    let annotations: ReviewAnnotation[];

    if (replace || existing === undefined) {
      annotations = builtIncoming;
    } else {
      const merged = new Map(existing.annotations.map((ann) => [ann.id, ann] as const));

      for (const ann of builtIncoming) {
        merged.set(ann.id, ann);
      }

      annotations = [...merged.values()];
    }
    validateReplacementSides(sourceRevisions, annotations, builtIncoming);

    const doc: StoredReview = {
      id: input.reviewId?.trim() || existing?.id || `rev_${randomUUID().slice(0, 8)}`,
      workspaceId: input.workspaceId,
      sourceAgentId: input.sourceAgentId ?? existing?.sourceAgentId ?? null,
      sourceAgentTitle: input.sourceAgentTitle ?? existing?.sourceAgentTitle ?? null,
      title: input.title.trim(),
      summary: input.summary,
      ...await translationsForSections(sections, previous, input.prMessageTranslations, input.prCommentTranslations),
      sections,
      sourceRevisions,
      pendingChanges: replace ? undefined : existing?.pendingChanges,
      pendingFileBaselines: replace ? undefined : discardEditedAnchors(
        existing?.pendingFileBaselines, new Set(builtIncoming.map(({ id }) => id)),
      ),
      fileUpdates: replace ? undefined : existing?.fileUpdates,
      rebaseConflicts: existing?.rebaseConflicts?.filter(({ sectionId }) => sections.some(({ id }) => id === sectionId)),
      annotations,
      lineComments: existing?.lineComments ?? [],
      generalReplies: existing?.generalReplies ?? [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    const rest = reviews.filter((item) => item.id !== doc.id);
    const updated = [doc, ...rest];

    await writeWorkspaceReviews(input.workspaceId, updated);

    return publicReview(doc);
  });
}

function sourceFilesOf(revisions: readonly SectionRevision[] | undefined) {
  return new Map(revisions?.flatMap(({ sectionId, files }) =>
    files.map((file) => [reviewFileKey({ sectionId, path: file.path }), file] as const),
  ));
}

function validateReplacementSides(
  revisions: readonly SectionRevision[] | undefined,
  annotations: readonly ReviewAnnotation[],
  incoming: readonly ReviewAnnotation[],
): void {
  if (incoming.length === 0) return;
  const files = sourceFilesOf(revisions);
  const byFile = new Map<string, ReviewAnnotation[]>();
  for (const annotation of annotations) {
    if (annotation.archived || annotation.outdated || annotation.startLine === undefined) continue;
    const key = reviewFileKey(annotation);
    const inFile = byFile.get(key) ?? [];
    inFile.push(annotation);
    byFile.set(key, inFile);
  }
  for (const annotation of incoming) {
    const key = reviewFileKey(annotation);
    const other = byFile.get(key)?.find((candidate) => sameReplacement(files.get(key), candidate, annotation));
    if (other === undefined) continue;
    const [before, after] = annotation.side === "old" ? [annotation, other] : [other, annotation];
    const range = (note: ReviewAnnotation) => `${note.startLine}-${note.endLine ?? note.startLine}`;
    throw new Error(`In ${annotation.path}, old lines ${range(before)} and new lines ${range(after)} describe the same replacement. ` +
      "Write one explanation of why the previous behavior changed and how the new code works. Anchor it to the new lines.");
  }
}

type AnnotationUpdate = { annotation: ReviewAnnotation; mergeIds: readonly string[] };

function consolidateSavedReplacements(
  review: StoredReview,
  incoming: readonly AnnotationUpdate[],
  removeIds: readonly string[],
): void {
  if (!incoming.some(({ mergeIds }) => mergeIds.length > 0)) return;
  const files = sourceFilesOf(review.sourceRevisions);
  const saved = new Map(review.annotations.map((annotation) => [annotation.id, annotation]));
  const used = new Set(incoming.map(({ annotation }) => annotation.id));
  if (used.size !== incoming.length) throw new Error("Apply each explanation ID once.");
  for (const id of removeIds) used.add(id);
  for (const { annotation, mergeIds } of incoming) {
    if (mergeIds.length === 0) continue;
    const primary = saved.get(annotation.id);
    const previousId = mergeIds[0]!;
    const previous = saved.get(previousId);
    const key = reviewFileKey(annotation);
    if (mergeIds.length !== 1 || used.has(previousId) || removeIds.includes(annotation.id) ||
      primary === undefined || primary.archived || primary.outdated || primary.side !== "new" ||
      previous === undefined || previous.archived || previous.outdated ||
      reviewFileKey(previous) !== key || reviewFileKey(primary) !== key ||
      annotation.side !== primary.side || annotation.startLine !== primary.startLine ||
      (annotation.endLine ?? annotation.startLine) !== (primary.endLine ?? primary.startLine) ||
      !sameReplacement(files.get(key), primary, previous)) {
      throw new Error("Consolidate saved explanations for the same replacement. Keep the new-side ID and line range, and include the old-side ID in mergeAnnotationIds.");
    }
    used.add(previousId);
    annotation.resolved = primary.resolved && previous.resolved;
  }
}

function overlappingExplanation(
  file: SectionRevision["files"][number] | undefined,
  previous: ReviewAnnotation,
  next: ReviewAnnotation,
): boolean {
  if (previous.archived || reviewFileKey(previous) !== reviewFileKey(next)) return false;
  const range = previous.replacement ?? (previous.outdated ? undefined : previous);
  return range !== undefined && rangesOverlap(file, range, next);
}

function validateReconciliation(
  review: StoredReview,
  incoming: readonly AnnotationUpdate[],
  removeIds: readonly string[],
): void {
  const pending = new Map(review.pendingChanges?.map((file) => [reviewFileKey(file), file]));
  const sourceFiles = sourceFilesOf(review.sourceRevisions);
  const saved = new Map(review.annotations.map((annotation) => [annotation.id, annotation]));
  const upsertIds = new Set(incoming.map(({ annotation }) => annotation.id));
  const removed = new Set(removeIds);
  if (upsertIds.size !== incoming.length) throw new Error("Apply each explanation ID once.");
  for (const id of removed) {
    const annotation = saved.get(id);
    const key = annotation === undefined ? undefined : reviewFileKey(annotation);
    const file = key === undefined ? undefined : pending.get(key);
    const confirmedDiff = key !== undefined && sourceFiles.get(key)?.changes != null;
    if (file === undefined || !(file.removed || (annotation?.outdated && confirmedDiff)) || upsertIds.has(id)) {
      throw new Error("Only outdated explanations for files in the pending review update may be removed.");
    }
  }
  for (const [index, { annotation, mergeIds }] of incoming.entries()) {
    const key = reviewFileKey(annotation);
    const file = sourceFiles.get(key);
    const original = saved.get(annotation.id);
    const change = pending.get(key);
    if (change === undefined || change.removed || original?.archived ||
      (original !== undefined && reviewFileKey(original) !== key)) {
      throw new Error("Apply new or revised explanations to files in the pending review update.");
    }
    if (annotation.startLine !== undefined && file?.changes == null) {
      throw new Error("An explanation needs an available patch to anchor it to a line.");
    }
    if (mergeIds.length > 0 && original === undefined) {
      throw new Error("Reuse one existing explanation ID as the target of the synthesis.");
    }
    if (original !== undefined && (!original.outdated || original.replacement !== undefined) &&
      !overlappingExplanation(file, original, annotation)) {
      throw new Error("Reuse an explanation ID for the same code or its replacement.");
    }
    for (const id of mergeIds) {
      const other = saved.get(id);
      if (other === undefined || other.archived || upsertIds.has(id) || removed.has(id) ||
        reviewFileKey(other) !== key || (!overlappingExplanation(file, other, annotation) &&
          !(other.outdated && other.replacement === undefined))) {
        throw new Error("Merge only related explanations from the same file into the rewritten explanation.");
      }
      removed.add(id);
    }
    const duplicate = review.annotations.find((other) =>
      other.id !== annotation.id && !upsertIds.has(other.id) && !mergeIds.includes(other.id) &&
      overlappingExplanation(file, other, annotation),
    );
    if (duplicate !== undefined) {
      throw new Error(`Explanation ${duplicate.id} overlaps this range. Reuse its ID or include it in mergeAnnotationIds and write one synthesized explanation.`);
    }
    if (incoming.slice(index + 1).some(({ annotation: other }) => overlappingExplanation(file, annotation, other))) {
      throw new Error("Write one synthesized explanation for each overlapping range.");
    }
  }
}

export async function updateAiReview(input: UpdateReviewInput): Promise<AiReviewDocument> {
  if (input.reviewedRevision !== undefined) {
    if (input.reviewId === undefined || input.workspaceDirectory === undefined || input.upsertSections?.length) {
      throw new Error("Apply the reviewed revision without replacing review sources.");
    }
    const { errors } = await refreshAiReview({
      workspaceId: input.workspaceId,
      workspaceDirectory: input.workspaceDirectory,
      reviewId: input.reviewId,
      scope: "all",
    });
    if (errors.length > 0) throw new Error(errors.join("\n"));
  }
  return withWorkspaceLock(input.workspaceId, async () => {
    const now = Date.now();
    const reviews = await readWorkspaceReviews(input.workspaceId);
    const matchedIndex = findTargetReviewIndex(reviews, input.reviewId, input.sourceAgentId);
    const existingIndex =
      matchedIndex === -1 && input.reviewId === undefined && reviews.length > 0 ? 0 : matchedIndex;

    const previous = existingIndex === -1 ? undefined : reviews[existingIndex];

    if (previous === undefined) {
      if (input.reviewId !== undefined) {
        throw new Error(`Review ${input.reviewId} not found in this workspace.`);
      }
      throw new Error("No active review found for this workspace. Call code_review_publish first.");
    }

    if (input.reviewedRevision !== undefined && pendingReviewRevision(previous) !== input.reviewedRevision) {
      throw new Error("The code changed after this revision was read. Call code_review_read_updates again.");
    }
    if (previous.activeRebase !== undefined && (input.reviewedRevision !== undefined || input.upsertSections?.length ||
      input.upsertAnnotations?.length || input.removeAnnotationIds?.length)) {
      throw new Error("Complete or abort the tracked rebase before updating its diff explanations.");
    }
    const consolidating = new Set(input.reviewedRevision === undefined ? input.upsertAnnotations?.flatMap((annotation) =>
      annotation.mergeAnnotationIds?.length ? [annotation.sectionId.trim()] : [],
    ) : undefined);
    const sourceUpdates = new Map<string, ReviewSection>();
    for (const section of input.upsertSections ?? []) {
      const normalized = await prepareSection(section, previous.sections.find(({ id }) => id === section.id), input.workspaceDirectory);
      sourceUpdates.set(normalized.id, normalized);
    }
    if (input.reviewedRevision === undefined && input.upsertAnnotations !== undefined) {
      const annotated = new Set(input.upsertAnnotations.map(({ sectionId }) => sectionId));
      for (const section of previous.sections) {
        if (!sourceUpdates.has(section.id) && (consolidating.has(section.id) ||
          (annotated.has(section.id) && section.source.kind !== "patch" && section.source.kind !== "pull-request"))) {
          sourceUpdates.set(section.id, section);
        }
      }
    }
    const updates = await prepareSourceUpdates(input.workspaceDirectory, [...sourceUpdates.values()], previous);
    if (updates.some(({ section, after }) => consolidating.has(section.id) && after === undefined)) {
      throw new Error("The current diff is needed to consolidate these explanations.");
    }
    const existing = applySourceUpdates(previous, updates);

    const annotationMap = new Map(existing.annotations.map((ann) => [ann.id, ann] as const));
    const fileUpdates = new Map(existing.fileUpdates?.map((file) => [reviewFileKey(file), file]));
    const reviewedFiles = new Map(existing.pendingChanges?.map((file) => [reviewFileKey(file), file]));

    const incoming = (input.upsertAnnotations ?? []).map((ann) => {
      const prior = ann.id === undefined ? undefined : annotationMap.get(ann.id.trim());
      return { annotation: buildAnnotation(ann, now, prior), mergeIds: ann.mergeAnnotationIds ?? [] };
    });
    const removeIds = input.removeAnnotationIds ?? [];
    if (input.reviewedRevision !== undefined) {
      validateReconciliation(existing, incoming, removeIds);
    } else {
      consolidateSavedReplacements(existing, incoming, removeIds);
    }
    for (const id of removeIds) {
      const annotation = annotationMap.get(id);
      if (input.reviewedRevision !== undefined && annotation !== undefined) {
        annotationMap.set(id, archiveAnnotation(annotation));
      } else {
        annotationMap.delete(id);
      }
    }
    const mergedIds = incoming.flatMap(({ mergeIds }) => mergeIds);
    for (const id of mergedIds) {
      const annotation = annotationMap.get(id);
      if (annotation !== undefined) annotationMap.set(id, archiveAnnotation(annotation));
    }
    for (const { annotation: built, mergeIds } of incoming) {
      annotationMap.set(built.id, built);
      const key = reviewFileKey(built);
      const pendingFile = reviewedFiles.get(key);
      const file = input.reviewedRevision !== undefined ? pendingFile :
        mergeIds.length > 0 && pendingFile === undefined ? { sectionId: built.sectionId, path: built.path, removed: false } : undefined;
      if (file !== undefined) {
        fileUpdates.delete(key);
        fileUpdates.set(key, { ...file, id: randomUUID(), annotationId: built.id });
      }
    }
    validateReplacementSides(existing.sourceRevisions, [...annotationMap.values()], incoming.map(({ annotation }) => annotation));

    const lineCommentMap = new Map(existing.lineComments.map((cmt) => [cmt.id, cmt] as const));

    const appendAgentReplyToAnnotation = (
      target: ReviewAnnotation,
      body: string,
      resolve: boolean | undefined,
    ) => {
      const nextReply: ThreadReply = {
        id: `rep_${randomUUID().slice(0, 8)}`,
        author: "agent",
        body,
        createdAt: now,
        status: "sent",
      };

      // If an already-resolved item gets a new AI reply, reopen it so gray styling and checkmark
      // are cancelled until the user confirms again; for unresolved items honor `resolve`.
      const nextResolved = target.resolved ? false : (resolve ?? false);

      annotationMap.set(target.id, {
        ...target,
        resolved: nextResolved,
        updatedAt: now,
        replies: [...target.replies, nextReply],
      });
    };

    const appendAgentReplyToComment = (
      target: LineComment,
      body: string,
      resolve: boolean | undefined,
    ) => {
      const nextReply: ThreadReply = {
        id: `rep_${randomUUID().slice(0, 8)}`,
        author: "agent",
        body,
        createdAt: now,
        status: "sent",
      };
      const wasResolved = target.resolved === true;
      const nextResolved = wasResolved ? false : (resolve ?? false);

      lineCommentMap.set(target.id, {
        ...target,
        status: "sent",
        resolved: nextResolved,
        updatedAt: now,
        replies: [...(target.replies ?? []), nextReply],
      });
    };

    for (const reply of input.aiReplies ?? []) {
      const targetAnn = annotationMap.get(reply.annotationId);

      if (targetAnn !== undefined) {
        appendAgentReplyToAnnotation(targetAnn, reply.body, reply.resolve);
        continue;
      }

      const targetCmt = lineCommentMap.get(reply.annotationId);

      if (targetCmt !== undefined) {
        appendAgentReplyToComment(targetCmt, reply.body, reply.resolve);
      }
    }

    for (const reply of input.commentReplies ?? []) {
      const targetCmt = lineCommentMap.get(reply.commentId);

      if (targetCmt !== undefined) {
        appendAgentReplyToComment(targetCmt, reply.body, reply.resolve);
        continue;
      }

      const targetAnn = annotationMap.get(reply.commentId);

      if (targetAnn !== undefined) {
        appendAgentReplyToAnnotation(targetAnn, reply.body, reply.resolve);
      }
    }

    const nextGeneralReplies =
      input.globalReply !== undefined && input.globalReply.trim().length > 0
        ? [
            ...existing.generalReplies,
            {
              id: `rep_${randomUUID().slice(0, 8)}`,
              author: "agent" as const,
              body: input.globalReply.trim(),
              createdAt: now,
              status: "sent" as const,
            },
          ]
        : existing.generalReplies;

    const doc: StoredReview = {
      ...existing,
      sourceAgentId: input.sourceAgentId ?? existing.sourceAgentId,
      sourceAgentTitle: input.sourceAgentTitle ?? existing.sourceAgentTitle,
      title: input.title?.trim() || existing.title,
      summary: input.summary ?? existing.summary,
      ...await translationsForSections(existing.sections, previous, input.prMessageTranslations, input.prCommentTranslations),
      pendingChanges: input.reviewedRevision !== undefined ? [] : existing.pendingChanges,
      pendingFileBaselines: input.reviewedRevision !== undefined ? [] : discardEditedAnchors(
        existing.pendingFileBaselines, new Set([...removeIds, ...mergedIds, ...incoming.map(({ annotation }) => annotation.id)]),
      ),
      fileUpdates: [...fileUpdates.values()],
      annotations: [...annotationMap.values()],
      lineComments: [...lineCommentMap.values()],
      generalReplies: nextGeneralReplies,
      updatedAt: now,
    };

    const rest = reviews.filter((item) => item.id !== doc.id);

    await writeWorkspaceReviews(input.workspaceId, [doc, ...rest]);

    return publicReview(doc);
  });
}

export async function clearAiReview(
  workspaceId: string,
  reviewId?: string,
  sourceAgentId?: string | null,
): Promise<{ removedId: string | null }> {
  return withWorkspaceLock(workspaceId, async () => {
    const reviews = await readWorkspaceReviews(workspaceId);
    const index = findTargetReviewIndex(reviews, reviewId, sourceAgentId ?? null);
    const target = index === -1 ? undefined : reviews[index];

    if (target === undefined) {
      return { removedId: null };
    }
    if (target.activeRebase !== undefined) throw new Error("Complete or abort the tracked rebase before removing this review.");

    await writeWorkspaceReviews(
      workspaceId,
      reviews.filter((item) => item.id !== target.id),
    );

    return { removedId: target.id };
  });
}

export async function listAiReviews({
  workspaceId,
}: RpcInput<typeof aiReviewListRpc>): Promise<RpcOutput<typeof aiReviewListRpc>> {
  const reviews = await readWorkspaceReviews(workspaceId);

  return { reviews: reviews.map(publicReview) };
}

export async function watchAiReviews(
  { workspaceId }: SubscriptionInput<typeof aiReviewWatchRpc>,
  { push, signal }: PluginSubscriptionContext<SubscriptionEvent<typeof aiReviewWatchRpc>>,
): Promise<() => void> {
  const send = (event: WatchEvent): void => {
    if (!signal.aborted) {
      void push(event).catch(() => {});
    }
  };

  let set = listenersByWorkspace.get(workspaceId);

  if (set === undefined) {
    set = new Set();
    listenersByWorkspace.set(workspaceId, set);
  }

  const listener: WatchListener = (event) => {
    send(event);
  };

  set.add(listener);

  const cleanup = (): void => {
    const current = listenersByWorkspace.get(workspaceId);

    if (current !== undefined) {
      current.delete(listener);

      if (current.size === 0) {
        listenersByWorkspace.delete(workspaceId);
      }
    }
  };

  signal.addEventListener("abort", cleanup, { once: true });

  const initial = await readWorkspaceReviews(workspaceId);

  send({ version: eventVersion, reviews: initial.map(publicReview) });

  return cleanup;
}

function applyReplyAction(
  review: StoredReview,
  action: AiReviewReplyAction,
  now: number,
): { review: StoredReview; createdId?: string } {
  switch (action.kind) {
    case "set-annotation-draft": {
      const trimmed = action.body.trim();
      let draftId: string | undefined;

      const nextAnnotations = review.annotations.map((ann) => {
        if (ann.id !== action.annotationId) {
          return ann;
        }

        const existingDraft = ann.replies.find(
          (rep) => rep.author === "user" && rep.status === "draft",
        );

        if (trimmed.length === 0) {
          if (existingDraft === undefined) {
            return ann;
          }

          return {
            ...ann,
            updatedAt: now,
            replies: ann.replies.filter(
              (rep) => !(rep.author === "user" && rep.status === "draft"),
            ),
          };
        }

        if (existingDraft !== undefined) {
          draftId = existingDraft.id;

          return {
            ...ann,
            updatedAt: now,
            replies: ann.replies.map((rep) =>
              rep.id === existingDraft.id ? { ...rep, body: trimmed } : rep,
            ),
          };
        }

        draftId = `rep_${randomUUID().slice(0, 8)}`;

        return {
          ...ann,
          updatedAt: now,
          replies: [
            ...ann.replies,
            {
              id: draftId,
              author: "user" as const,
              body: trimmed,
              createdAt: now,
              status: "draft" as const,
            },
          ],
        };
      });

      return {
        ...(draftId !== undefined ? { createdId: draftId } : {}),
        review: {
          ...review,
          updatedAt: now,
          annotations: nextAnnotations,
        },
      };
    }

    case "add-annotation-reply": {
      const replyId = `rep_${randomUUID().slice(0, 8)}`;
      const nextReply: ThreadReply = {
        id: replyId,
        author: "user",
        body: action.body,
        createdAt: now,
        status: "draft",
      };

      return {
        createdId: replyId,
        review: {
          ...review,
          updatedAt: now,
          annotations: review.annotations.map((ann) =>
            ann.id === action.annotationId
              ? { ...ann, updatedAt: now, replies: [...ann.replies, nextReply] }
              : ann,
          ),
        },
      };
    }

    case "edit-annotation-reply": {
      return {
        review: {
          ...review,
          updatedAt: now,
          annotations: review.annotations.map((ann) =>
            ann.id === action.annotationId
              ? {
                  ...ann,
                  updatedAt: now,
                  replies: ann.replies.map((rep) =>
                    rep.id === action.replyId && rep.status === "draft"
                      ? { ...rep, body: action.body }
                      : rep,
                  ),
                }
              : ann,
          ),
        },
      };
    }

    case "delete-annotation-reply": {
      return {
        review: {
          ...review,
          updatedAt: now,
          annotations: review.annotations.map((ann) =>
            ann.id === action.annotationId
              ? {
                  ...ann,
                  updatedAt: now,
                  replies: ann.replies.filter((rep) => rep.id !== action.replyId),
                }
              : ann,
          ),
        },
      };
    }

    case "toggle-resolved": {
      return {
        review: {
          ...review,
          updatedAt: now,
          annotations: review.annotations.map((ann) =>
            ann.id === action.annotationId
              ? { ...ann, resolved: action.resolved, updatedAt: now }
              : ann,
          ),
        },
      };
    }

    case "add-line-comment": {
      const commentId = `cmt_${randomUUID().slice(0, 8)}`;
      const nextComment: LineComment = {
        id: commentId,
        sectionId: action.sectionId,
        path: normalizePath(action.path),
        side: action.side,
        startLine: action.startLine,
        endLine: Math.max(action.startLine, action.endLine),
        body: action.body,
        createdAt: now,
        status: "draft",
      };

      return {
        createdId: commentId,
        review: {
          ...review,
          updatedAt: now,
          lineComments: [...review.lineComments, nextComment],
        },
      };
    }

    case "edit-line-comment": {
      return {
        review: {
          ...review,
          updatedAt: now,
          lineComments: review.lineComments.map((item) =>
            item.id === action.commentId && item.status === "draft"
              ? { ...item, body: action.body }
              : item,
          ),
        },
      };
    }

    case "delete-line-comment": {
      return {
        review: {
          ...review,
          updatedAt: now,
          lineComments: review.lineComments.filter((item) => item.id !== action.commentId),
        },
      };
    }

    case "toggle-line-comment-resolved": {
      return {
        review: {
          ...review,
          updatedAt: now,
          lineComments: review.lineComments.map((item) =>
            item.id === action.commentId
              ? { ...item, resolved: action.resolved, updatedAt: now }
              : item,
          ),
        },
      };
    }

    case "set-line-comment-draft": {
      const trimmed = action.body.trim();
      let draftId: string | undefined;

      const nextComments = review.lineComments.map((cmt) => {
        if (cmt.id !== action.commentId) {
          return cmt;
        }

        const replies = cmt.replies ?? [];
        const existingDraft = replies.find(
          (rep) => rep.author === "user" && rep.status === "draft",
        );

        if (trimmed.length === 0) {
          if (existingDraft === undefined) {
            return cmt;
          }

          return {
            ...cmt,
            updatedAt: now,
            replies: replies.filter(
              (rep) => !(rep.author === "user" && rep.status === "draft"),
            ),
          };
        }

        if (existingDraft !== undefined) {
          draftId = existingDraft.id;

          return {
            ...cmt,
            updatedAt: now,
            replies: replies.map((rep) =>
              rep.id === existingDraft.id ? { ...rep, body: trimmed } : rep,
            ),
          };
        }

        draftId = `rep_${randomUUID().slice(0, 8)}`;

        return {
          ...cmt,
          updatedAt: now,
          replies: [
            ...replies,
            {
              id: draftId,
              author: "user" as const,
              body: trimmed,
              createdAt: now,
              status: "draft" as const,
            },
          ],
        };
      });

      return {
        ...(draftId !== undefined ? { createdId: draftId } : {}),
        review: {
          ...review,
          updatedAt: now,
          lineComments: nextComments,
        },
      };
    }

    case "delete-line-comment-reply": {
      return {
        review: {
          ...review,
          updatedAt: now,
          lineComments: review.lineComments.map((cmt) =>
            cmt.id === action.commentId
              ? {
                  ...cmt,
                  updatedAt: now,
                  replies: (cmt.replies ?? []).filter((rep) => rep.id !== action.replyId),
                }
              : cmt,
          ),
        },
      };
    }
  }
}

export async function handleAiReviewReply({
  workspaceId,
  reviewId,
  action,
}: RpcInput<typeof aiReviewReplyRpc>): Promise<RpcOutput<typeof aiReviewReplyRpc>> {
  return withWorkspaceLock(workspaceId, async () => {
    const reviews = await readWorkspaceReviews(workspaceId);
    const existing = reviews.find((item) => item.id === reviewId);

    if (existing === undefined) {
      throw new Error(`Review ${reviewId} not found.`);
    }

    const result = applyReplyAction(existing, action, Date.now());
    const updated = reviews.map((item) => (item.id === reviewId ? result.review : item));

    await writeWorkspaceReviews(workspaceId, updated);

    return { ...result, review: publicReview(result.review) };
  });
}

export async function handleAiReviewMarkSent({
  workspaceId,
  reviewId,
  replyIds,
  commentIds,
  generalMessage,
}: RpcInput<typeof aiReviewMarkSentRpc>): Promise<RpcOutput<typeof aiReviewMarkSentRpc>> {
  return withWorkspaceLock(workspaceId, async () => {
    const reviews = await readWorkspaceReviews(workspaceId);
    const existing = reviews.find((item) => item.id === reviewId);

    if (existing === undefined) {
      throw new Error(`Review ${reviewId} not found.`);
    }

    const sentReplies = new Set(replyIds);
    const sentComments = new Set(commentIds);
    const now = Date.now();
    const trimmedGeneral = generalMessage?.trim();

    const nextGeneralReplies: ThreadReply[] =
      trimmedGeneral !== undefined && trimmedGeneral.length > 0
        ? [
            ...existing.generalReplies,
            {
              id: `rep_${randomUUID().slice(0, 8)}`,
              author: "user",
              body: trimmedGeneral,
              createdAt: now,
              status: "sent",
            },
          ]
        : existing.generalReplies;

    const updatedReview: StoredReview = {
      ...existing,
      updatedAt: now,
      annotations: existing.annotations.map((ann) => {
        const hasNewlySent = ann.replies.some((rep) => sentReplies.has(rep.id));

        return {
          ...ann,
          ...(hasNewlySent ? { resolved: false, updatedAt: now } : {}),
          replies: ann.replies.map((rep) =>
            sentReplies.has(rep.id) ? { ...rep, status: "sent" } : rep,
          ),
        };
      }),
      lineComments: existing.lineComments.map((cmt) => {
        const commentSent = sentComments.has(cmt.id);
        const existingReplies = cmt.replies ?? [];
        const replySent = existingReplies.some((rep) => sentReplies.has(rep.id));

        if (!commentSent && !replySent) {
          return cmt;
        }

        return {
          ...cmt,
          status: "sent",
          resolved: false,
          updatedAt: now,
          ...(existingReplies.length > 0
            ? {
                replies: existingReplies.map((rep) =>
                  sentReplies.has(rep.id) ? { ...rep, status: "sent" } : rep,
                ),
              }
            : {}),
        };
      }),
      generalReplies: nextGeneralReplies,
    };

    await writeWorkspaceReviews(
      workspaceId,
      reviews.map((item) => (item.id === reviewId ? updatedReview : item)),
    );

    return { review: publicReview(updatedReview) };
  });
}

export async function handleAiReviewDelete({
  workspaceId,
  reviewId,
}: RpcInput<typeof aiReviewDeleteRpc>): Promise<RpcOutput<typeof aiReviewDeleteRpc>> {
  const { removedId } = await clearAiReview(workspaceId, reviewId);

  return { deleted: removedId !== null };
}
