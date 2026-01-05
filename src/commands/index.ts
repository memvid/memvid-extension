import * as vscode from 'vscode';
import { IndexService } from '../services/indexService';
import { SyncService } from '../services/syncService';
import { ApiKeyService } from '../services/apiKeyService';
import { ErrorService } from '../services/errorService';
import { ChatViewProvider } from '../providers/chatViewProvider';
import { StatsViewProvider } from '../providers/statsViewProvider';
import * as path from 'path';

export function registerCommands(
  context: vscode.ExtensionContext,
  indexService: IndexService,
  syncService: SyncService,
  chatViewProvider: ChatViewProvider,
  statsViewProvider: StatsViewProvider,
  errorService: ErrorService
) {
  const apiKeyService = new ApiKeyService(context);

  // Index Workspace Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.indexWorkspace', async (forceFullReindex?: boolean) => {
      if (indexService.getIsIndexing()) {
        vscode.window.showWarningMessage('Indexing is already in progress');
        return;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: forceFullReindex ? 'Memvid: Re-indexing workspace (full)' : 'Memvid: Indexing workspace',
          cancellable: true
        },
        async (progress, token) => {
          try {
            const result = await indexService.indexWorkspace(
              (message, increment) => {
                progress.report({ message, increment });
              },
              token,
              forceFullReindex
            );

            // Check if cancelled
            if (token.isCancellationRequested) {
              vscode.window.showInformationMessage('Indexing cancelled');
              return;
            }

            statsViewProvider.refresh();

            if (result.errors.length > 0) {
              vscode.window.showWarningMessage(
                `Indexed ${result.indexed} files with ${result.errors.length} errors. ${result.skipped} files skipped.`
              );
            } else {
              vscode.window.showInformationMessage(
                `Successfully indexed ${result.indexed} files. ${result.skipped} files skipped.`
              );
            }

            // Auto-sync if configured
            const config = vscode.workspace.getConfiguration('memvid');
            if (config.get<boolean>('autoSync') && syncService.isConfigured()) {
              // Sync in background (don't block)
              syncService.syncToCloud(indexService.getMemoryInstance()).catch(err => {
                // Error handling is done in syncToCloud
                console.error('Auto-sync failed:', err);
              });
            }

          } catch (err: any) {
            if (err.message === 'Indexing cancelled') {
              vscode.window.showInformationMessage('Indexing cancelled');
            } else {
              await errorService.showError(err);
            }
          }
        }
      );
    })
  );

  // Ask Question Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.askQuestion', async () => {
      const question = await vscode.window.showInputBox({
        prompt: 'Ask a question about your codebase',
        placeHolder: 'e.g., How does authentication work?'
      });

      if (!question) {
        return;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Memvid: Thinking...',
          cancellable: false
        },
        async () => {
          try {
            const answer = await indexService.ask(question);

            // Show answer in a new webview panel
            const panel = vscode.window.createWebviewPanel(
              'memvidAnswer',
              `Memvid: ${question.slice(0, 30)}...`,
              vscode.ViewColumn.Beside,
              { enableScripts: true }
            );

            panel.webview.html = getAnswerHtml(question, answer);
          } catch (err: any) {
            await errorService.showError(err);
          }
        }
      );
    })
  );

  // Open Chat Panel Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.openChat', async () => {
      await vscode.commands.executeCommand('memvid.chatView.focus');
    })
  );

  // Search Code Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.searchCode', async () => {
      const query = await vscode.window.showInputBox({
        prompt: 'Search your codebase',
        placeHolder: 'e.g., authentication handler'
      });

      if (!query) {
        return;
      }

      try {
        const results = await indexService.search(query, 10);

        if (results.length === 0) {
          vscode.window.showInformationMessage('No results found');
          return;
        }

        const items = results.map((r) => ({
          label: r.title,
          description: r.snippet,
          detail: r.filePath,
          filePath: r.filePath
        }));

        const selected = await vscode.window.showQuickPick(items, {
          placeHolder: 'Select a result to open',
          matchOnDetail: true
        });

        if (selected?.filePath) {
          const doc = await vscode.workspace.openTextDocument(selected.filePath);
          await vscode.window.showTextDocument(doc);
        }
      } catch (err: any) {
        await errorService.showError(err);
      }
    })
  );

  // Show Stats Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.showStats', async () => {
      try {
        const stats = await indexService.getStats();

        const sizeKb = (stats.sizeBytes / 1024).toFixed(2);
        const lastIndexed = stats.lastIndexed
          ? stats.lastIndexed.toLocaleString()
          : 'Never';

        vscode.window.showInformationMessage(
          `Memvid Stats:\n` +
            `Documents: ${stats.frameCount}\n` +
            `Files: ${stats.fileCount || 'N/A'}\n` +
            `Size: ${sizeKb} KB\n` +
            `Last indexed: ${lastIndexed}`
        );
      } catch (err: any) {
        await errorService.showError(err);
      }
    })
  );

  // Clear Index Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.clearIndex', async () => {
      const confirm = await vscode.window.showWarningMessage(
        'Are you sure you want to clear the index? This cannot be undone.',
        { modal: true },
        'Clear Index'
      );

      if (confirm === 'Clear Index') {
        try {
          await indexService.clearIndex();
          statsViewProvider.refresh();
          vscode.window.showInformationMessage('Index cleared successfully');
        } catch (err: any) {
          vscode.window.showErrorMessage(`Failed to clear index: ${err.message}`);
        }
      }
    })
  );

  // Sync to Cloud Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.syncToCloud', async () => {
      // Check if sync is configured
      if (!syncService.isConfigured()) {
        const configured = await syncService.promptForConfiguration();
        if (!configured) {
          return;
        }
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Memvid: Syncing to cloud...',
          cancellable: true
        },
        async (progress, token) => {
          try {
            // Ensure index is open
            await indexService.ensureOpen();
            const mv = indexService.getMemoryInstance();

            if (!mv) {
              vscode.window.showErrorMessage('No index available. Index your workspace first.');
              return;
            }

            progress.report({ message: 'Syncing tickets to cloud...', increment: 0 });

            const result = await syncService.syncToCloud(mv);

            if (token.isCancellationRequested) {
              return;
            }

            if (result.success) {
              progress.report({ message: 'Sync complete!', increment: 100 });
              vscode.window.showInformationMessage(
                `Synced successfully! Ticket: ${result.issuer}#${result.seq_no}`
              );
              statsViewProvider.refresh();
            } else {
              // Use error handler for better UX
              await syncService.handleSyncError(result);
            }
          } catch (err: any) {
            if (token.isCancellationRequested) {
              return;
            }
            await errorService.showError(err);
          }
        }
      );
    })
  );

  // Configure Sync Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.configureSync', async () => {
      const configured = await syncService.promptForConfiguration();
      if (configured) {
        statsViewProvider.refresh();
      }
    })
  );

  // Get Sync Status Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.getSyncStatus', async () => {
      try {
        await indexService.ensureOpen();
        const mv = indexService.getMemoryInstance();

        if (!mv) {
          vscode.window.showWarningMessage('No index available. Index your workspace first.');
          return;
        }

        const status = await syncService.getSyncStatus(mv);

        if (!status.configured) {
          const action = await vscode.window.showWarningMessage(
            'Cloud sync is not configured.',
            'Configure Now'
          );
          if (action === 'Configure Now') {
            await vscode.commands.executeCommand('memvid.configureSync');
          }
          return;
        }

        const lastSynced = status.lastSynced
          ? status.lastSynced.toLocaleString()
          : 'Never';

        const message = [
          `Memory ID: ${status.memoryId || 'Not bound'}`,
          `Last Synced: ${lastSynced}`,
          status.ticketIssuer ? `Ticket: ${status.ticketIssuer}#${status.ticketSeq}` : '',
          status.error ? `Error: ${status.error}` : ''
        ].filter(Boolean).join('\n');

        vscode.window.showInformationMessage(`Sync Status:\n${message}`);
      } catch (err: any) {
        await errorService.showError(err);
      }
    })
  );

  // Set OpenAI API Key Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.setApiKey', async () => {
      const success = await apiKeyService.promptForApiKey();
      if (success) {
        statsViewProvider.refresh();
      }
    })
  );

  // Clear OpenAI API Key Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.clearApiKey', async () => {
      const action = await vscode.window.showWarningMessage(
        'Are you sure you want to clear the OpenAI API key?',
        'Clear',
        'Cancel'
      );
      if (action === 'Clear') {
        await apiKeyService.clearApiKey();
        vscode.window.showInformationMessage('OpenAI API key cleared');
        statsViewProvider.refresh();
      }
    })
  );

  // Report Issue Command
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.reportIssue', async () => {
      const errorReport = await vscode.window.showInputBox({
        prompt: 'Describe the issue you encountered',
        placeHolder: 'What happened? What were you trying to do?',
        ignoreFocusOut: true,
      });

      if (!errorReport) {
        return;
      }

      // Get recent errors from output channel
      errorService.showOutputChannel();
      
      const action = await vscode.window.showInformationMessage(
        'Error details are shown in the output channel. Copy them and create an issue on GitHub.',
        'Open GitHub',
        'Copy Error Report',
        'Dismiss'
      );

      if (action === 'Open GitHub') {
        vscode.env.openExternal(vscode.Uri.parse('https://github.com/memvid/memvid-extension/issues/new'));
      } else if (action === 'Copy Error Report') {
        await vscode.env.clipboard.writeText(
          `## Issue Description\n\n${errorReport}\n\n## Error Details\n\nSee output channel: View > Output > Memvid Code`
        );
        vscode.window.showInformationMessage('Error report copied to clipboard');
      }
    })
  );

  // Context Menu: Ask about this code
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.askAboutCode', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage('No active editor');
        return;
      }

      const selection = editor.document.getText(editor.selection);
      if (!selection.trim()) {
        vscode.window.showWarningMessage('No code selected');
        return;
      }

      const question = await vscode.window.showInputBox({
        prompt: 'What would you like to know about this code?',
        placeHolder: 'e.g., What does this function do?',
        value: 'What does this code do?'
      });

      if (!question) {
        return;
      }

      const filePath = editor.document.fileName;
      await chatViewProvider.askWithContext(question, selection, filePath);
    })
  );

  // Context Menu: Explain this code
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.explainCode', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage('No active editor');
        return;
      }

      const selection = editor.document.getText(editor.selection);
      if (!selection.trim()) {
        vscode.window.showWarningMessage('No code selected');
        return;
      }

      const filePath = editor.document.fileName;
      await chatViewProvider.explainCode(selection, filePath);
    })
  );

  // Context Menu: Find similar code
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.findSimilarCode', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage('No active editor');
        return;
      }

      const selection = editor.document.getText(editor.selection);
      if (!selection.trim()) {
        vscode.window.showWarningMessage('No code selected');
        return;
      }

      await chatViewProvider.findSimilarCode(selection);
    })
  );

  // Context Menu: Add to context
  context.subscriptions.push(
    vscode.commands.registerCommand('memvid.addToContext', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage('No active editor');
        return;
      }

      const selection = editor.document.getText(editor.selection);
      if (!selection.trim()) {
        vscode.window.showWarningMessage('No code selected');
        return;
      }

      const filePath = editor.document.fileName;
      chatViewProvider.addToContext(selection, filePath);
    })
  );

}

function getAnswerHtml(
  question: string,
  answer: { text: string; sources: Array<{ title: string; filePath?: string }> }
): string {
  const sourcesHtml = answer.sources
    .map((s) => `<li><code>${s.title}</code></li>`)
    .join('');

  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <style>
        body {
          font-family: var(--vscode-font-family);
          padding: 20px;
          color: var(--vscode-foreground);
          background-color: var(--vscode-editor-background);
        }
        .question {
          color: var(--vscode-textLink-foreground);
          font-size: 1.2em;
          margin-bottom: 16px;
          padding-bottom: 8px;
          border-bottom: 1px solid var(--vscode-panel-border);
        }
        .answer {
          line-height: 1.6;
          white-space: pre-wrap;
        }
        .sources {
          margin-top: 24px;
          padding-top: 16px;
          border-top: 1px solid var(--vscode-panel-border);
        }
        .sources h3 {
          font-size: 0.9em;
          color: var(--vscode-descriptionForeground);
        }
        .sources ul {
          padding-left: 20px;
        }
        .sources li {
          margin: 4px 0;
        }
        code {
          background-color: var(--vscode-textCodeBlock-background);
          padding: 2px 6px;
          border-radius: 3px;
        }
      </style>
    </head>
    <body>
      <div class="question">Q: ${escapeHtml(question)}</div>
      <div class="answer">${escapeHtml(answer.text)}</div>
      ${
        answer.sources.length > 0
          ? `
        <div class="sources">
          <h3>Sources</h3>
          <ul>${sourcesHtml}</ul>
        </div>
      `
          : ''
      }
    </body>
    </html>
  `;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
