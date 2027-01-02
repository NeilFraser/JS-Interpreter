#!/usr/bin/env sh
set -eu

# Directory containing this script (tests/).
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
TARGET_DIR="$SCRIPT_DIR/test262-es5-tests"
REPO_URL="https://github.com/tc39/test262.git"
BRANCH="es5-tests"

# Pinned commit SHA on the es5-tests branch for reproducible runs.
PINNED_COMMIT="7da91bceb9ce7613f87db47ddd1292a2dda58b42"

if [ -d "$TARGET_DIR/.git" ]; then
  echo "test262-es5-tests already exists at $TARGET_DIR"
  git -C "$TARGET_DIR" rev-parse HEAD
  exit 0
fi

if [ -n "$PINNED_COMMIT" ]; then
  echo "Cloning tc39/test262 ($BRANCH @ $PINNED_COMMIT)..."
  git init "$TARGET_DIR"
  git -C "$TARGET_DIR" remote add origin "$REPO_URL"
  git -C "$TARGET_DIR" fetch --depth 1 origin "$PINNED_COMMIT"
  git -C "$TARGET_DIR" checkout --detach FETCH_HEAD
else
  echo "Cloning tc39/test262 ($BRANCH)..."
  git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$TARGET_DIR"
fi

echo "Fetched commit:"
git -C "$TARGET_DIR" rev-parse HEAD
