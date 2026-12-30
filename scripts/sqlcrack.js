#!/usr/bin/env node
'use strict';

/**
 * Developer CLI for reproducing SQL Flow parsing and Workspace extraction
 * directly from a clean checkout (no prior webpack compile needed).
 *
 * Usage:
 *   node scripts/sqlcrack.js parse <file|-> [--dialect MySQL] [--json]
 *   node scripts/sqlcrack.js parse --sql "SELECT 1" [--dialect PostgreSQL] [--json]
 */

const fs = require('fs');
const path = require('path');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');

function registerTypeScriptLoader() {
    require.extensions['.ts'] = (module, filename) => {
        const sourceFile = filename === path.join(root, 'src/logger.ts')
            ? path.join(root, 'src/workspace/workerLogger.ts')
            : filename;
        const source = fs.readFileSync(sourceFile, 'utf8');
        const compiled = ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2020,
                esModuleInterop: true,
            },
            fileName: sourceFile,
        });
        module._compile(compiled.outputText, filename);
    };
}

function usage(exitCode = 1) {
    const out = exitCode === 0 ? process.stdout : process.stderr;
    out.write(
        'Usage:\n' +
        '  node scripts/sqlcrack.js parse <file|-> [--dialect <dialect>] [--json]\n' +
        '  node scripts/sqlcrack.js parse --sql "<sql>" [--dialect <dialect>] [--json]\n'
    );
    process.exit(exitCode);
}

function parseCliArgs(argv) {
    if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
        usage(0);
    }
    const command = argv[0];
    if (command !== 'parse') {
        process.stderr.write(`Unknown command: ${command}\n`);
        usage(1);
    }

    let file = null;
    let inlineSql = null;
    let dialect = 'MySQL';
    let json = false;

    for (let i = 1; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dialect' || arg === '-d') {
            if (!argv[i + 1]) {
                process.stderr.write('Missing value for --dialect\n');
                usage(1);
            }
            dialect = argv[++i];
        } else if (arg === '--sql') {
            if (argv[i + 1] === undefined) {
                process.stderr.write('Missing value for --sql\n');
                usage(1);
            }
            inlineSql = argv[++i];
        } else if (arg === '--json') {
            json = true;
        } else if (arg.startsWith('-') && arg !== '-') {
            process.stderr.write(`Unknown flag: ${arg}\n`);
            usage(1);
        } else if (file === null) {
            file = arg;
        } else {
            process.stderr.write(`Unexpected argument: ${arg}\n`);
            usage(1);
        }
    }

    if (inlineSql === null && file === null) {
        process.stderr.write('Provide a SQL file path, "-" for stdin, or --sql "<query>"\n');
        usage(1);
    }

    return { command, file, inlineSql, dialect, json };
}

function collectFlowTables(nodes) {
    const reads = new Set();
    const writes = new Set();
    const visit = (list) => {
        for (const node of list || []) {
            if (node.type === 'table') {
                (node.accessMode === 'write' ? writes : reads).add(node.label);
            }
            if (node.children) {
                visit(node.children);
            }
        }
    };
    visit(nodes);
    return {
        reads: [...reads].sort(),
        writes: [...writes].sort(),
    };
}

function serialize(_key, value) {
    if (value instanceof Map) { return [...value.entries()]; }
    if (value instanceof Set) { return [...value]; }
    return value;
}

function main() {
    const options = parseCliArgs(process.argv.slice(2));
    const sql = options.inlineSql !== null
        ? options.inlineSql
        : options.file === '-'
            ? fs.readFileSync(0, 'utf8')
            : fs.readFileSync(path.resolve(options.file), 'utf8');
    const sourceName = options.inlineSql !== null
        ? '<inline>'
        : options.file === '-'
            ? '<stdin>'
            : path.basename(options.file);

    registerTypeScriptLoader();

    const { parseSqlBatch } = require(path.join(root, 'src/webview/sqlParser.ts'));
    const { normalizeDialect } = require(path.join(root, 'src/shared/dialect.ts'));
    const { SchemaExtractor, ReferenceExtractor } = require(path.join(root, 'src/workspace/extraction/index.ts'));

    const dialect = normalizeDialect(options.dialect);
    const batch = parseSqlBatch(sql, dialect);
    const definitions = new SchemaExtractor().extractDefinitionsWithStatus(sql, sourceName, dialect);
    const references = new ReferenceExtractor().extractReferencesWithStatus(sql, sourceName, dialect);

    const summary = {
        file: sourceName,
        dialect,
        flow: {
            queryCount: batch.queries.length,
            queries: batch.queries.map((query, index) => {
                const tables = collectFlowTables(query.nodes);
                return {
                    index,
                    reads: tables.reads,
                    writes: tables.writes,
                    partial: Boolean(query.partial),
                    error: query.error || null,
                    hints: (query.hints || []).map(hint => hint.message),
                };
            }),
            parseErrors: batch.parseErrors || [],
        },
        workspace: {
            definitions: definitions.definitions.map(def => `${def.type}:${def.schema ? `${def.schema}.` : ''}${def.name}`),
            references: [...new Set(references.references.map(ref => `${ref.referenceType}:${ref.schema ? `${ref.schema}.` : ''}${ref.tableName}`))].sort(),
            warnings: [...definitions.warnings, ...references.warnings],
        },
    };

    if (options.json) {
        process.stdout.write(JSON.stringify({ summary, batch, definitions, references }, serialize, 2) + '\n');
        return;
    }

    process.stdout.write(`File: ${summary.file} | Dialect: ${summary.dialect}\n`);
    process.stdout.write(`SQL Flow (${summary.flow.queryCount} ${summary.flow.queryCount === 1 ? 'query' : 'queries'}):\n`);
    for (const query of summary.flow.queries) {
        const status = query.error ? `ERROR (${query.error})` : query.partial ? 'PARTIAL' : 'OK';
        process.stdout.write(
            `  [${query.index + 1}] ${status} | reads=[${query.reads.join(', ')}] writes=[${query.writes.join(', ')}]\n`
        );
        for (const hint of query.hints) {
            process.stdout.write(`      hint: ${hint}\n`);
        }
    }
    process.stdout.write(
        `Workspace: defs=[${summary.workspace.definitions.join(', ')}] refs=[${summary.workspace.references.join(', ')}]` +
        (summary.workspace.warnings.length ? ` warnings=[${summary.workspace.warnings.join('; ')}]` : '') +
        '\n'
    );
}

main();
