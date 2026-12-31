import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { z } from "zod";

import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { fileStatusSchema, prCommentSchema, sectionCommitSchema, type aiReviewPrCommentsRpc, type DiffSource } from "../shared/ai-review";
import { largestContents } from "../shared/contents";
import { fetchPrComments } from "./github-pr-comments";
import { versionOf } from "./version";

export type PullRequestSource = Extract<DiffSource, { kind: "pull-request" }>;
const sha = z.string().regex(/^[a-f0-9]{40,64}$/u);
const snapshotIdSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const fileSchema = z.object({
  path: z.string(),
  fileStatus: fileStatusSchema,
  previousPath: z.string().optional(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  patch: z.string().optional(),
  blobSha: sha.optional(),
});
export type PullReviewFile = z.infer<typeof fileSchema>;

const snapshotSchema = z.object({
  id: snapshotIdSchema,
  url: z.string(),
  title: z.string(),
  description: z.string(),
  baseRef: z.string(),
  headRef: z.string(),
  baseSha: sha,
  headSha: sha,
  headRepository: z.string().optional(),
  totalCommits: z.number().int().nonnegative(),
  commits: z.array(sectionCommitSchema),
  files: z.array(fileSchema),
  fullPatch: z.string().optional(),
  comments: z.array(prCommentSchema).optional(),
  commentsError: z.string().optional(),
});
export type PullReviewSnapshot = z.infer<typeof snapshotSchema>;

interface PullRequestAddress {
  url: string;
  endpoint: string;
  directory: string;
}

export function parsePullRequestUrl(value: string): PullRequestAddress {
  const url = new URL(value);
  const match =
    /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits))?\/?$/u.exec(
      url.pathname,
    );
  if (
    url.protocol !== "https:" ||
    url.host !== "github.com" ||
    url.username ||
    url.password ||
    match === null
  ) {
    throw new Error(
      "Provide a GitHub pull request URL such as https://github.com/owner/repo/pull/123.",
    );
  }
  const [, owner, repo, number] = match;
  return {
    url: `https://github.com/${owner}/${repo}/pull/${number}`,
    endpoint: `repos/${owner}/${repo}/pulls/${number}`,
    directory: `${owner}/${repo}#${number}`,
  };
}

export type GitHubRequest = (endpoint: string, mediaType?: string) => Promise<string>;
const run = promisify(execFile);

// Use the host's GitHub CLI credentials when available. The curl fallback also supports public
// repositories on installations without gh. Proxychains is honored on hosts that provide it.
export async function githubRequest(
  endpoint: string,
  mediaType = "application/vnd.github+json",
): Promise<string> {
  const options = { encoding: "utf8" as const, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 };
  const execute = async (command: string, args: string[]) => {
    try {
      return await run("proxychains", [command, ...args], options);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return run(command, args, options);
    }
  };
  try {
    const result = await execute("gh", [
      "api",
      "--hostname",
      "github.com",
      "--method",
      "GET",
      "-H",
      `Accept: ${mediaType}`,
      endpoint,
    ]);
    return result.stdout;
  } catch {
    // Anonymous HTTPS requests work for public repositories even if gh is absent or signed out.
  }
  try {
    const result = await execute("curl", [
      "--fail",
      "--silent",
      "--show-error",
      "--location",
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "--connect-timeout",
      "15",
      "--max-time",
      "50",
      "-H",
      `Accept: ${mediaType}`,
      "-H",
      "X-GitHub-Api-Version: 2022-11-28",
      "-H",
      "User-Agent: Paseo-Code-Review",
      `https://api.github.com/${endpoint}`,
    ]);
    return result.stdout;
  } catch (error) {
    const status = /(?:requested URL returned error:|HTTP)\s*(\d{3})/u.exec(String(error))?.[1];
    throw new Error(
      `GitHub request failed${status === undefined ? "" : ` (HTTP ${status})`}. Check connectivity, access to the PR, and GitHub CLI authentication.`,
    );
  }
}

const repositoryName = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u);
const apiRefSchema = z.object({
  ref: z.string(),
  sha,
  label: z.string().optional(),
  repo: z.object({ full_name: repositoryName }).nullable().optional(),
});
const apiPullSchema = z.object({
  title: z.string(),
  body: z.string().nullable(),
  base: apiRefSchema,
  head: apiRefSchema,
  changed_files: z.number().int().nonnegative(),
  commits: z.number().int().nonnegative(),
});
const apiFileSchema = z.object({
  filename: z.string(),
  status: z.string(),
  previous_filename: z.string().optional(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string().optional(),
  sha: sha.optional(),
});
const apiCommitSchema = z.object({
  sha,
  commit: z.object({
    message: z.string(),
    author: z.object({ name: z.string(), date: z.string() }).nullable(),
  }),
  parents: z.array(z.object({ sha })).optional(),
});

function fileOf(file: z.infer<typeof apiFileSchema>): PullReviewFile {
  return {
    path: file.filename,
    fileStatus:
      file.status === "removed"
        ? "deleted"
        : file.status === "renamed"
          ? "renamed"
          : file.status === "added" || file.status === "copied"
            ? "added"
            : "modified",
    ...(file.previous_filename !== undefined ? { previousPath: file.previous_filename } : {}),
    added: file.additions,
    removed: file.deletions,
    ...(file.patch !== undefined ? { patch: file.patch } : {}),
    ...(file.sha !== undefined ? { blobSha: file.sha } : {}),
  };
}

function commitOf(item: z.infer<typeof apiCommitSchema>) {
  return {
    hash: item.sha,
    short: item.sha.slice(0, 8),
    subject: item.commit.message.split("\n")[0] ?? "",
    author: item.commit.author?.name ?? "",
    authoredAt: Math.floor(Date.parse(item.commit.author?.date ?? "") / 1000) || 0,
    ...(item.parents !== undefined ? { parents: item.parents.map((parent) => parent.sha) } : {}),
  };
}

async function paginated<T>(
  request: GitHubRequest,
  endpoint: string,
  schema: z.ZodType<T>,
  count: number,
): Promise<T[]> {
  const pages = Math.ceil(count / 100);
  const result: T[] = [];
  for (let page = 1; page <= pages; page += 1) {
    const records = z
      .array(schema)
      .parse(JSON.parse(await request(`${endpoint}?per_page=100&page=${page}`)));
    result.push(...records);
  }
  return result;
}

export function hasCompletePatch(file: PullReviewFile): boolean {
  if (file.patch === undefined) return file.added === 0 && file.removed === 0;
  const lines = file.patch.split("\n");
  return (
    lines.filter((line) => line.startsWith("+")).length === file.added &&
    lines.filter((line) => line.startsWith("-")).length === file.removed
  );
}

export async function fetchPullReview(
  url: string,
  request: GitHubRequest = githubRequest,
  previous?: PullReviewSnapshot,
): Promise<PullReviewSnapshot> {
  const address = parsePullRequestUrl(url);
  const metadata = async () => apiPullSchema.parse(JSON.parse(await request(address.endpoint)));
  const first = await metadata();
  if (first.changed_files > 3000)
    throw new Error(
      "GitHub's PR files API is limited to 3,000 files. Review this PR in smaller patches.",
    );
  const sameCode = previous?.url === address.url &&
    previous.baseSha === first.base.sha && previous.headSha === first.head.sha &&
    previous.files.length === first.changed_files && previous.totalCommits === first.commits;
  const fetchCode = async () => {
    if (sameCode) return previous;
    const [apiFiles, apiCommits] = await Promise.all([
      paginated(request, `${address.endpoint}/files`, apiFileSchema, first.changed_files),
      paginated(request, `${address.endpoint}/commits`, apiCommitSchema, Math.min(first.commits, 250)),
    ]);
    const files = apiFiles.map(fileOf);
    if (files.length !== first.changed_files || new Set(files.map(({ path }) => path)).size !== files.length) {
      throw new Error("GitHub returned an incomplete or changing PR file list. Retry the request.");
    }
    if (apiCommits.length !== Math.min(first.commits, 250)) {
      throw new Error("GitHub returned an incomplete PR commit list. Retry the request.");
    }
    const fullPatch = files.some((file) => file.patch === undefined || !hasCompletePatch(file))
      ? await request(address.endpoint, "application/vnd.github.diff").catch(() => undefined)
      : undefined;
    return { files, commits: apiCommits.map(commitOf), fullPatch };
  };
  const [{ files, commits, fullPatch }, discussion] = await Promise.all([
    fetchCode(),
    fetchPrComments(request, address.endpoint, address.url).then((comments) => ({ comments })).catch(() => ({
      // Keep the last successful discussion. On a different diff it is safe only at file level.
      comments: previous?.comments?.map((comment) => !sameCode && comment.endLine !== undefined
        ? { ...comment, outdated: true }
        : comment),
      commentsError: "GitHub PR comments could not be refreshed. Try again or check GitHub access.",
    })),
  ]);
  const last = await metadata();
  if (
    first.head.sha !== last.head.sha ||
    first.base.sha !== last.base.sha ||
    first.changed_files !== last.changed_files ||
    first.commits !== last.commits
  ) {
    throw new Error(
      "The PR changed while its diff was being retrieved. Retry against the new revision.",
    );
  }
  const value = {
    url: address.url,
    title: last.title,
    description: last.body ?? "",
    baseRef: last.base.label ?? last.base.ref,
    headRef: last.head.label ?? last.head.ref,
    baseSha: first.base.sha,
    headSha: first.head.sha,
    ...(last.head.repo != null ? { headRepository: last.head.repo.full_name } : {}),
    totalCommits: first.commits,
    commits,
    files,
    ...(fullPatch !== undefined ? { fullPatch } : {}),
    ...discussion,
  };
  return { ...value, id: createHash("sha256").update(JSON.stringify(value)).digest("hex") };
}

const storeDirectory = join(homedir(), ".paseo", "ai-code-review", "pull-requests");

async function writeSnapshot(path: string, value: unknown): Promise<void> {
  await mkdir(storeDirectory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, path);
}

export async function storePullReview(snapshot: PullReviewSnapshot): Promise<PullRequestSource> {
  const id = snapshotIdSchema.parse(snapshot.id);
  await writeSnapshot(join(storeDirectory, `${id}.json`), snapshot);
  return pullReviewSource(snapshot);
}

export function pullReviewSource(snapshot: PullReviewSnapshot): PullRequestSource {
  return {
    kind: "pull-request",
    snapshotId: snapshot.id,
    url: snapshot.url,
    codeRevision: versionOf(JSON.stringify([
      snapshot.url, snapshot.baseSha, snapshot.headSha, snapshot.baseRef, snapshot.headRef,
      snapshot.files, snapshot.fullPatch,
    ])),
  };
}

export async function loadPullReview(id: string): Promise<PullReviewSnapshot> {
  return snapshotSchema.parse(
    JSON.parse(await readFile(join(storeDirectory, `${snapshotIdSchema.parse(id)}.json`), "utf8")),
  );
}

const refreshing = new Map<string, Promise<PullReviewSnapshot>>();

export async function refreshPullReview(source: PullRequestSource): Promise<PullRequestSource> {
  const previous = await loadPullReview(source.snapshotId);
  const key = parsePullRequestUrl(source.url).url;
  if (previous.url !== key) throw new Error("The PR URL does not match its saved snapshot.");
  let pending = refreshing.get(key);
  if (pending === undefined) {
    pending = fetchPullReview(key, githubRequest, previous).finally(() => refreshing.delete(key));
    refreshing.set(key, pending);
  }
  const next = await pending;
  return next.id === previous.id ? pullReviewSource(next) : storePullReview(next);
}

export async function readPrComments({ snapshotId }: RpcInput<typeof aiReviewPrCommentsRpc>): Promise<RpcOutput<typeof aiReviewPrCommentsRpc>> {
  const snapshot = await loadPullReview(snapshotId);
  return {
    comments: snapshot.comments ?? [],
    message: { title: snapshot.title, description: snapshot.description },
    error: snapshot.commentsError,
  };
}

const commitFilesSchema = z.object({
  files: z.array(fileSchema),
  fullPatch: z.string().optional(),
});
type CommitFiles = z.infer<typeof commitFilesSchema>;
const loadingCommits = new Map<string, Promise<CommitFiles>>();

async function fetchCommitFiles(
  snapshot: PullReviewSnapshot,
  hash: string,
  request: GitHubRequest,
): Promise<CommitFiles> {
  const address = parsePullRequestUrl(snapshot.url);
  const endpoint = address.endpoint.replace(/\/pulls\/\d+$/u, `/commits/${hash}`);
  const responseSchema = z.object({ sha, files: z.array(apiFileSchema) });
  const files: PullReviewFile[] = [];
  for (let page = 1; page <= 31; page += 1) {
    const response = responseSchema.parse(
      JSON.parse(await request(`${endpoint}?per_page=100&page=${page}`)),
    );
    if (response.sha !== hash) throw new Error("GitHub returned a different commit.");
    files.push(...response.files.map(fileOf));
    if (response.files.length < 100) break;
  }
  if (files.length > 3000 || new Set(files.map((file) => file.path)).size !== files.length)
    throw new Error("GitHub returned an incomplete commit file list.");
  const fullPatch = files.some((file) => file.patch === undefined || !hasCompletePatch(file))
    ? await request(endpoint, "application/vnd.github.diff").catch(() => undefined)
    : undefined;
  return { files, ...(fullPatch !== undefined ? { fullPatch } : {}) };
}

function linearPullBase(snapshot: PullReviewSnapshot): string | undefined {
  const { commits, totalCommits, headSha } = snapshot;
  if (commits.length !== totalCommits || commits.at(-1)?.hash !== headSha) return undefined;
  // A complete linear PR history starts immediately after its merge base.
  // The current tip of the target branch can have advanced beyond that point.
  const base = commits[0]?.parents?.[0];
  if (base === undefined) return undefined;
  return commits.every(({ parents }, i) =>
    parents?.length === 1 && parents[0] === (i === 0 ? base : commits[i - 1]?.hash),
  ) ? base : undefined;
}

export async function loadPullReviewFiles(
  source: PullRequestSource,
  commitHash?: string,
  request = githubRequest,
): Promise<CommitFiles & { baseCommit?: string | undefined }> {
  const snapshot = await loadPullReview(source.snapshotId);
  if (snapshot.url !== parsePullRequestUrl(source.url).url)
    throw new Error("The PR URL does not match its saved snapshot.");
  if (commitHash === undefined) return { ...snapshot, baseCommit: linearPullBase(snapshot) };
  if (!snapshot.commits.some((commit) => commit.hash === commitHash))
    throw new Error("This commit is not in the saved pull request.");
  const key = `${versionOf(snapshot.url)}-${sha.parse(commitHash)}`;
  const path = join(storeDirectory, `${key}.json`);
  const cached = await readFile(path, "utf8")
    .then((data) => commitFilesSchema.parse(JSON.parse(data)))
    .catch(() => undefined);
  if (cached !== undefined) return cached;
  const existing = loadingCommits.get(key);
  if (existing !== undefined) return existing;
  const pending = fetchCommitFiles(snapshot, commitHash, request)
    .then(async (files) => {
      await writeSnapshot(path, files);
      return files;
    })
    .finally(() => loadingCommits.delete(key));
  loadingCommits.set(key, pending);
  return pending;
}

const blob = z.object({ encoding: z.literal("base64"), size: z.int().nonnegative(), content: z.string() });
let lastFile: { key: string; pending: Promise<Buffer> } | undefined;

export async function readPullFileBytes(
  source: PullRequestSource,
  file: PullReviewFile,
  commitHash?: string,
  request: GitHubRequest = githubRequest,
): Promise<Buffer> {
  const snapshot = await loadPullReview(source.snapshotId);
  const { endpoint } = parsePullRequestUrl(snapshot.url);
  const repository = endpoint.replace(/\/pulls\/\d+$/u, "");
  const path = file.path.split("/").map(encodeURIComponent).join("/");
  const key = JSON.stringify([snapshot.url, commitHash ?? snapshot.headSha, file.path, file.blobSha]);
  if (lastFile?.key === key) return lastFile.pending;
  const readBlob = async (repo: string) => {
    const result = blob.parse(JSON.parse(await request(`${repo}/git/blobs/${file.blobSha}`)));
    if (result.size > largestContents) throw new Error("The file is too large to display.");
    const bytes = Buffer.from(result.content, "base64");
    if (bytes.length !== result.size) throw new Error("GitHub returned incomplete file contents.");
    return bytes;
  };
  const pending = (async () => {
    if (file.blobSha !== undefined) {
      const fetched = await readBlob(repository).catch(() => undefined);
      if (fetched !== undefined) return fetched;
    }
    if (file.fileStatus === "deleted") {
      throw new Error("GitHub did not provide the previous file contents for this snapshot.");
    }
    const ref = commitHash ?? snapshot.headSha;
    const readContents = (repo: string) => request(`${repo}/contents/${path}?ref=${ref}`, "application/vnd.github.raw+json");
    const text = await readContents(repository).catch((error: unknown) => {
      const head = repositoryName.safeParse(snapshot.headRepository);
      if (!head.success || `repos/${head.data}` === repository) throw error;
      return readContents(`repos/${head.data}`);
    });
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > largestContents) throw new Error("The file is too large to display.");
    return bytes;
  })().catch((error: unknown) => {
    if (lastFile?.key === key) lastFile = undefined;
    throw error;
  });
  lastFile = { key, pending };
  return pending;
}
