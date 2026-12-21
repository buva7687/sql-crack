#!/usr/bin/env node
'use strict';

/**
 * Launch an isolated VS Code instance (ephemeral --user-data-dir and
 * --extensions-dir), open a SQL file, switch between light and dark themes,
 * open SQL Flow and/or Workspace Dependencies, and capture PNG screenshots.
 *
 * Works from a clean clone using @vscode/test-electron (already in
 * devDependencies) and Electron's Chromium DevTools Protocol (with OS
 * screenshot fallback if CDP is unavailable).
 *
 * Usage:
 *   node scripts/drive-vscode.js [options]
 *   node scripts/drive-vscode.js --out ./screenshots --themes dark,light --views flow,workspace
 *   node scripts/drive-vscode.js --file examples/databricks-pipeline.sql --dialect Databricks
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_FILE = path.join(REPO_ROOT, 'examples', 'demo-showcase.sql');
const DEFAULT_OUT = path.join(os.tmpdir(), 'sql-crack-screenshots');

const THEME_ALIASES = {
    dark: 'Default Dark Modern',
    light: 'Default Light Modern',
    'dark+': 'Default Dark+',
    'light+': 'Default Light+',
    hc: 'Default High Contrast',
    'hc-light': 'Default High Contrast Light',
};

const VALID_VIEWS = new Set(['flow', 'workspace']);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MIN_PNG_BYTES = 33;

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buffer) {
    let crc = 0xffffffff;
    for (let i = 0; i < buffer.length; i++) {
        crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function validatePngBuffer(content, label = '<buffer>') {
    if (!Buffer.isBuffer(content) || content.length < MIN_PNG_BYTES) {
        throw new Error(`Captured screenshot is empty or truncated (${content ? content.length : 0} bytes): ${label}`);
    }
    if (!content.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        throw new Error(`Captured screenshot does not have a valid PNG signature: ${label}`);
    }

    let offset = PNG_SIGNATURE.length;
    let width = 0;
    let height = 0;
    let sawIhdr = false;
    let sawIdat = false;
    let sawIend = false;

    while (offset < content.length) {
        if (offset + 12 > content.length) {
            throw new Error(`Captured PNG has truncated chunk header at byte ${offset}: ${label}`);
        }
        const length = content.readUInt32BE(offset);
        const type = content.subarray(offset + 4, offset + 8).toString('ascii');
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        const crcEnd = dataEnd + 4;
        if (crcEnd > content.length) {
            throw new Error(`Captured PNG chunk "${type}" extends past EOF: ${label}`);
        }
        const expectedCrc = content.readUInt32BE(dataEnd);
        const actualCrc = crc32(content.subarray(offset + 4, dataEnd));
        if (expectedCrc !== actualCrc) {
            throw new Error(`Captured PNG chunk "${type}" failed CRC32 validation: ${label}`);
        }

        if (!sawIhdr) {
            if (type !== 'IHDR' || length !== 13) {
                throw new Error(`Captured PNG must start with a 13-byte IHDR chunk (got "${type}", ${length} bytes): ${label}`);
            }
            width = content.readUInt32BE(dataStart);
            height = content.readUInt32BE(dataStart + 4);
            const bitDepth = content[dataStart + 8];
            const colorType = content[dataStart + 9];
            const compression = content[dataStart + 10];
            const filter = content[dataStart + 11];
            const interlace = content[dataStart + 12];
            const validBitDepths = new Set([1, 2, 4, 8, 16]);
            const validColorTypes = new Set([0, 2, 3, 4, 6]);
            if (width <= 0 || height <= 0
                || !validBitDepths.has(bitDepth)
                || !validColorTypes.has(colorType)
                || compression !== 0
                || filter !== 0
                || (interlace !== 0 && interlace !== 1)) {
                throw new Error(`Captured PNG has invalid IHDR metadata (${width}x${height}): ${label}`);
            }
            sawIhdr = true;
        } else if (type === 'IDAT' && length > 0) {
            sawIdat = true;
        } else if (type === 'IEND') {
            if (length !== 0) {
                throw new Error(`Captured PNG has non-empty IEND chunk (${length} bytes): ${label}`);
            }
            sawIend = true;
            offset = crcEnd;
            break;
        }

        offset = crcEnd;
    }

    if (!sawIhdr || !sawIdat || !sawIend) {
        throw new Error(`Captured PNG is incomplete (IHDR=${sawIhdr}, IDAT=${sawIdat}, IEND=${sawIend}): ${label}`);
    }
    if (offset !== content.length) {
        throw new Error(`Captured PNG has ${content.length - offset} trailing bytes after IEND: ${label}`);
    }

    return { bytes: content.length, width, height };
}

function printUsage(stream = process.stdout) {
    stream.write(`Usage:
  node scripts/drive-vscode.js [options]

Options:
  --out <dir>              Output directory for PNG screenshots and manifest.json
                           (default: <tmpdir>/sql-crack-screenshots)
  --file <path>            SQL file to open (default: examples/demo-showcase.sql)
  --workspace <dir>        Workspace folder to open in VS Code
                           (default: directory containing --file)
  --themes <list>          Comma-separated themes or aliases: dark, light, dark+,
                           light+, hc, hc-light, or full VS Code theme name
                           (default: dark,light)
  --views <list>           Comma-separated views to capture: flow, workspace
                           (default: flow)
  --dialect <name>         Force sqlCrack.defaultDialect and disable auto-detect
  --wait <ms>              Settle delay after view/theme changes in ms (default: 2500)
  --vsix <path>            Test a packaged .vsix instead of the local repo checkout
  --version <ver>          VS Code version for @vscode/test-electron
                           (default: VSCODE_TEST_VERSION or "stable")
  --executable <path>      Existing VS Code binary path (default: VSCODE_TEST_EXECUTABLE)
  --cdp-port <port>        Explicit Chromium DevTools Protocol port (default: auto)
  --allow-desktop-capture  Allow fallback to OS full-desktop screenshot utilities
                           if CDP capture fails (disabled by default for privacy)
  --dry-run                Validate inputs and print the capture plan as JSON
  -h, --help               Show this help
`);
}

function resolveThemeName(raw) {
    const trimmed = String(raw || '').trim();
    const key = trimmed.toLowerCase();
    return THEME_ALIASES[key] || trimmed;
}

function slugify(value) {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'default';
}

function parseList(value) {
    return String(value || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
}

function parseArgs(argv, cwd = process.cwd()) {
    const options = {
        outDir: DEFAULT_OUT,
        file: DEFAULT_FILE,
        workspace: null,
        themes: ['dark', 'light'],
        views: ['flow'],
        dialect: null,
        waitMs: 2500,
        vsix: null,
        version: process.env.VSCODE_TEST_VERSION || 'stable',
        executable: process.env.VSCODE_TEST_EXECUTABLE || null,
        cdpPort: null,
        allowDesktopCapture: false,
        dryRun: false,
        help: false,
    };

    const nextValue = (index, flag) => {
        if (index + 1 >= argv.length) {
            throw new Error(`Missing value for ${flag}`);
        }
        return argv[index + 1];
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help') {
            options.help = true;
        } else if (arg === '--dry-run') {
            options.dryRun = true;
        } else if (arg === '--allow-desktop-capture') {
            options.allowDesktopCapture = true;
        } else if (arg === '--out') {
            options.outDir = path.resolve(cwd, nextValue(i++, arg));
        } else if (arg === '--file') {
            options.file = path.resolve(cwd, nextValue(i++, arg));
        } else if (arg === '--workspace') {
            options.workspace = path.resolve(cwd, nextValue(i++, arg));
        } else if (arg === '--themes') {
            options.themes = parseList(nextValue(i++, arg));
        } else if (arg === '--views') {
            options.views = parseList(nextValue(i++, arg)).map((view) => view.toLowerCase());
        } else if (arg === '--dialect') {
            options.dialect = nextValue(i++, arg).trim();
        } else if (arg === '--wait') {
            const parsed = Number(nextValue(i++, arg));
            if (!Number.isFinite(parsed) || parsed < 0) {
                throw new Error('--wait must be a non-negative number of milliseconds');
            }
            options.waitMs = Math.round(parsed);
        } else if (arg === '--vsix') {
            options.vsix = path.resolve(cwd, nextValue(i++, arg));
        } else if (arg === '--version') {
            options.version = nextValue(i++, arg).trim();
        } else if (arg === '--executable') {
            options.executable = path.resolve(cwd, nextValue(i++, arg));
        } else if (arg === '--cdp-port') {
            const parsed = Number(nextValue(i++, arg));
            if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
                throw new Error('--cdp-port must be an integer between 1 and 65535');
            }
            options.cdpPort = parsed;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    if (options.themes.length === 0) {
        throw new Error('--themes must specify at least one theme');
    }
    if (options.views.length === 0) {
        throw new Error('--views must specify at least one view (flow, workspace)');
    }
    for (const view of options.views) {
        if (!VALID_VIEWS.has(view)) {
            throw new Error(`Unsupported view "${view}". Expected one of: flow, workspace`);
        }
    }

    if (!options.workspace) {
        options.workspace = path.dirname(options.file);
    }

    return options;
}

function buildPlan(options) {
    const shots = [];
    for (const rawTheme of options.themes) {
        const themeName = resolveThemeName(rawTheme);
        const themeSlug = slugify(rawTheme);
        for (const view of options.views) {
            const filename = `${view}-${themeSlug}.png`;
            shots.push({
                view,
                theme: rawTheme,
                themeName,
                filename,
                outputPath: path.join(options.outDir, filename),
            });
        }
    }
    return {
        outDir: options.outDir,
        file: options.file,
        workspace: options.workspace,
        dialect: options.dialect,
        waitMs: options.waitMs,
        vsix: options.vsix,
        version: options.version,
        executable: options.executable,
        allowDesktopCapture: Boolean(options.allowDesktopCapture),
        shots,
    };
}

function validatePngFile(filePath) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`Screenshot file was not created: ${filePath}`);
    }
    const content = fs.readFileSync(filePath);
    try {
        return validatePngBuffer(content, filePath);
    } catch (err) {
        fs.rmSync(filePath, { force: true });
        throw err;
    }
}

function pickWorkbenchTarget(targets) {
    if (!Array.isArray(targets)) {
        return null;
    }
    return targets.find((target) =>
        target
        && target.type === 'page'
        && Boolean(target.webSocketDebuggerUrl)
        && typeof target.url === 'string'
        && target.url.includes('workbench')
    ) || null;
}

function allocateFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = typeof address === 'object' && address ? address.port : 0;
            server.close((closeErr) => {
                if (closeErr) {
                    reject(closeErr);
                } else {
                    resolve(port);
                }
            });
        });
    });
}

function buildDriverSource() {
    return `'use strict';
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpGetJson(url) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
                try { resolve(JSON.parse(body)); }
                catch (err) { reject(err); }
            });
        });
        req.on('error', reject);
        req.setTimeout(5000, () => req.destroy(new Error('Timed out fetching ' + url)));
    });
}

function cdpSend(wsUrl, method, params) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(wsUrl);
        const key = crypto.randomBytes(16).toString('base64');
        const req = http.request({
            hostname: parsed.hostname,
            port: parsed.port,
            path: parsed.pathname + parsed.search,
            headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Version': '13',
                'Sec-WebSocket-Key': key,
            },
        });

        let settled = false;
        const finish = (err, value) => {
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve(value);
        };

        const timer = setTimeout(() => {
            req.destroy();
            finish(new Error('CDP request timed out: ' + method));
        }, 15000);

        req.on('error', (err) => {
            clearTimeout(timer);
            finish(err);
        });

        req.on('upgrade', (_res, socket, head) => {
            let buffer = Buffer.from(head || Buffer.alloc(0));

            const sendTextFrame = (text) => {
                const payload = Buffer.from(text, 'utf8');
                const mask = crypto.randomBytes(4);
                let header;
                if (payload.length < 126) {
                    header = Buffer.from([0x81, 0x80 | payload.length]);
                } else if (payload.length < 65536) {
                    header = Buffer.alloc(4);
                    header[0] = 0x81;
                    header[1] = 0x80 | 126;
                    header.writeUInt16BE(payload.length, 2);
                } else {
                    header = Buffer.alloc(10);
                    header[0] = 0x81;
                    header[1] = 0x80 | 127;
                    header.writeBigUInt64BE(BigInt(payload.length), 2);
                }
                const masked = Buffer.alloc(payload.length);
                for (let i = 0; i < payload.length; i++) {
                    masked[i] = payload[i] ^ mask[i & 3];
                }
                socket.write(Buffer.concat([header, mask, masked]));
            };

            const parseFrames = () => {
                while (buffer.length >= 2) {
                    const opcode = buffer[0] & 0x0f;
                    const isMasked = (buffer[1] & 0x80) !== 0;
                    let length = buffer[1] & 0x7f;
                    let offset = 2;
                    if (length === 126) {
                        if (buffer.length < 4) return;
                        length = buffer.readUInt16BE(2);
                        offset = 4;
                    } else if (length === 127) {
                        if (buffer.length < 10) return;
                        length = Number(buffer.readBigUInt64BE(2));
                        offset = 10;
                    }
                    const maskBytes = isMasked ? 4 : 0;
                    if (buffer.length < offset + maskBytes + length) return;
                    const payload = Buffer.from(buffer.subarray(offset + maskBytes, offset + maskBytes + length));
                    if (isMasked) {
                        const maskKey = buffer.subarray(offset, offset + 4);
                        for (let i = 0; i < payload.length; i++) {
                            payload[i] ^= maskKey[i & 3];
                        }
                    }
                    buffer = buffer.subarray(offset + maskBytes + length);

                    if (opcode === 0x8) {
                        socket.end();
                        return;
                    }
                    if (opcode === 0x1) {
                        const message = JSON.parse(payload.toString('utf8'));
                        if (message.id === 1) {
                            clearTimeout(timer);
                            socket.end();
                            if (message.error) {
                                finish(new Error(message.error.message || 'CDP error'));
                            } else {
                                finish(null, message.result);
                            }
                            return;
                        }
                    }
                }
            };

            socket.on('data', (chunk) => {
                buffer = Buffer.concat([buffer, chunk]);
                parseFrames();
            });
            socket.on('error', (err) => {
                clearTimeout(timer);
                finish(err);
            });

            sendTextFrame(JSON.stringify({ id: 1, method, params: params || {} }));
        });

        req.end();
    });
}

function pickWorkbenchTarget(targets) {
    if (!Array.isArray(targets)) {
        return null;
    }
    return targets.find((target) =>
        target
        && target.type === 'page'
        && Boolean(target.webSocketDebuggerUrl)
        && typeof target.url === 'string'
        && target.url.includes('workbench')
    ) || null;
}

async function captureViaCdp(cdpPort, outputPath) {
    if (!cdpPort) return false;
    const targets = await httpGetJson('http://127.0.0.1:' + cdpPort + '/json');
    const target = pickWorkbenchTarget(targets);
    if (!target) {
        throw new Error('No VS Code workbench CDP page target found');
    }
    const result = await cdpSend(target.webSocketDebuggerUrl, 'Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
    });
    if (!result || !result.data) {
        throw new Error('CDP Page.captureScreenshot returned no image data');
    }
    fs.writeFileSync(outputPath, Buffer.from(result.data, 'base64'));
    return true;
}

function captureViaOs(outputPath) {
    if (process.platform === 'darwin') {
        execFileSync('screencapture', ['-x', outputPath], { stdio: 'ignore' });
        return 'screencapture';
    }
    if (process.platform === 'linux') {
        for (const [cmd, args] of [
            ['scrot', [outputPath]],
            ['import', ['-window', 'root', outputPath]],
            ['gnome-screenshot', ['-f', outputPath]],
        ]) {
            try {
                execFileSync(cmd, args, { stdio: 'ignore' });
                return cmd;
            } catch {
                // try next screenshot utility
            }
        }
        throw new Error('No Linux screenshot utility succeeded (tried scrot, import, gnome-screenshot)');
    }
    if (process.platform === 'win32') {
        const escaped = outputPath.replace(/'/g, "''");
        const script = [
            'Add-Type -AssemblyName System.Windows.Forms',
            'Add-Type -AssemblyName System.Drawing',
            '$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
            '$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height',
            '$g = [System.Drawing.Graphics]::FromImage($bmp)',
            '$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)',
            "$bmp.Save('" + escaped + "', [System.Drawing.Imaging.ImageFormat]::Png)",
        ].join('; ');
        execFileSync('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore' });
        return 'powershell';
    }
    throw new Error('Unsupported platform for OS screenshot fallback: ' + process.platform);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MIN_PNG_BYTES = 33;
const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buffer) {
    let crc = 0xffffffff;
    for (let i = 0; i < buffer.length; i++) {
        crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function validatePngFile(filePath) {
    if (!fs.existsSync(filePath)) {
        throw new Error('Screenshot file was not created: ' + filePath);
    }
    const content = fs.readFileSync(filePath);
    const fail = (message) => {
        fs.rmSync(filePath, { force: true });
        throw new Error(message + ': ' + filePath);
    };
    if (content.length < MIN_PNG_BYTES) {
        fail('Captured screenshot is empty or truncated (' + content.length + ' bytes)');
    }
    if (!content.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        fail('Captured screenshot does not have a valid PNG signature');
    }
    let offset = PNG_SIGNATURE.length;
    let width = 0;
    let height = 0;
    let sawIhdr = false;
    let sawIdat = false;
    let sawIend = false;
    while (offset < content.length) {
        if (offset + 12 > content.length) {
            fail('Captured PNG has truncated chunk header at byte ' + offset);
        }
        const length = content.readUInt32BE(offset);
        const type = content.subarray(offset + 4, offset + 8).toString('ascii');
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        const crcEnd = dataEnd + 4;
        if (crcEnd > content.length) {
            fail('Captured PNG chunk "' + type + '" extends past EOF');
        }
        const expectedCrc = content.readUInt32BE(dataEnd);
        const actualCrc = crc32(content.subarray(offset + 4, dataEnd));
        if (expectedCrc !== actualCrc) {
            fail('Captured PNG chunk "' + type + '" failed CRC32 validation');
        }
        if (!sawIhdr) {
            if (type !== 'IHDR' || length !== 13) {
                fail('Captured PNG must start with a 13-byte IHDR chunk (got "' + type + '", ' + length + ' bytes)');
            }
            width = content.readUInt32BE(dataStart);
            height = content.readUInt32BE(dataStart + 4);
            const bitDepth = content[dataStart + 8];
            const colorType = content[dataStart + 9];
            const compression = content[dataStart + 10];
            const filter = content[dataStart + 11];
            const interlace = content[dataStart + 12];
            if (width <= 0 || height <= 0
                || ![1, 2, 4, 8, 16].includes(bitDepth)
                || ![0, 2, 3, 4, 6].includes(colorType)
                || compression !== 0
                || filter !== 0
                || (interlace !== 0 && interlace !== 1)) {
                fail('Captured PNG has invalid IHDR metadata (' + width + 'x' + height + ')');
            }
            sawIhdr = true;
        } else if (type === 'IDAT' && length > 0) {
            sawIdat = true;
        } else if (type === 'IEND') {
            if (length !== 0) {
                fail('Captured PNG has non-empty IEND chunk (' + length + ' bytes)');
            }
            sawIend = true;
            offset = crcEnd;
            break;
        }
        offset = crcEnd;
    }
    if (!sawIhdr || !sawIdat || !sawIend) {
        fail('Captured PNG is incomplete (IHDR=' + sawIhdr + ', IDAT=' + sawIdat + ', IEND=' + sawIend + ')');
    }
    if (offset !== content.length) {
        fail('Captured PNG has ' + (content.length - offset) + ' trailing bytes after IEND');
    }
    return { bytes: content.length, width, height };
}

function buildReadinessExpression(view) {
    return \`(() => {
        const docs = [];
        const visit = (doc) => {
            if (!doc || docs.includes(doc)) return;
            docs.push(doc);
            for (const frame of Array.from(doc.querySelectorAll('iframe'))) {
                try {
                    if (frame.contentDocument) visit(frame.contentDocument);
                } catch {}
            }
        };
        visit(document);
        const view = \${JSON.stringify(view)};
        let summary = { matched: false, ready: false, action: null, nodeCount: 0, blockedBy: null };
        for (const doc of docs) {
            if (view === 'flow') {
                const overlay = doc.getElementById('sql-crack-first-run-overlay');
                if (overlay) {
                    const btn = overlay.querySelector('button');
                    if (btn) btn.click();
                    return { matched: true, ready: false, action: 'dismissed-onboarding', nodeCount: 0, blockedBy: 'first-run-overlay' };
                }
                const nodes = doc.querySelectorAll('svg g.nodes g.node').length;
                if (nodes > 0) {
                    return { matched: true, ready: true, action: null, nodeCount: nodes, blockedBy: null };
                }
                if (doc.getElementById('graph-container') || doc.getElementById('sql-crack-toolbar')) {
                    summary = { matched: true, ready: false, action: null, nodeCount: 0, blockedBy: 'rendering-flow' };
                }
            } else if (view === 'workspace') {
                const startBtn = doc.getElementById('manual-refresh-btn');
                if (startBtn) {
                    startBtn.click();
                    return { matched: true, ready: false, action: 'clicked-start-analysis', nodeCount: 0, blockedBy: 'manual-start' };
                }
                if (doc.querySelector('.loader-container')) {
                    return { matched: true, ready: false, action: null, nodeCount: 0, blockedBy: 'loading' };
                }
                // The graph is already mounted behind the first-run welcome screen.
                const overlay = doc.getElementById('graph-empty-overlay');
                if (overlay && overlay.getAttribute('aria-hidden') === 'false') {
                    const dismiss = overlay.querySelector('[data-graph-action="dismiss-welcome"]');
                    if (dismiss) dismiss.click();
                    return {
                        matched: true, ready: false, nodeCount: 0,
                        action: dismiss ? 'dismissed-workspace-welcome' : null,
                        blockedBy: 'graph-empty-overlay',
                    };
                }
                const nodes = doc.querySelectorAll('#graph-svg g.node, .lineage-graph-svg g.node').length;
                if (nodes > 0) {
                    return { matched: true, ready: true, action: null, nodeCount: nodes, blockedBy: null };
                }
                if (doc.getElementById('graph-svg') || doc.querySelector('.workspace-container')) {
                    summary = { matched: true, ready: false, action: null, nodeCount: 0, blockedBy: 'rendering-workspace' };
                }
            }
        }
        return summary;
    })()\`;
}

async function waitForRenderedVisualization(cdpPort, view, timeoutMs) {
    if (!cdpPort) return null;
    const deadline = Date.now() + timeoutMs;
    const expression = buildReadinessExpression(view);
    let lastState = { matched: false, ready: false, action: null, nodeCount: 0, blockedBy: 'no-webview-target' };

    while (Date.now() < deadline) {
        try {
            const targets = await httpGetJson('http://127.0.0.1:' + cdpPort + '/json');
            const webviewTargets = Array.isArray(targets)
                ? targets.filter((t) =>
                    t && t.webSocketDebuggerUrl && typeof t.url === 'string'
                    && (t.url.includes('vscode-webview') || t.url.includes('vscode-cdn') || t.url.includes('workbench'))
                )
                : [];
            for (const target of webviewTargets) {
                try {
                    const evalResult = await cdpSend(target.webSocketDebuggerUrl, 'Runtime.evaluate', {
                        expression,
                        returnByValue: true,
                    });
                    const value = evalResult && evalResult.result ? evalResult.result.value : null;
                    if (value && value.matched) {
                        lastState = value;
                        if (value.ready) {
                            return value;
                        }
                    }
                } catch {
                    // Target may have navigated or closed while polling.
                }
            }
        } catch (err) {
            lastState = { matched: false, ready: false, action: null, nodeCount: 0, blockedBy: err instanceof Error ? err.message : String(err) };
        }
        await sleep(100);
    }

    throw new Error(
        'Visualization "' + view + '" did not render ready graph nodes within ' + timeoutMs + 'ms '
        + '(lastState=' + JSON.stringify(lastState) + ')'
    );
}

function buildFitGraphExpression(view) {
    return \`(() => {
        const docs = [];
        const visit = (doc) => {
            if (!doc || docs.includes(doc)) return;
            docs.push(doc);
            for (const frame of Array.from(doc.querySelectorAll('iframe'))) {
                try {
                    if (frame.contentDocument) visit(frame.contentDocument);
                } catch {}
            }
        };
        visit(document);
        const view = \${JSON.stringify(view)};
        for (const doc of docs) {
            if (view === 'flow') {
                const fitBtn = doc.querySelector('button[aria-label="Fit to view"]');
                if (fitBtn) {
                    fitBtn.click();
                    return { fitted: true, trigger: 'button' };
                }
                if (doc.querySelector('svg g.nodes g.node')) {
                    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                    return { fitted: true, trigger: 'escape' };
                }
            } else if (view === 'workspace') {
                const fitBtn = doc.getElementById('btn-zoom-fit')
                    || doc.getElementById('lineage-zoom-fit')
                    || doc.querySelector('button[aria-label="Fit graph to screen"]');
                if (fitBtn) {
                    fitBtn.click();
                    return { fitted: true, trigger: 'button' };
                }
            }
        }
        return { fitted: false, trigger: null };
    })()\`;
}

async function fitRenderedVisualization(cdpPort, view) {
    if (!cdpPort) return false;
    const expression = buildFitGraphExpression(view);
    try {
        const targets = await httpGetJson('http://127.0.0.1:' + cdpPort + '/json');
        const webviewTargets = Array.isArray(targets)
            ? targets.filter((t) =>
                t && t.webSocketDebuggerUrl && typeof t.url === 'string'
                && (t.url.includes('vscode-webview') || t.url.includes('vscode-cdn') || t.url.includes('workbench'))
            )
            : [];
        for (const target of webviewTargets) {
            try {
                const evalResult = await cdpSend(target.webSocketDebuggerUrl, 'Runtime.evaluate', {
                    expression,
                    returnByValue: true,
                });
                const value = evalResult && evalResult.result ? evalResult.result.value : null;
                if (value && value.fitted) {
                    return true;
                }
            } catch {
                // Target may not own the active visualization.
            }
        }
    } catch {
        // Fit is best-effort after readiness is already verified.
    }
    return false;
}

async function safeExecuteCommand(command) {
    try {
        await vscode.commands.executeCommand(command);
    } catch {
        // Ignore commands unavailable in older VS Code builds.
    }
}

async function prepareCleanWorkbench() {
    await safeExecuteCommand('workbench.action.closeSidebar');
    await safeExecuteCommand('workbench.action.closeAuxiliaryBar');
    await safeExecuteCommand('workbench.action.closePanel');
    await safeExecuteCommand('notifications.clearAll');
    await safeExecuteCommand('workbench.action.closeMessages');
}

async function closeWebviewTabs(labelFragment) {
    if (typeof vscode.window.tabGroups.close !== 'function') {
        return;
    }
    const toClose = [];
    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            if (tab.input instanceof vscode.TabInputWebview
                && (!labelFragment || (typeof tab.label === 'string' && tab.label.includes(labelFragment)))) {
                toClose.push(tab);
            }
        }
    }
    for (const tab of toClose) {
        try {
            await vscode.window.tabGroups.close(tab, true);
        } catch {
            // Tab may already be closed.
        }
    }
}

async function captureScreenshot(cdpPort, outputPath, allowDesktopCapture) {
    let cdpFailureReason = 'CDP port was not configured';
    try {
        if (await captureViaCdp(cdpPort, outputPath)) {
            return 'cdp';
        }
    } catch (cdpErr) {
        cdpFailureReason = cdpErr instanceof Error ? cdpErr.message : String(cdpErr);
    }
    if (!allowDesktopCapture) {
        throw new Error(
            'CDP screenshot capture failed (' + cdpFailureReason + '). '
            + 'Desktop screenshot fallback is disabled by default to avoid capturing unrelated windows; '
            + 're-run with --allow-desktop-capture to opt in.'
        );
    }
    console.warn('[drive-vscode] CDP capture unavailable (' + cdpFailureReason + '); using opted-in desktop capture.');
    return captureViaOs(outputPath);
}

function findActiveWebviewTab(expectedLabel) {
    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            if (tab.input instanceof vscode.TabInputWebview
                && tab.isActive === true
                && (!expectedLabel || (typeof tab.label === 'string' && tab.label.includes(expectedLabel)))) {
                return tab;
            }
        }
    }
    return null;
}

async function waitForActiveWebviewTab(expectedLabel, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const tab = findActiveWebviewTab(expectedLabel);
        if (tab) return tab;
        await sleep(50);
    }
    return null;
}

exports.run = async () => {
    const configPath = process.env.SQL_CRACK_DRIVE_CONFIG;
    if (!configPath) {
        throw new Error('Missing SQL_CRACK_DRIVE_CONFIG environment variable');
    }
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    fs.mkdirSync(config.outDir, { recursive: true });

    const extension = vscode.extensions.getExtension('buvan.sql-crack');
    if (!extension) {
        throw new Error('SQL Crack extension (buvan.sql-crack) was not loaded');
    }
    if (!extension.isActive) {
        await extension.activate();
    }

    const sqlCrackConfig = vscode.workspace.getConfiguration('sqlCrack');
    await sqlCrackConfig.update('advanced.defaultTheme', 'auto', vscode.ConfigurationTarget.Global);
    await sqlCrackConfig.update('viewLocation', 'tab', vscode.ConfigurationTarget.Global);
    await sqlCrackConfig.update('workspaceAutoIndexThreshold', 500, vscode.ConfigurationTarget.Global);
    if (config.dialect) {
        await sqlCrackConfig.update('autoDetectDialect', false, vscode.ConfigurationTarget.Global);
        await sqlCrackConfig.update('defaultDialect', config.dialect, vscode.ConfigurationTarget.Global);
    }

    await prepareCleanWorkbench();

    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(config.file));
    await vscode.window.showTextDocument(document, { preview: false });
    await sleep(Math.min(500, config.waitMs));

    const workbenchConfig = vscode.workspace.getConfiguration('workbench');
    const results = [];
    const flowTimeoutMs = typeof config.tabTimeoutMs === 'number' ? config.tabTimeoutMs : 10000;
    const workspaceTimeoutMs = typeof config.tabTimeoutMs === 'number' ? config.tabTimeoutMs : 15000;
    const renderTimeoutMs = typeof config.renderTimeoutMs === 'number' ? config.renderTimeoutMs : 20000;
    const hasFlowShots = Array.isArray(config.shots) && config.shots.some((s) => s.view === 'flow');

    // Warm-open and close SQL Flow once on a fresh profile so VisualizationPanel marks
    // first-run onboarding as seen before the real screenshots are captured.
    if (hasFlowShots && typeof vscode.window.tabGroups.close === 'function') {
        await vscode.commands.executeCommand('sql-crack.visualize');
        const initialFlowTab = await waitForActiveWebviewTab('SQL Flow', flowTimeoutMs);
        if (initialFlowTab) {
            await vscode.window.tabGroups.close(initialFlowTab, true);
            await sleep(Math.min(200, config.waitMs));
        }
    }

    for (const shot of config.shots) {
        await workbenchConfig.update('colorTheme', shot.themeName, vscode.ConfigurationTarget.Global);
        await prepareCleanWorkbench();
        await sleep(Math.min(300, config.waitMs));

        if (shot.view === 'flow') {
            await closeWebviewTabs('Workspace');
            await vscode.window.showTextDocument(document, { preview: false, viewColumn: vscode.ViewColumn.One });
            await vscode.commands.executeCommand('sql-crack.visualize');
            const opened = await waitForActiveWebviewTab('SQL Flow', flowTimeoutMs);
            if (!opened) {
                throw new Error('SQL Flow webview tab did not open and become active within ' + flowTimeoutMs + 'ms for ' + shot.filename);
            }
        } else if (shot.view === 'workspace') {
            await closeWebviewTabs('SQL Flow');
            await vscode.commands.executeCommand('sql-crack.analyzeWorkspace');
            // Workspace opens beside the SQL file even when SQL Flow uses a tab.
            await vscode.commands.executeCommand('workbench.action.editorLayoutSingle');
            const opened = await waitForActiveWebviewTab('Workspace', workspaceTimeoutMs);
            if (!opened) {
                throw new Error('Workspace webview tab did not open and become active within ' + workspaceTimeoutMs + 'ms for ' + shot.filename);
            }
        }

        // Re-clear any chrome/toasts opened alongside the view, wait for layout, then fit graph.
        await prepareCleanWorkbench();
        if (config.cdpPort) {
            await waitForRenderedVisualization(config.cdpPort, shot.view, renderTimeoutMs);
            await sleep(Math.min(250, config.waitMs));
            await fitRenderedVisualization(config.cdpPort, shot.view);
        }

        await sleep(config.waitMs);
        await safeExecuteCommand('notifications.clearAll');
        await safeExecuteCommand('workbench.action.closeMessages');
        fs.rmSync(shot.outputPath, { force: true });
        const method = await captureScreenshot(config.cdpPort, shot.outputPath, Boolean(config.allowDesktopCapture));
        const { bytes, width, height } = validatePngFile(shot.outputPath);
        const entry = { ...shot, method, bytes, width, height };
        results.push(entry);
        console.log('[drive-vscode] Captured ' + shot.filename + ' (' + width + 'x' + height + ', ' + bytes + ' bytes via ' + method + ')');
    }

    const manifestPath = path.join(config.outDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
        file: config.file,
        workspace: config.workspace,
        dialect: config.dialect,
        generatedAt: new Date().toISOString(),
        screenshots: results,
    }, null, 2));
    console.log('[drive-vscode] Wrote manifest to ' + manifestPath);
};
`;
}

async function runDrive(options) {
    if (!fs.existsSync(options.file)) {
        throw new Error(`SQL file not found: ${options.file}`);
    }
    if (!fs.existsSync(options.workspace)) {
        throw new Error(`Workspace folder not found: ${options.workspace}`);
    }
    if (!options.vsix && !fs.existsSync(path.join(REPO_ROOT, 'dist', 'extension.js'))) {
        throw new Error('dist/extension.js is missing. Run "npm run compile" or pass --vsix <path>.');
    }
    if (options.vsix && !fs.existsSync(options.vsix)) {
        throw new Error(`VSIX package not found: ${options.vsix}`);
    }

    const plan = buildPlan(options);
    if (options.dryRun) {
        process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
        return plan;
    }

    const { runTests, runVSCodeCommand } = require('@vscode/test-electron');
    const cdpPort = options.cdpPort || await allocateFreePort();
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-crack-drive-'));
    const profileDir = path.join(temporary, 'profile');
    const driverPath = path.join(temporary, 'driver.js');
    const configPath = path.join(temporary, 'drive-config.json');

    try {
        fs.mkdirSync(path.join(profileDir, 'User'), { recursive: true });
        fs.writeFileSync(path.join(profileDir, 'User', 'settings.json'), JSON.stringify({
            'workbench.startupEditor': 'none',
            'workbench.tips.enabled': false,
            'workbench.secondarySideBar.defaultVisibility': 'hidden',
            'chat.commandCenter.enabled': false,
            'window.restoreWindows': 'none',
            'telemetry.telemetryLevel': 'off',
            'sqlCrack.advanced.defaultTheme': 'auto',
            'sqlCrack.viewLocation': 'tab',
            'sqlCrack.workspaceAutoIndexThreshold': 500,
        }, null, 2));

        fs.writeFileSync(driverPath, buildDriverSource(), 'utf8');
        fs.writeFileSync(configPath, JSON.stringify({
            ...plan,
            cdpPort,
        }, null, 2));

        let developmentPath = REPO_ROOT;
        const extensionArgs = ['--disable-extensions'];
        if (options.vsix) {
            const extensionsDir = path.join(temporary, 'extensions');
            await runVSCodeCommand([
                '--install-extension', options.vsix, '--force',
                '--extensions-dir', extensionsDir,
                '--user-data-dir', profileDir,
            ], { version: options.version, reuseMachineInstall: true });
            developmentPath = path.join(temporary, 'driver-ext');
            fs.mkdirSync(developmentPath);
            fs.writeFileSync(path.join(developmentPath, 'package.json'), JSON.stringify({
                name: 'sql-crack-drive-host',
                publisher: 'test',
                version: '0.0.0',
                engines: { vscode: '^1.85.0' },
                main: './extension.js',
                activationEvents: ['*'],
            }));
            fs.writeFileSync(path.join(developmentPath, 'extension.js'), 'exports.activate = () => {};');
            extensionArgs.splice(0, extensionArgs.length, '--extensions-dir', extensionsDir);
        }

        const launchArgs = [
            options.workspace,
            ...extensionArgs,
            '--skip-welcome',
            '--skip-release-notes',
            '--disable-workspace-trust',
            '--user-data-dir', profileDir,
            `--remote-debugging-port=${cdpPort}`,
            ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
        ];

        process.env.SQL_CRACK_DRIVE_CONFIG = configPath;
        await runTests({
            version: options.version,
            ...(options.executable ? { vscodeExecutablePath: options.executable } : {}),
            extensionDevelopmentPath: developmentPath,
            extensionTestsPath: driverPath,
            launchArgs,
        });

        return plan;
    } finally {
        delete process.env.SQL_CRACK_DRIVE_CONFIG;
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}

if (require.main === module) {
    (async () => {
        const options = parseArgs(process.argv.slice(2));
        if (options.help) {
            printUsage();
            return;
        }
        await runDrive(options);
    })().catch((err) => {
        process.stderr.write(`drive-vscode error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
    });
}

module.exports = {
    THEME_ALIASES,
    PNG_SIGNATURE,
    parseArgs,
    resolveThemeName,
    slugify,
    buildPlan,
    validatePngBuffer,
    validatePngFile,
    pickWorkbenchTarget,
    buildDriverSource,
    runDrive,
};
