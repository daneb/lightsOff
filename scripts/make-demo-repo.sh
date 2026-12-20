#!/usr/bin/env bash
# Creates a tiny, green-baseline library the factory can work on offline.
#   make-demo-repo.sh [dest] [kind]
#   kind: node (default), npm-deps (npm + package-lock + a local dependency), bun (the same with bun.lock), rust (Cargo crate)
set -euo pipefail
DEST="${1:-$(cd "$(dirname "$0")/.." && pwd)/examples/demo-repo}"
KIND="${2:-node}"
MARKER=".textkit-demo"

# Only ever replace a folder this script created.
if [ -e "$DEST" ]; then
  # (older demo repos have no marker but say so in their README)
  if [ ! -f "$DEST/$MARKER" ] && ! grep -qs "lightsOff dark factory" "$DEST/README.md"; then
    echo "refusing to replace $DEST: it exists and wasn't created by this script" >&2
    exit 1
  fi
  rm -rf "$DEST"
fi
mkdir -p "$DEST"
cd "$DEST"
touch "$MARKER"

commit() {
  git init -q -b main
  git -c user.name=demo -c user.email=demo@localhost add -A
  git -c user.name=demo -c user.email=demo@localhost -c commit.gpgsign=false commit -q -m "textkit: initial commit"
  echo "demo repo ($KIND) ready at $DEST"
}

if [ "$KIND" = "rust" ]; then
  # No .gitignore and no Cargo.lock on purpose: the factory must keep target/ and the generated
  # lockfile out of agent diffs by itself.
  mkdir -p src tests
  cat > Cargo.toml <<'EOF'
[package]
name = "textkit"
version = "0.1.0"
edition = "2021"

[dependencies]
EOF
  cat > src/lib.rs <<'EOF'
//! Small string utilities. Demo target for the lightsOff dark factory.

/// Upper-case the first character of a string.
pub fn capitalize(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}
EOF
  cat > tests/capitalize.rs <<'EOF'
use textkit::capitalize;

#[test]
fn capitalizes_the_first_letter() {
    assert_eq!(capitalize("hello"), "Hello");
}
EOF
  echo "# textkit (Rust)" > README.md
  commit
  exit 0
fi

mkdir -p src test
cat > package.json <<'EOF'
{
  "name": "textkit",
  "version": "1.0.0",
  "type": "module",
  "main": "src/index.js",
  "scripts": { "test": "node --test" }
}
EOF
cat > src/capitalize.js <<'EOF'
/**
 * Upper-case the first character of a string.
 * @param {string} text
 */
export function capitalize(text) {
  if (typeof text !== 'string') throw new TypeError('capitalize expects a string');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
EOF
cat > src/index.js <<'EOF'
export { capitalize } from './capitalize.js';
EOF
cat > test/capitalize.test.js <<'EOF'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capitalize } from '../src/index.js';

test('capitalizes the first letter', () => {
  assert.equal(capitalize('hello'), 'Hello');
});
EOF
cat > README.md <<'EOF'
# textkit
Small string utilities. Demo target for the lightsOff dark factory.
EOF

if [ "$KIND" = "npm-deps" ] || [ "$KIND" = "bun" ]; then
  # A real `npm ci` path: a committed package-lock and a local (file:) dependency, so it works
  # offline. The tests import the dependency, so the baseline is only green if install ran.
  mkdir -p vendor/helper
  cat > vendor/helper/package.json <<'EOF'
{ "name": "textkit-helper", "version": "1.0.0", "type": "module", "main": "index.js" }
EOF
  cat > vendor/helper/index.js <<'EOF'
export const shout = (s) => `${s}!`;
EOF
  cat > package.json <<'EOF'
{
  "name": "textkit",
  "version": "1.0.0",
  "type": "module",
  "main": "src/index.js",
  "scripts": { "test": "node --test" },
  "devDependencies": { "textkit-helper": "file:vendor/helper" }
}
EOF
  cat > test/helper.test.js <<'EOF'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shout } from 'textkit-helper';

test('dev dependency is installed', () => {
  assert.equal(shout('hi'), 'hi!');
});
EOF
  if [ "$KIND" = "bun" ]; then
    bun install --ignore-scripts --silent >/dev/null
  else
    npm install --ignore-scripts --no-audit --no-fund --offline --silent >/dev/null
  fi
  rm -rf node_modules
fi
commit
