import { z } from "zod";

import type { PrComment } from "../shared/ai-review";
import type { GitHubRequest } from "./github-review";
import { versionOf } from "./version";

const commentSchema = z.object({
  id: z.int(),
  body: z.string().nullable(),
  html_url: z.string(),
  user: z.object({ login: z.string() }).nullable(),
  created_at: z.string().optional(),
  submitted_at: z.string().nullable().optional(),
  state: z.string().optional(),
});
const lineNumber = z.int().positive().nullable().optional();
const side = z.enum(["LEFT", "RIGHT"]).nullable().optional();
const reviewCommentSchema = commentSchema.extend({
  pull_request_review_id: z.int().positive().nullable().optional(),
  path: z.string(),
  subject_type: z.enum(["file", "line"]).optional(),
  line: lineNumber,
  original_line: lineNumber,
  start_line: lineNumber,
  original_start_line: lineNumber,
  side,
  start_side: side,
  position: z.int().nullable().optional(),
  in_reply_to_id: z.int().optional(),
});

async function readPages<T extends { id: number }>(
  request: GitHubRequest,
  endpoint: string,
  schema: z.ZodType<T>,
): Promise<T[]> {
  const records = new Map<number, T>();
  for (let page = 1; ; page += 1) {
    const values = z.array(schema).parse(
      JSON.parse(await request(`${endpoint}?per_page=100&page=${page}`)),
    );
    for (const value of values) {
      if (records.has(value.id)) throw new Error("The PR discussion changed during pagination.");
      records.set(value.id, value);
    }
    if (values.length < 100) return [...records.values()];
  }
}

function metadataOf(
  kind: "discussion" | "review" | "inline",
  record: z.infer<typeof commentSchema>,
  url: string,
): PrComment | undefined {
  if (!record.body?.trim() || record.state === "PENDING") return undefined;
  const id = `${kind}-${record.id}`;
  const commentUrl = record.html_url.startsWith(`${url}#`) ? record.html_url : url;
  return {
    id,
    translationKey: versionOf(JSON.stringify([url, id, record.body])),
    author: record.user?.login ?? null,
    body: record.body,
    url: commentUrl,
    createdAt: record.created_at ?? record.submitted_at ?? "",
  };
}

export async function fetchPrComments(
  request: GitHubRequest,
  endpoint: string,
  url: string,
): Promise<PrComment[]> {
  const [discussion, reviews, inline] = await Promise.all([
    readPages(request, `${endpoint.replace("/pulls/", "/issues/")}/comments`, commentSchema),
    readPages(request, `${endpoint}/reviews`, commentSchema),
    readPages(request, `${endpoint}/comments`, reviewCommentSchema),
  ]);

  const byId = new Map(inline.map((comment) => [comment.id, comment]));
  const comments = [
    ...discussion.map((item) => metadataOf("discussion", item, url)),
    ...reviews.map((item) => metadataOf("review", item, url)),
    ...inline.map((item): PrComment | undefined => {
      const comment = metadataOf("inline", item, url);
      if (comment === undefined) return;
      const parent = item.in_reply_to_id !== undefined ? byId.get(item.in_reply_to_id) : undefined;
      const location = parent ?? item;
      const reviewSummaryId = item.pull_request_review_id ?? parent?.pull_request_review_id;
      const review = reviewSummaryId == null ? {} : { reviewSummaryId: `review-${reviewSummaryId}` };
      const replyTo = item.in_reply_to_id === undefined ? {} : { replyTo: `inline-${item.in_reply_to_id}` };
      if (location.subject_type === "file") return { ...comment, ...replyTo, ...review, path: location.path };

      const outdated = location.line == null || location.position === null;
      const endLine = outdated ? location.original_line ?? location.line : location.line;
      const startLine = outdated ? location.original_start_line : location.start_line;
      return {
        ...comment,
        ...replyTo,
        ...review,
        path: location.path,
        side: location.side === "LEFT" ? "old" : "new",
        ...(endLine != null ? {
          startLine: location.start_side == null || location.start_side === location.side
            ? Math.min(startLine ?? endLine, endLine)
            : endLine,
          endLine,
        } : {}),
        ...(outdated ? { outdated: true } : {}),
      };
    }),
  ].filter((comment): comment is PrComment => comment !== undefined);
  return comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
