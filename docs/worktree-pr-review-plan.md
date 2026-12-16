# Worktree PR Review — Feature Plan (NOT yet built)

Goal: make the worktree experience feel like working with branches — but
**worktrees are branches of the parent branch** instead of branches of main.
A dedicated "Worktrees" management page (reached from the top-left "Open
folder…" menu) lets you browse projects → branches → worktrees, open a
worktree "PR" card, read its description + diffs, and approve / request
changes / merge — exactly like GitHub branch PRs, but for worktrees.

---

## 1. Entry point

Under the top-left **Open folder…** menu, add a **Worktrees** option.
Clicking it opens a full-page Worktrees view (replaces the editor pane,
same surface the Code section uses), leaving the chat dock intact.

## 2. Navigation hierarchy

```
Projects   →   Branches   →   Worktrees   →   Worktree PR card
```

- **Projects:** list of recently-opened git projects (reuse the recent
  -projects list already maintained by the session). Each project is a
  folder you can click into.
- **Branches:** for the selected project, list all branches
  (`git for-each-ref refs/heads`). Click a branch to see its worktrees.
- **Worktrees:** for the selected branch, list the worktrees checked out
  on it (from `git worktree list --porcelain`, filtered by branch). Each
  worktree row shows: folder name, last commit, dirty/clean status,
  "created by ChatOSS chat <id>" if known, and an **Open chat** button.

## 3. The Worktree PR card

Clicking a worktree opens a card with:

- **Title + description** — pulled from the worktree chat's first user
  message (the "intent") or an editable description field stored on the
  conversation. Default: the worktree branch name + chat title.
- **Diff** — `git diff <parent-branch>...<worktree-branch>` rendered in a
  read-only diff view (reuse the existing diff component from the editor /
  the edit-approval flow). Collapsible by file.
- **Status badges** — clean / dirty / ahead-of-parent / behind-parent.
- **Actions:**
  - **Approve** → enables Merge.
  - **Request changes** → opens a comment box; comment is attached to the
    worktree card (stored on the conversation as a review comment).
  - **Comment** → leave a review comment without approving/rejecting.
  - **Merge** (only after Approve) → `git merge --ff-only
    <worktree-branch>` into the parent branch, then offer to close the
    worktree (`git worktree remove`). If the merge isn't fast-forward, show
    the conflicts and offer "merge anyway (--no-ff)" / "rebase worktree onto
    parent".
  - **Close worktree** → `git worktree remove` + optionally delete the
    branch (`git branch -d`). Confirms if dirty.

## 4. Data model changes

`CodeConversation` gains:
```ts
worktreeReview?: {
  description: string;           // the PR body
  status: 'open' | 'approved' | 'changes-requested' | 'merged' | 'closed';
  comments: { author: 'user' | 'agent'; body: string; at: string }[];
  approvedAt?: string;
  mergedAt?: string;
  parentBranch: string;          // the branch this worktree was branched from
};
```

The Worktrees page reads this from the conversation store keyed by
worktree path / branch.

## 5. How a worktree PR is "pushed" to the screen

Two triggers:
1. **Agent-initiated:** when the agent finishes a unit of work in a
   worktree, it calls a new `request_worktree_review` tool (or the user
   clicks "Request review" in the worktree chat). This sets
   `worktreeReview.status = 'open'` and surfaces the card in the Worktrees
   page with a badge.
2. **User-initiated:** the user opens the Worktrees page anytime and
   clicks into any worktree — the diff + status always reflect the live
   worktree state (`git diff` is computed on demand, not stored).

## 6. Merge flow (the important part)

"Merge the worktree into the branch" = merge the worktree's branch into its
**parent branch**. Concretely, against the **main checkout** (not the
worktree, since the worktree is the feature branch):
```
git -C <main-checkout> merge --ff-only <worktree-branch>
```
If fast-forward isn't possible (parent moved), offer:
- **Rebase worktree onto parent** — `git -C <worktree> rebase <parent-branch>`
  then re-offer merge.
- **Merge commit** — `git merge --no-ff <worktree-branch>` (creates a merge
  commit on the parent).

After a successful merge, the Worktree PR card flips to `merged`, and the
user is offered **Close worktree** (removes the worktree folder, optionally
deletes the now-merged branch).

## 7. Why this fixes the worktree confusion

- **One place to see all worktrees** — no more "orphaned worktree folder I
  can't find" (current bug). The Worktrees page lists every
  `git worktree list` entry across every project.
- **Clear parent→worktree relationship** — the Projects → Branches →
  Worktrees drilldown makes it obvious that a worktree is "a branch of a
  branch," not a mysterious second folder.
- **Review-before-merge** — you approve diffs before they touch the parent
  branch, so worktree work never silently lands on main.
- **Agent can self-serve** — the agent creates/closes worktrees today via
  run_command; with the review tool it can also request review, completing
  the loop: agent creates worktree → works → requests review → user
  approves → merges → closes.

## 8. Build order (when we build this)

1. Rust: add `git_worktree_list` (already exists but unused) + a
   `git_merge_branch` command (ff-only + no-ff + rebase) confined to the
   main checkout. Surface `git_worktree_list` in the TS bindings.
2. Data model: add `worktreeReview` to `CodeConversation` + the review
   comment storage.
3. Worktrees page: Projects → Branches → Worktrees drilldown, reading
   `git worktree list` + `git for-each-ref`. Add it as a route under the
   "Open folder…" menu.
4. Worktree PR card: description + live `git diff` + Approve / Request
   changes / Comment / Merge / Close actions.
5. Agent tool: `request_worktree_review` so the agent can push a card to
   the screen when its work is ready.
6. Polish: badges on the Worktrees menu item when a review is pending;
   "open this worktree's chat" link from the card.

## 9. Open questions for you

- Should **Approve** be a single-click, or require a typed summary like
  GitHub's review? (Single-click is faster; typed summary is more
  deliberate.)
- Should merging auto-close the worktree, or always ask? (Auto-close is
  tidier; ask is safer if the user wants to keep iterating.)
- Do you want the Worktrees page to also show **non-ChatOSS worktrees**
  (manually-created `git worktree add` folders), or only the ones ChatOSS
  created? (Showing all is more complete; filtering to ChatOSS-created is
  less noisy.)