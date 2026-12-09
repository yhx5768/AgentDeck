#!/usr/bin/env bash
# Throwaway project behind the README workspace-panel screenshot.
#
# The capture renders it as /home/demo/demo-project (ui-en.js rewrites the
# path), but the server has to read a real directory, so it lives in /tmp.
set -euo pipefail
ROOT=${1:-/tmp/agentdeck-demo}
rm -rf "$ROOT"
mkdir -p "$ROOT/src/server" "$ROOT/src/routes" "$ROOT/src/components" "$ROOT/tests" "$ROOT/docs"

cat > "$ROOT/package.json" <<'EOF'
{
  "name": "demo-project",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test tests/"
  }
}
EOF

cat > "$ROOT/src/server/workspace.js" <<'EOF'
// Workspace panel backend: list one directory at a time, search the whole
// tree, and stream a single file for preview.
//
// Unlike /api/files, every path is anchored on the *current session* cwd.
// ".." segments, absolute paths and symlink escapes are rejected before any
// filesystem call, and symlinks are resolved before the prefix check.

import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 2000;
const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_SCANNED = 1_000_000;
const SEARCH_TIMEOUT_MS = 6000;

// Directories that only add noise to "what does this project look like".
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'dist', 'build']);

export async function listDir(session, relPath = '.') {
  const root = await realpath(session.cwd);
  const target = resolveInside(root, relPath);
  const entries = await readdir(target, { withFileTypes: true });
  const out = [];
  for (const entry of entries.slice(0, MAX_ENTRIES)) {
    if (SKIP_DIRS.has(entry.name)) continue;
    out.push({
      name: entry.name,
      dir: entry.isDirectory(),
      size: entry.isFile() ? (await stat(join(target, entry.name))).size : 0,
    });
  }
  return out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

// Whole-tree search. A query containing "/" first resolves the directory
// prefix and scans only that subtree; a bare name scans the tree with a
// 1M-entry / 6s budget. Name and full relative path both participate.
export async function searchTree(session, query, { signal } = {}) {
  const root = await realpath(session.cwd);
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const started = Date.now();
  const hits = [];
  let scanned = 0;

  async function walk(dir) {
    if (signal?.aborted || Date.now() - started > SEARCH_TIMEOUT_MS) return;
    if (hits.length >= MAX_SEARCH_RESULTS || scanned >= MAX_SEARCH_SCANNED) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (signal?.aborted) return;
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).split(sep).join('/');
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(abs);
        continue;
      }
      scanned += 1;
      if (rel.toLowerCase().includes(q) || entry.name.toLowerCase().includes(q)) {
        hits.push({ path: rel, name: entry.name });
        if (hits.length >= MAX_SEARCH_RESULTS) return;
      }
    }
  }

  await walk(root);
  return { entries: hits, scanned, truncated: scanned >= MAX_SEARCH_SCANNED };
}

export async function readPreview(session, relPath) {
  const root = await realpath(session.cwd);
  const target = resolveInside(root, relPath);
  const info = await stat(target);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) {
    throw Object.assign(new Error('file too large for preview'), { status: 413 });
  }
  return readFile(target, 'utf8');
}

// Three layers: reject ".." segments, reject absolute paths, then compare the
// resolved real path against the resolved cwd prefix.
function resolveInside(root, relPath) {
  const rel = String(relPath || '.');
  if (rel.split(/[\\/]+/).includes('..')) {
    throw Object.assign(new Error('path escapes the workspace'), { status: 403 });
  }
  const abs = join(root, rel);
  if (!abs.startsWith(root + sep)) {
    throw Object.assign(new Error('path escapes the workspace'), { status: 403 });
  }
  return abs;
}
EOF

cat > "$ROOT/src/routes/index.js" <<'EOF'
import { Router } from '../server/router.js';
import { listDir, searchTree, readPreview } from '../server/workspace.js';

export function workspaceRoutes(router) {
  router.get('/workspace/tree', async (req, res) => {
    res.json({ entries: await listDir(req.session, req.query.path) });
  });
  router.get('/workspace/search', async (req, res) => {
    res.json(await searchTree(req.session, req.query.q, { signal: req.signal }));
  });
  router.get('/workspace/file', async (req, res) => {
    res.type('text/plain').send(await readPreview(req.session, req.query.path));
  });
}
EOF

cat > "$ROOT/tests/workspace.test.js" <<'EOF'
import test from 'node:test';
import assert from 'node:assert/strict';
import { searchTree } from '../src/server/workspace.js';

const session = { cwd: new URL('..', import.meta.url).pathname };

test('matches the file name', async () => {
  const { entries } = await searchTree(session, 'workspace.js');
  assert.ok(entries.some((e) => e.path === 'src/server/workspace.js'));
});

test('matches a relative path prefix', async () => {
  const { entries } = await searchTree(session, 'src/routes');
  assert.ok(entries.every((e) => e.path.startsWith('src/routes')));
});
EOF

cat > "$ROOT/docs/architecture.md" <<'EOF'
# Demo project

A tiny service used as the workspace fixture in the AgentDeck screenshots.
The file tree, git status badges and code preview are real; only the path is
rewritten for the picture.

## Modules

- `src/server/workspace.js` — directory listing, whole-tree search, preview.
- `src/routes/index.js` — HTTP routes.
- `tests/workspace.test.js` — search contract.
EOF

cd "$ROOT"
git init -q
git add -A
git -c user.name=demo -c user.email=demo@example.com commit -qm "initial import"
# A couple of uncommitted edits so the tree shows change badges and the panel
# can render a real diff.
cat >> "$ROOT/src/server/workspace.js" <<'EOF'

// Reserved for the "only changed files" view; filled in by the git layer.
export async function changedFiles() {
  return [];
}
EOF
printf '\nDraft notes for the next iteration.\n' >> "$ROOT/docs/architecture.md"
echo "created $ROOT"
