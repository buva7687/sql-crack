#!/usr/bin/env node
'use strict';

/**
 * Cross-platform PostToolUse hook for Claude Code.
 * Runs a fast TypeScript check only when a .ts file was edited or written.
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
const tscBin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
const cmd = fs.existsSync(tscBin) ? tscBin : 'npx';
const args = fs.existsSync(tscBin)
    ? ['--noEmit', '-p', 'tsconfig.json']
    : ['tsc', '--noEmit', '-p', 'tsconfig.json'];

const result = spawnSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
});

const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
if (output) {
    const lines = output.split(/\r?\n/).slice(0, 20);
    process.stdout.write(lines.join('\n') + '\n');
}
process.exit(result.status ?? 0);
