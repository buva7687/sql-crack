const vscode = require('vscode');
const assert = require('assert');
exports.run = async () => {
  console.log('SQL Crack smoke environment:', {
    trusted: vscode.workspace.isTrusted,
    packaged: Boolean(process.env.VSCODE_TEST_VSIX),
    restrictedCheck: process.env.VSCODE_TEST_RESTRICTED === '1'
  });
  if (process.env.VSCODE_TEST_RESTRICTED === '1') {
    assert.strictEqual(vscode.workspace.isTrusted, false, 'The test workspace is actually in Restricted Mode');
  }
  const extension = vscode.extensions.getExtension('buvan.sql-crack');
  assert(extension, 'SQL Crack is installed');
  if (process.env.VSCODE_TEST_VSIX) {
    assert(extension.extensionPath.includes('extensions'), 'SQL Crack loads from the installed VSIX');
    for (const step of extension.packageJSON.contributes.walkthroughs[0].steps) {
      assert(require('fs').existsSync(require('path').join(extension.extensionPath, step.media.image)), `Packaged walkthrough asset exists: ${step.id}`);
    }
  }
  const root = vscode.workspace.workspaceFolders[0].uri;
  const hql = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, 'query.hql'));
  await vscode.window.showTextDocument(hql);
  const deadline = Date.now() + 15000;
  while (!extension.isActive && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  assert(extension.isActive, 'Custom-extension activation works before opening a .sql file');
  await vscode.commands.executeCommand('sql-crack.visualize');
  const hasFlowTab = () => vscode.window.tabGroups.all.some(group => group.tabs.some(tab => tab.label === 'SQL Flow' && tab.input instanceof vscode.TabInputWebview));
  const tabDeadline = Date.now() + 5000;
  while (!hasFlowTab() && Date.now() < tabDeadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert(hasFlowTab(), 'Visualization opens for the configured extension');
  const sql = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, 'query.sql'));
  await vscode.languages.setTextDocumentLanguage(sql, 'plaintext');
  await vscode.window.showTextDocument(sql);
  await vscode.commands.executeCommand('sql-crack.visualize');
  assert.strictEqual(extension.packageJSON.capabilities.untrustedWorkspaces.supported, true);
  assert.strictEqual(extension.packageJSON.engines.vscode, '^1.85.0');
  await new Promise((resolve, reject) => {
    const panel = vscode.window.createWebviewPanel('sqlCrackBrowserSmoke', 'SQL Crack Browser Smoke', vscode.ViewColumn.Active, {enableScripts: true});
    const timeout = setTimeout(() => {panel.dispose(); reject(new Error('Webview browser smoke timed out'));}, 20000);
    const listener = panel.webview.onDidReceiveMessage(message => {
      if (message.command !== 'browserSmoke') return;
      clearTimeout(timeout); listener.dispose(); panel.dispose();
      if (message.ok) resolve(); else reject(new Error(message.error));
    });
    const bundle = require('fs').readFileSync(process.env.SQL_CRACK_WEBVIEW_SMOKE_BUNDLE, 'utf8');
    panel.webview.html = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-sqlCrackSmoke'; style-src 'unsafe-inline'; img-src data: blob:;"></head><body><script nonce="sqlCrackSmoke">${bundle.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
  });
  console.log('SQL Crack browser DOM, preview race, and PNG smoke checks passed');
  const {Worker} = require('worker_threads');
  const path = require('path');
  for (const [source, tables] of [
    ['DECLARE @x INT = (SELECT MAX(id) FROM src)', ['src']],
    ['CREATE PROC p AS BEGIN TRAN INSERT INTO tgt SELECT * FROM src COMMIT', ['src', 'tgt']]
  ]) {
    await new Promise((resolve, reject) => {
      const worker = new Worker(path.join(extension.extensionPath, 'dist/workspace.worker.js'));
      const timeout = setTimeout(() => {worker.terminate(); reject(new Error('T-SQL worker smoke timed out'));}, 10000);
      worker.once('error', error => {clearTimeout(timeout); worker.terminate(); reject(error);});
      worker.once('message', message => {
        clearTimeout(timeout); worker.terminate();
        try {
          assert.deepStrictEqual(message.result.references.map(reference => reference.tableName).sort(), tables);
          assert.deepStrictEqual(message.result.warnings, []);
          resolve();
        } catch (error) {reject(error);}
      });
      worker.postMessage({sql: source, filePath: '/tsql-smoke.sql', dialect: 'TransactSQL'});
    });
  }
  console.log('SQL Crack T-SQL declaration and procedure worker checks passed');
  await new Promise((resolve, reject) => {
    const worker = new Worker(path.join(extension.extensionPath, 'dist/workspace.worker.js'));
    let heartbeats = 0;
    const pulse = setInterval(() => heartbeats++, 5);
    const timeout = setTimeout(() => {worker.terminate(); clearInterval(pulse); reject(new Error('Workspace worker smoke timed out'));}, 10000);
    worker.once('error', error => {clearInterval(pulse); clearTimeout(timeout); reject(error);});
    worker.once('message', message => {
      clearInterval(pulse); clearTimeout(timeout); worker.terminate();
      try {
        assert.strictEqual(message.result.references.length, 10000);
        assert(heartbeats > 0, 'Host event loop remains responsive');
        assert(message.result.queries.length > 0, 'Worker retains query lineage');
        assert(message.result.queries.every(query => !('inputTables' in query) && !('outputColumns' in query)), 'Worker omits duplicated query summaries');
        resolve();
      }
      catch (error) {reject(error);}
    });
    worker.postMessage({sql: 'SELECT 1 FROM ' + Array.from({length: 10000}, (_, index) => 'table_' + index).join(', '), filePath: '/synthetic.sql', dialect: 'PostgreSQL'});
  });
  // Exercise the installed extension's opt-in diagnostics path, including its
  // separately packaged parser worker and configuration-change refresh.
  const config = vscode.workspace.getConfiguration('sqlCrack');
  const diagnosticsDocument = await vscode.workspace.openTextDocument({ language: 'sql', content: 'SELECT * FROM orders;' });
  await config.update('advanced.showDiagnosticsInProblems', true, vscode.ConfigurationTarget.Workspace);
  const diagnosticsDeadline = Date.now() + 15000;
  while (!vscode.languages.getDiagnostics(diagnosticsDocument.uri).some(item => item.source === 'SQL Crack') && Date.now() < diagnosticsDeadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert(vscode.languages.getDiagnostics(diagnosticsDocument.uri).some(item => item.source === 'SQL Crack'), 'Problems diagnostics arrive from the installed parser worker');
  await config.update('advanced.showDiagnosticsInProblems', false, vscode.ConfigurationTarget.Workspace);
  const clearDeadline = Date.now() + 5000;
  while (vscode.languages.getDiagnostics(diagnosticsDocument.uri).some(item => item.source === 'SQL Crack') && Date.now() < clearDeadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert(!vscode.languages.getDiagnostics(diagnosticsDocument.uri).some(item => item.source === 'SQL Crack'), 'Disabling Problems diagnostics clears the collection');
  console.log('SQL Crack extension-host smoke checks passed');
};
