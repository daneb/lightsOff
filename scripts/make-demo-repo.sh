#!/usr/bin/env bash
# Creates a tiny, green-baseline Node library the factory can work on offline.
set -euo pipefail
DEST="${1:-$(cd "$(dirname "$0")/.." && pwd)/examples/demo-repo}"
rm -rf "$DEST"
mkdir -p "$DEST/src" "$DEST/test"
cd "$DEST"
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
git init -q -b main
git -c user.name=demo -c user.email=demo@localhost add -A
git -c user.name=demo -c user.email=demo@localhost -c commit.gpgsign=false commit -q -m "textkit: initial commit"
echo "demo repo ready at $DEST"
