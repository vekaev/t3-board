#!/bin/zsh
# Publishes a release of the Mac app that every installed release copy updates to (see Updater in T3Board.swift).
#
#   mac/release.sh 0.2.0 notes.md            bump package.json, build a universal app with the update keys, zip and
#                                            sign it, check it for personal data, commit + tag, and publish
#                                            T3-Board.zip + .sig as a release of this (public) repo
#   mac/release.sh 0.2.0 --local <dir>       test only: build, zip and sign into <dir> (with version.txt and notes.md),
#                                            for an app run with T3_BOARD_APP_UPDATE_DIR=<dir>; no git, no GitHub
#
# Release notes are written by hand ("- " lines); commit subjects are never published. The signing key is in the
# login keychain (swift mac/sign.swift public makes it the first time; back it up, see mac/sign.swift).
set -euo pipefail
ROOT=${0:A:h:h}
cd "$ROOT"
REPO="vekaev/t3-board"

VERSION=${1:-}
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Usage: mac/release.sh 0.2.0 notes.md | --local <dir>"; exit 1; }
LOCAL=""; NOTES_FILE=""
if [[ ${2:-} == --local ]]; then LOCAL=${3:?--local needs a folder}; else NOTES_FILE=${2:?Write the release notes by hand: mac/release.sh $VERSION notes.md}; fi
TAG="v$VERSION"

if [[ -z $LOCAL ]]; then
  [[ -z $(git status --porcelain) ]] || { echo "Commit or stash your changes first."; exit 1; }
  [[ $(git branch --show-current) == main ]] || { echo "Release from main."; exit 1; }
  git rev-parse -q --verify "refs/tags/$TAG" > /dev/null && { echo "$TAG already exists."; exit 1; }
  gh auth status > /dev/null 2>&1 || { echo "Sign in to GitHub first: gh auth login"; exit 1; }
  CURRENT=$(node -p "require('./package.json').version")
  node -e "const [a,b]=process.argv.slice(1).map(v=>v.split('.').map(Number));process.exit(a[0]>b[0]||a[0]==b[0]&&(a[1]>b[1]||a[1]==b[1]&&a[2]>b[2])?0:1)" "$VERSION" "$CURRENT" \
    || { echo "$VERSION is not newer than $CURRENT."; exit 1; }
fi

KEY=$(swift mac/sign.swift public)
T3_BOARD_VERSION=$VERSION T3_BOARD_BUILD=$(( $(git rev-list --count HEAD) + 1 )) T3_BOARD_UPDATE_REPO=$REPO T3_BOARD_UPDATE_KEY=$KEY \
  mac/build.sh --zip
ZIP=mac/build/T3-Board.zip
swift mac/sign.swift sign "$ZIP" > "$ZIP.sig"

# Nothing leaves this Mac with personal details or secret-shaped text in it.
CHECK=$(mktemp -d); trap 'rm -rf "$CHECK"' EXIT
ditto -x -k "$ZIP" "$CHECK"
# The publisher's own details to look for (a regex) live outside the repo, in ~/.config/t3-board/personal-patterns;
# without it only the secret check runs.
PERSONAL=$(cat "$HOME/.config/t3-board/personal-patterns" 2>/dev/null || true)
SECRET='sk-[A-Za-z0-9_-]{30,}|github_pat_[A-Za-z0-9_]{20,}|lin_api_[A-Za-z0-9]{30,}|xox[bpars]-[A-Za-z0-9-]{20,}|AKIA[A-Z0-9]{16}|BEGIN [A-Z ]*PRIVATE KEY'
if [[ -n $PERSONAL ]] && grep -rIl -i -E "$PERSONAL" "$CHECK"; then echo "Personal details in the build (files above); nothing published."; exit 1; fi
if grep -rIl -E "$SECRET" "$CHECK" | grep -q .; then echo "Something like a secret in the build; nothing published."; exit 1; fi
if [[ -n $PERSONAL && -n $NOTES_FILE ]] && grep -i -E "$PERSONAL" "$NOTES_FILE"; then echo "Personal details in the notes; nothing published."; exit 1; fi

if [[ -n $LOCAL ]]; then
  mkdir -p "$LOCAL"
  cp "$ZIP" "$ZIP.sig" "$LOCAL/"
  echo "$VERSION" > "$LOCAL/version.txt"
  echo "- Local test build $VERSION" > "$LOCAL/notes.md"
  echo "Built $VERSION into $LOCAL"
  exit 0
fi

node -e "const f='package.json',p=require('./'+f);p.version=process.argv[1];require('fs').writeFileSync(f,JSON.stringify(p,null,2)+'\n')" "$VERSION"
git add package.json
git commit -q -m "Release $VERSION"
dev/privacy-check || { git reset -q --hard HEAD~1; echo "Personal details in the repo; nothing published."; exit 1; }
git push -q origin main || { git reset -q --hard HEAD~1; echo "Could not push main; nothing published."; exit 1; }
git tag "$TAG"
git push -q origin "$TAG"
gh release create "$TAG" "$ZIP" "$ZIP.sig" --repo "$REPO" --target main --latest --title "T3 Board $VERSION" --notes-file "$NOTES_FILE"
echo "Released $VERSION on $REPO. Installed release copies offer it within six hours, or now: T3 Board → Check for Updates…"
