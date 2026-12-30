#!/usr/bin/env node
'use strict';

/**
 * Cross-platform PostToolUse hook for Claude Code.
 * Runs a fast TypeScript check only when a .ts file was edited or written.
 *
 * Errors go to stderr with exit code 2, the only combination Claude Code passes
 * back to the agent after a tool call.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function readEditedPath() {
    try {
        const raw = fs.readFileSync(0, 'utf8').trim();
        if (!raw) { return null; }
        const payload = JSON.parse(raw);
        return payload?.tool_input?.file_path || payload?.tool_input?.path || null;
    } catch {
        return null;
    }
}

const editedPath = readEditedPath();
if (editedPath && !editedPath.endsWith('.ts')) {
    process.exit(0);
}

const root = path.resolve(__dirname, '..');
// Resolve symlinks on both sides so that aliased paths still map into the repo.
function realPath(file) {
    try { return fs.realpathSync(file); } catch { return file; }
}
const editedFromRoot = editedPath ? path.relative(realPath(root), realPath(path.resolve(root, editedPath))) : '';
const project = editedFromRoot.split(path.sep)[0] === 'tests' ? 'tsconfig.tests.json' : 'tsconfig.json';
const tscBin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
const cmd = fs.existsSync(tscBin) ? tscBin : 'npx';
const args = fs.existsSync(tscBin)
    ? ['--noEmit', '-p', project]
    : ['tsc', '--noEmit', '-p', project];

// .cmd files need a shell on Windows, where the path may contain spaces.
const useShell = process.platform === 'win32';
const result = spawnSync(useShell ? `"${cmd}"` : cmd, args, {
    cwd: root,
    encoding: 'utf8',
    shell: useShell,
});

if (result.status === 0) {
    process.exit(0);
}
const output = `${result.stdout || ''}${result.stderr || ''}${result.error?.message || ''}`.trim();
if (output) {
    const lines = output.split(/\r?\n/).slice(0, 20);
    process.stderr.write(lines.join('\n') + '\n');
}
// A missing or broken compiler is not a type error, so do not block on it.
process.exit(/error TS\d+/.test(output) ? 2 : 1);
