#!/bin/bash
# Real-git integration check for the remix command sequence (lib/remix.ts).
#
# The unit tests exercise remix.ts with a FAKE exec; this script runs the REAL
# commands the module would run — clone → branch → import → commit → upstream
# update → clean merge, then a second run for the CONFLICT path — against a
# throwaway repo, proving the git mechanics (2.23-compatible: no `init -b`, no
# `switch`).
#
# Run: bash scripts/harness/remix-git-check.sh
set -u

ROOT=$(mktemp -d /tmp/chatoss-remix-check.XXXXXX)
UPSTREAM="$ROOT/upstream"
CLONE="$ROOT/workspace"
FAKE_APP="$ROOT/installed-app"
PASS=0
FAIL=0

say() { printf '\n== %s\n' "$1"; }
ok() { PASS=$((PASS+1)); printf '  ✓ %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  ✗ %s\n' "$1"; }

check() { # check <exit-code> <label>
  if [ "$1" -eq 0 ]; then ok "$2"; else bad "$2"; fi
}

# ── 1. A fake "upstream" app repo ────────────────────────────────────────────
say "upstream repo: v1.0.0 app"
mkdir -p "$UPSTREAM"
cd "$UPSTREAM"
git init -q .
# Pin the branch name the `upstream/master` refs below assume: git >= 2.28 honors
# init.defaultBranch (often `main`), git 2.23 ignores it; symbolic-ref works on both.
git symbolic-ref HEAD refs/heads/master
git config user.email t@example.com
git config user.name Tester
cat > app.json <<'JSON'
{ "id": "com.test.remixcheck", "name": "Check", "version": "1.0.0", "description": "d", "entry": "index.html" }
JSON
echo '<h1>v1.0.0</h1>' > index.html
echo 'body{}' > style.css
echo 'README upstream' > README.md
git add -A
git commit -qm "v1.0.0"
UPSTREAM_HEAD=$(git rev-parse HEAD)
ok "upstream created ($UPSTREAM_HEAD)"

# ── 2. The "installed .aip" files (identical for the clean path) ─────────────
say "clone + remix branch + import"
mkdir -p "$FAKE_APP"
cp app.json index.html style.css "$FAKE_APP/"
git clone -q --origin upstream "$UPSTREAM" "$CLONE"
check $? "git clone --origin upstream"
[ "$(cd "$CLONE" && git remote get-url upstream)" = "$UPSTREAM" ] && ok "upstream remote points at the repo" || bad "upstream remote"
cd "$CLONE"
git checkout -q -b chatoss/remix
check $? "git checkout -b chatoss/remix"
[ "$(git rev-parse --abbrev-ref HEAD)" = "chatoss/remix" ] && ok "on the remix branch" || bad "branch name"
cp "$FAKE_APP"/app.json "$FAKE_APP"/index.html "$FAKE_APP"/style.css .
if [ -z "$(git status --porcelain)" ]; then
  ok "same-version import stages nothing (no empty commit path)"
else
  git add -A && git commit -qm "Import Check v1.0.0 as the remix base"
  ok "differing import committed"
fi

# ── 3. A remix edit ──────────────────────────────────────────────────────────
say "remix edit + upstream update + clean merge"
echo '<h1>v1.0.0 — my remix</h1>' > index.html
git add -A
git commit -qm "Remix: my change"
check $? "remix commit"

cd "$UPSTREAM"
cat > app.json <<'JSON'
{ "id": "com.test.remixcheck", "name": "Check", "version": "1.1.0", "description": "d", "entry": "index.html" }
JSON
echo 'h1{color:red}' >> style.css
git add -A
git commit -qm "v1.1.0"
V11=$(git rev-parse HEAD)
ok "upstream advanced to v1.1.0 ($V11)"

cd "$CLONE"
git fetch -q upstream --prune
check $? "git fetch upstream --prune"
BEHIND=$(git rev-list --count HEAD..upstream/master)
[ "$BEHIND" -gt 0 ] && ok "behind count = $BEHIND (would trigger a merge)" || bad "behind count"
git merge -q --no-ff upstream/master -m "Merge upstream master into the remix"
check $? "git merge --no-ff (clean)"
grep -q "my remix" index.html && ok "remix edit kept after merge" || bad "remix edit lost"
grep -q "color:red" style.css && ok "upstream change arrived" || bad "upstream change missing"
grep -q '"version": "1.1.0"' app.json && ok "merged app.json is v1.1.0" || bad "merged app.json"

# ── 4. The conflict path ─────────────────────────────────────────────────────
say "conflict path: both sides change the same line"
echo '<h1>remix line</h1>' > index.html
git add -A && git commit -qm "Remix: edit the same line"
cd "$UPSTREAM"
echo '<h1>upstream line</h1>' > index.html
git add -A && git commit -qm "v1.2.0 touches the same line"
cd "$CLONE"
git fetch -q upstream --prune
git merge --no-ff upstream/master -m "Merge upstream" >/dev/null 2>&1
[ $? -ne 0 ] && ok "conflicting merge exits non-zero" || bad "merge should have conflicted"
CONFLICTS=$(git diff --name-only --diff-filter=U | tr '\n' ' ')
[ "$CONFLICTS" = "index.html " ] && ok "conflicted file list = index.html" || bad "conflicts: $CONFLICTS"
grep -q '<<<<<<<' index.html && ok "conflict markers are present for the agent to resolve" || bad "no markers"
# The agent resolves: combine both sides, stage, finish the merge commit.
cat > index.html <<'HTML'
<h1>upstream line</h1>
<h1>remix line</h1>
HTML
git add index.html
git commit -q --no-edit
check $? "resolve + git commit --no-edit finishes the merge"
[ -z "$(git diff --name-only --diff-filter=U)" ] && ok "no unmerged paths remain" || bad "unmerged paths remain"

# ── 5. Status/porcelain parsing shapes ───────────────────────────────────────
say "porcelain shapes the parser must handle"
echo " M index.html" | sed -E 's/^ (.{2}) //' >/dev/null
MOD=$(git status --porcelain | head -1)
[ -z "$MOD" ] && ok "clean tree prints nothing" || bad "expected clean, got: $MOD"
echo x >> README.md
UNTRACKED_SHAPE=$(git status --porcelain | head -1)
case "$UNTRACKED_SHAPE" in
  ' M README.md') ok "porcelain ' M path' shape (fixed columns, no leading trim)" ;;
  *) bad "porcelain shape changed: '$UNTRACKED_SHAPE'" ;;
esac

# ── 6. Push to a bare "fork" remote (the PR path's push step) ────────────────
say "push to a fork remote (the PR push step)"
BARE="$ROOT/fork.git"
git init -q --bare "$BARE"
cd "$CLONE"
git remote add chatoss-fork "$BARE"
git push -q --set-upstream chatoss-fork chatoss/remix
check $? "git push --set-upstream chatoss-fork chatoss/remix"
cd "$BARE"
[ "$(git rev-parse refs/heads/chatoss/remix | cut -c1-7)" = "$(cd "$CLONE" && git rev-parse HEAD | cut -c1-7)" ] \
  && ok "fork has the exact remix head" || bad "fork head mismatch"

say "result: $PASS passed, $FAIL failed  ($ROOT)"
rm -rf "$ROOT"
[ "$FAIL" -eq 0 ]
