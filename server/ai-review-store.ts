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

import { captureWorkingBase, readReviewSourceFiles } from "./ai-review-diff";
import { loadPullReview, refreshPullReview } from "./github-review";
import {
  annotationAnchorSchema,
  archiveAnnotation,
  changedFiles,
  changedHunks,
  hasHunkRevisions,
  moveReviewThreads,
  pendingFileBaselineSchema,
  rangesOverlap,
  sectionRevision,
  sectionRevisionSchema,
  type PendingFileBaseline,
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
  sourceRevisions: _revisions, pendingFileBaselines: _baselines, ...review
}: StoredReview): AiReviewDocument {
  return review;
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
  let { annotations, lineComments } = review;
  for (const { section, before, after } of updates) {
    sections.set(section.id, after === undefined ? section : { ...section, revision: after.version });
    if (after === undefined) continue;
    revisions.set(section.id, after);
    if (before === undefined || before.version === after.version) continue;
    const move = moveReviewThreads(before, after);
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
    for (const change of changedFiles(before, after)) {
      const key = reviewFileKey(change);
      const previous = previousFiles.get(change.path);
      const current = currentFiles.get(change.path);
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
      if (baseline.version === (current?.version ?? null)) {
        pending.delete(key);
        baselines.delete(key);
      } else {
        pending.set(key, { ...change, hunks });
        baselines.set(key, baseline);
      }
      notices.delete(key);
      notices.set(key, { ...change, hunks, id: randomUUID() });
    }
    // Re-evaluate pending explanations from the version their text describes. This also
    // restores their original anchors when a file or hunk returns before review.
    annotations = annotations.map((annotation) => {
      const checkpoint = checkpoints.get(annotation.id);
      if (checkpoint === undefined) return move(annotation);
      const { file, anchor } = checkpoint;
      return move({
        ...annotation, path: file.path, side: anchor.side,
        startLine: anchor.startLine, endLine: anchor.endLine,
        outdated: anchor.outdated, replacement: anchor.replacement, archived: undefined,
      }, file);
    });
    lineComments = lineComments.map((comment) => move(comment));
  }
  return {
    ...review,
    sections: [...sections.values()],
    sourceRevisions: [...revisions.values()],
    pendingChanges: [...pending.values()],
    pendingFileBaselines: [...baselines.values()],
    fileUpdates: [...notices.values()],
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

export async function publishAiReview(input: PublishReviewInput): Promise<AiReviewDocument> {
  return withWorkspaceLock(input.workspaceId, async () => {
    const now = Date.now();
    const reviews = await readWorkspaceReviews(input.workspaceId);
    const existingIndex = findTargetReviewIndex(reviews, input.reviewId, input.sourceAgentId);
    const previous = existingIndex === -1 ? undefined : reviews[existingIndex];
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
  incoming: readonly { annotation: ReviewAnnotation; mergeIds: readonly string[] }[],
  removeIds: readonly string[],
): void {
  const pending = new Map(review.pendingChanges?.map((file) => [reviewFileKey(file), file]));
  const sourceFiles = new Map(review.sourceRevisions?.flatMap(({ sectionId, files }) =>
    files.map((file) => [reviewFileKey({ sectionId, path: file.path }), file] as const),
  ));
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
  } else if (input.upsertAnnotations?.some(({ mergeAnnotationIds }) => mergeAnnotationIds?.length)) {
    throw new Error("Read the pending review update and pass reviewedRevision before merging explanations.");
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
    const sourceUpdates = new Map<string, ReviewSection>();
    for (const section of input.upsertSections ?? []) {
      const normalized = await prepareSection(section, previous.sections.find(({ id }) => id === section.id), input.workspaceDirectory);
      sourceUpdates.set(normalized.id, normalized);
    }
    if (input.reviewedRevision === undefined && input.upsertAnnotations !== undefined) {
      const annotated = new Set(input.upsertAnnotations.map(({ sectionId }) => sectionId));
      for (const section of previous.sections) {
        if (annotated.has(section.id) && !sourceUpdates.has(section.id) &&
          section.source.kind !== "patch" && section.source.kind !== "pull-request") {
          sourceUpdates.set(section.id, section);
        }
      }
    }
    const existing = applySourceUpdates(previous, await prepareSourceUpdates(input.workspaceDirectory, [...sourceUpdates.values()], previous));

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
    }
    for (const id of [...removeIds, ...incoming.flatMap(({ mergeIds }) => mergeIds)]) {
      const annotation = annotationMap.get(id);
      if (input.reviewedRevision !== undefined && annotation !== undefined) {
        annotationMap.set(id, archiveAnnotation(annotation));
      } else {
        annotationMap.delete(id);
      }
    }
    for (const { annotation: built } of incoming) {
      annotationMap.set(built.id, built);
      const key = reviewFileKey(built);
      const file = reviewedFiles.get(key);
      if (input.reviewedRevision !== undefined && file !== undefined) {
        fileUpdates.delete(key);
        fileUpdates.set(key, { ...file, id: randomUUID(), annotationId: built.id });
      }
    }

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
        existing.pendingFileBaselines, new Set([...removeIds, ...incoming.map(({ annotation }) => annotation.id)]),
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
