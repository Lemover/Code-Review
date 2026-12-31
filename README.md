# Code Review (Paseo Plugin)

AI Code Review workspace plugin for [Paseo](https://paseo.sh), built on top of [Better Diff](https://github.com/jozuas/better-diff) (MIT). Review local repositories, supplied unified diffs, and GitHub pull requests in one workspace panel.

## Install

Enable plugins on a Paseo 0.22.0 or later daemon (`pluginsEnabled: true`). Install from GitHub with the CLI.

```sh
paseo plugin install git:Lemover/Code-Review
```

Run `paseo plugin update code-review` to get a newer revision of the same Git source.

## Enable Code Review in a conversation

Ordinary conversations start without the Code Review tools and system prompt. In an existing workspace conversation, run `/code-review` to enable them for that conversation. You can add the request on the same line.

```text
/code-review Review the local changes and explain each hunk.
/code-review Review https://github.com/OWNER/REPO/pull/123 and translate the PR discussion.
```

Paseo reloads the provider session on first enablement and keeps the conversation history. Activation waits for an active turn to finish. If the agent remains busy, retry after it finishes. The setting stays with the conversation when it is resumed. **Review updates**, **Request translation**, and sending an existing review's feedback also enable Code Review on their target conversation. You can browse the panel and saved reviews without enabling the tools.

## Review inputs

- **Live local Git** — Ask the agent to review local changes relative to the development branch's base. `working` reviews retain a starting point and `range` reviews with `to: "WORKTREE"` include committed and uncommitted changes. The `directory` and `files` fields scope the review. `git.worktree` selects the checkout.
- **Supplied diff** — Ask the agent to publish the actual unified patch with its explanations using `source: { kind: "patch", patch: "..." }`. The patch is stored with the review and renders independently of a repository or worktree. Use paths relative to the section, matching annotation paths.
- **GitHub PR** — Give the agent a URL such as `https://github.com/OWNER/REPO/pull/123` and ask it to review the PR in Code Review. `code_review_read_pr` saves the files, commits, and GitHub discussions. It provides exact patch pages for line-anchored annotations and comment pages for translation.

Live local reviews require `git` on the daemon's `PATH`. Public PRs can be read using `curl`. An authenticated GitHub CLI (`gh`) enables access to private PRs. The daemon uses `proxychains` when available. The review identifies incomplete file patches and GitHub API limits.

### Review a patch without a checkout

Run `/code-review` in a Paseo workspace conversation, then ask the agent to publish this example via `code_review_publish`. The panel displays `src/greeting.ts` with a one-line diff and an explanation anchored to the new line 1.

```json
{
  "title": "Update the greeting",
  "summary": "Make the example greeting more specific.",
  "sections": [
    {
      "id": "example",
      "label": "Greeting",
      "directory": ".",
      "source": {
        "kind": "patch",
        "patch": "diff --git a/src/greeting.ts b/src/greeting.ts\n--- a/src/greeting.ts\n+++ b/src/greeting.ts\n@@ -1 +1 @@\n-export const greeting = 'Hello';\n+export const greeting = 'Hello, world';\n"
      }
    }
  ],
  "annotations": [
    {
      "sectionId": "example",
      "path": "src/greeting.ts",
      "startLine": 1,
      "body": "Extend the greeting to make the example output more specific."
    }
  ]
}
```

## Refresh an existing review

The panel follows local Git changes and checks the current GitHub PR about every two minutes while open. Use **Refresh** to check immediately. Existing local reviews start tracking changes from their first successful refresh. Replacing a supplied patch with `code_review_update` also identifies changed files.

Choose **Review updates** to ask the source agent to review the pending hunks with `code_review_read_updates` and apply the result to the same review. The complete diff stays available. When earlier reasoning applies to the updated code, the agent rewrites it together with the new explanation and reuses an existing card ID. Explanations for confirmed removals leave the active review counts. Replies and drafts remain accessible as earlier discussions, and an uncertain line anchor remains visible for review. The file tree updates its pending hunk count and the resolved and total review item counts as changes arrive. If the code changes during the AI review, the agent checks the new revision before updating it.

**Unread updates** lists files with newly changed code or updated explanations. Select a notice to jump to its location. You can collapse the list or dismiss a notice. Dismissed hunks still count as pending until reviewed.

### Rebase a reviewed branch

```text
/code-review Rebase the reviewed branch onto origin/main and update the existing review.
```

The review must point to a checked-out development branch in a local Git worktree. Commit or stash tracked changes first and make sure the target ref exists locally. The agent uses `code_review_rebase` to start and continue the rebase. A stopped rebase keeps the previous diff and review progress visible until the agent stages the resolutions and continues. This workflow uses the Git merge backend and requires Git 2.38 or later.

After the rebase, the existing review updates to the new base. Resolved explanations and discussions follow unchanged code to its new line numbers. Changed hunks and conflict resolutions enter the pending review. A warm background marks the conflict ranges in **All changes**. Structural conflicts such as a deleted file have a **Rebase conflict** file label when no line range is available. The agent can explain the pending hunks through the incremental review workflow.

## GitHub comments

Line and file comments appear with the corresponding file. Current line comments appear below the matching hunk when visible. Older comments, file-level comments, and comments on hidden lines appear in the file's discussion area. In an individual commit view, file discussions label line numbers from the overall PR diff. The **PR Message (Chinese)** panel includes PR discussion and review summaries. Expanding a review summary also shows its associated inline comments with file locations. Expand a GitHub comment to read the original, its Simplified Chinese translation, and a link back to GitHub.

Ask the agent to translate comments when publishing a review. After a refresh, use the translation button in **PR Message (Chinese)** for any new or edited comments. Existing translations carry over when the original text is unchanged. Technical terms, identifiers, code, links, and Markdown structure are preserved in translation.

## Read more file context

Use **Show lines above** or **Show lines below** at the gaps in a diff to reveal more context in blocks of up to 20 lines. **Hide context** collapses the expanded lines. **View full file** opens a numbered, syntax-highlighted view with 200 lines per page. **Back to diff** returns to the discussion and changes.

The text comes from the selected worktree, Git index, commit, or saved GitHub PR revision. Deleted files show the previous content. For a supplied unified patch with omitted lines, include `source.fileContents` with entries of the form `{ "path": "src/file.ts", "text": "Complete file text" }` to enable context and full-file viewing.

## Features

- The **file tree** lists changed paths across repositories, subdirectories, and PRs. Each file shows resolved items out of the total. Mark an explanation or line comment resolved or reopen it to update the count immediately.
- **Search** finds a literal keyword in added and removed lines across all sections of the review, including folded files. Enter a keyword and select a result to jump to its highlighted line in **All changes**. Search follows the whitespace setting.
- **Inline and side-by-side diffs** show syntax-highlighted changes and line-anchored explanations. Change the layout under **Settings → Plugins → Code Review** or in the toolbar. Live Git sections refresh when files or commits change.
- A replacement gets one explanation covering its old and new behavior. Inline explanations appear after both sides of the replacement. If an earlier review saved the two sides separately, choose **Combine explanations** to have the agent rewrite them into one explanation while keeping the discussions.
- Expand **Commits** in the sidebar to inspect parent relationships, branch commits, or recent local history. Select a commit to filter the diff. **All changes** restores the full review and the previous file selection. GitHub snapshots also support per-commit diffs.
- **PR Message (Chinese)** shows the PR author's translated title and description in a collapsible panel under the AI summary. Drag its bottom separator to resize the reading area. Choose **Request translation** when a saved review has no translation.
- **Send** delivers questions and feedback to the source Paseo agent. Drafts persist locally. Enter sends by default and Shift+Enter inserts a newline. A new AI reply can reopen a resolved item.
- **Unread replies** shows the original question, a reply preview, and the discussion location. Select an entry to jump to it, use its close button to dismiss it, or collapse the entire list.
- The main chat folds review feedback, `code_review_*` calls, and `[Code Review]` replies into compact entries.

## Data and GitHub access

The daemon stores reviews, PR snapshots, and feedback in `~/.paseo/ai-code-review/`. GitHub access is read-only. **Send** delivers feedback to the source Paseo conversation.

## Develop

Run the following from the checkout. After editing a locally installed plugin, run `paseo plugin reload code-review`.

```sh
npm ci --ignore-scripts
npm run typecheck
paseo plugin install "$(pwd)"
```

## Attribution & License

Code Review builds on Better Diff by Juozas Norkus and retains its MIT notices, including code ported from delta and icons from Material Icon Theme. [LICENSE](./LICENSE)
