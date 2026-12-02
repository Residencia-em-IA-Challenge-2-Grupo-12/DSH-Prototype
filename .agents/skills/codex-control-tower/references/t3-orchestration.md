# T3 Code & GitHub CLI Operational Notes

Practical orchestration quirks for running Control Tower workflows cleanly
inside T3 Code.

---

## 1. Model Discovery & Delegation Primitives

- Call `orchestrator_capabilities` **once per thread** before the first
  `delegate_task` call (or again only after an error or explicit provider switch)
  to confirm live model IDs and provider options.
- **Single-repo checkout (standard flow):**
  - **Build delegation:** Use `delegate_task` with `isolation: "worktree"`,
    `role: "implementation"`, `mode: "async"`, and `target` pointing to Codex
    (`gpt-6.2-sol`).
  - **Cross-family review / re-audit:** Use a **fresh** `delegate_task` with
    `role: "review"`, `isolation: "shared"`, `mode: "async"`. Never send follow-up
    review rounds to an earlier review delegate via `t3_thread_send`.
  - Pass exact absolute paths to any worktree files in review briefs so the
    auditor reads the committed/worktree state directly.

---

## 2. Multi-Repo Parent Folder Quirk

When the current session directory is a **parent container folder** holding
multiple independent git repositories (rather than inside one repo):
- `delegate_task` with `isolation: "worktree"` cannot isolate a nested child
  repository and rejects `target.projectId` overrides for cross-project routing.
- **Preferred fix:** Open or operate from a thread bound to the target repository
  project itself so `delegate_task(isolation: "worktree")` works natively.
- **Alternative (when working from a parent folder):** If creating a separate
  top-level thread is appropriate and approved by the user, launch it with
  `t3_thread_launch` specifying `projectId` and
  `workspaceStrategy: { type: "worktree", branch: "...", baseRef: "origin/main", startFromOrigin: true }`.
  Keep all cross-thread messages mediated by the Control Tower, and link any
  returned thread using its verbatim `link`.

---

## 3. Recovering Poisoned Sessions & Wait Edge Cases

- **Mid-turn `HTTP 400` or stuck context in a worktree thread:** Do not abandon
  committed/uncommitted work in that worktree. Restart the conversation context
  in place via `t3_thread_send(..., freshContext: true)` pointing at the exact
  current `HEAD` and worktree status—or launch a replacement worker attached to
  that `existing_worktree`.
- **`t3_thread_wait` ID mismatch:** If passing a specific `runId` fails with
  `run_not_found` (for example on URL-encoded IDs), omit `runId` to wait on the
  thread's latest run.
- **Reviewing finished work:** Call `t3_thread_read` to inspect the worker's
  actual output before verifying files in the worktree.

---

## 4. Pull Request & GitHub CLI Quirks

- Call `link_pull_request` immediately after creating, pushing to, or taking
  over a PR.
- If `gh pr edit` fails with a GraphQL `Projects (classic) is being deprecated`
  error, use the REST endpoints directly instead:

```bash
# Update PR body cleanly from a temporary file (remove temp file afterward)
gh api -X PATCH "repos/<OWNER>/<REPO>/pulls/<NUMBER>" -F "body=@<body-file.md>"

# Add labels without GraphQL projects lookup
gh api -X POST "repos/<OWNER>/<REPO>/issues/<NUMBER>/labels" -f "labels[]=documentation"
```
