Code Review is a Paseo workspace plugin built on Better Diff. Review live local Git changes, supplied unified patches, or GitHub PR snapshots with line-anchored explanations.

## How it works

1. Run `/code-review` in the workspace conversation. Include a request to review local changes, publish a unified patch, or review a GitHub PR URL.
2. Paseo adds the Code Review tools and system prompt only to enabled conversations. Requesting an update or translation, or sending review feedback, enables the tools on the conversation receiving that action.
3. The agent publishes an overview, review sections with live Git, `patch`, or `pull-request` sources, and explanations anchored to the changed lines. For GitHub, the agent reads the exact saved patch pages first.
4. In the sidebar, select a file, a commit, or **All changes**. File rows track resolved items out of the total. The **PR Message (Chinese)** panel can show a translation of the original PR title and description below the AI summary.
5. Local edits and new GitHub revisions update the same review. **Unread updates** jumps to the new code or updated explanations. **Review updates** asks the agent to inspect the pending hunks. The complete diff and existing discussion stay available.
6. Expand GitHub comments in a file or under **PR Message (Chinese)** to see the original and translation. Send review feedback to the source agent and use **Unread replies** to jump to its responses.
7. Expand skipped lines around a change or select **View full file** to read the selected Git or GitHub revision with line numbers.
8. Choose **Search** to find a keyword in added or removed lines across the review. Select a result to jump to that line in **All changes**.
9. Ask the enabled agent to rebase the reviewed local branch. The same review follows the new base and preserves completed discussions on unchanged code. Rebase conflicts are marked with a warm background in the resulting diff.

## Setup and requirements

Requires Paseo 0.22.0 or later with plugins enabled. Live local reviews use `git` on the daemon `PATH`. Tracked rebases require Git 2.38 or later. Supplied patches render directly. GitHub PR retrieval uses `gh` or `curl`, with authenticated `gh` for private repositories.

## Review storage

Review metadata, explanations, PR snapshots and feedback are stored on the local daemon host (`~/.paseo/ai-code-review/`). GitHub PR retrieval uses read-only API requests. Review feedback remains in Paseo.
