# Forensic Audit Checklist & Templates

Quick reference commands and templates for `agent-work-audit`. Keep every
command read-only until the user approves changes.

---

## 1. Git, Worktree & Branch Inventory

Run per repository inside the workspace:

```bash
git status -sb
git branch -vv
git worktree list --porcelain
git log --oneline --decorate -n 20
git stash list
```

Check unpushed work or branch divergence against default branch:

```bash
git fetch --prune
git log --oneline origin/main..HEAD
git diff --stat origin/main..HEAD
git diff --check origin/main..HEAD
```

Check open PRs and issues (read-only):

```bash
gh pr list --state open --json number,title,isDraft,headRefName,baseRefName,headRefOid,url
gh issue list --state open --limit 30 --json number,title,labels,url
```

---

## 2. Hygiene, Secret & Hidden-State Checks

Verify nothing writes mutable state inside `.git/`, leaks `/tmp/*` references, or
leaves unignored secrets:

```bash
# Check for mutable non-standard state inside .git/
find .git -maxdepth 2 -not -path '.git/objects*' -not -path '.git/refs*' -not -path '.git/logs*'

# Check diff for ephemeral /tmp/ links in docs/PR text or stray secret-like tokens
git diff origin/main..HEAD | grep -En '(/tmp/|API_KEY=|TOKEN=|SECRET=)' || true
```

---

## 3. T3 Thread Forensics

- Call `t3_thread_list` (include `settled: false` and recent `allProjects` if work
  spanned worktrees) to find orphaned or unlinked sessions.
- Call `t3_thread_read` (`view: "messages"`, then `view: "activity"` if tool calls
  or mid-turn failures look truncated) on each relevant thread.
- Record **verbatim `link`** values for every thread cited in the report.
- Compare the thread's final stated outcome against the worktree's actual `HEAD`
  SHA and uncommitted status—crashed or interrupted turns often leave valuable
  uncommitted or unpushed work behind.

---

## 4. Test & Experiment Raw-Artifact Verification

| Area | What to Verify Directly | Red Flags |
| --- | --- | --- |
| **Tests & builds** | Re-run unit, integration, typecheck, and dry-run commands in target worktree | Skipped suites, mocked-only passes presented as live, weakened assertions (`or True`, loosened tolerances) |
| **Experiment runners** | Inspect raw `.json` / `.jsonl` / spend ledgers vs. script logic and markdown summaries | Hardcoded table numbers, missing spend accounting, model ID mismatch |
| **Benchmarks & evals** | Inspect generated fixtures + verifier code + null-model ablation outputs | Synthetic phrasing matching regex rules, post-processed scores reported without raw scores, regex prose oracles |
| **Docs vs. code** | Compare `STATUS` / `README` / PR descriptions against `git diff --name-only` | Stale commit SHAs, deleted files still cited, `"Met"` without command output |

---

## 5. Disposition Table Template

```markdown
| Item (Branch / PR / Worktree / Artifact) | Head SHA | Thread | Verified Checks | Disposition | Rationale & Next Action |
| --- | --- | --- | --- | --- | --- |
| `feat/example` (PR #12) | `abc1234` | <thread link> | `42/42` unit tests | **Keep / Fix** | 1 contract bug at `src/a.py:45`; small fix |
| `exp/old-spike` (no PR) | `def5678` | <thread link> | fails dry-run | **Park / Discard** | Unique helper in `scripts/x.py`; extract before drop |
```
