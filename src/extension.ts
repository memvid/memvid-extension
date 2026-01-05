import * as vscode from 'vscode';
import { IndexService } from './services/indexService';
import { SyncService } from './services/syncService';
import { ApiKeyService } from './services/apiKeyService';
import { ErrorService } from './services/errorService';
import { ChatViewProvider } from './providers/chatViewProvider';
import { StatsViewProvider } from './providers/statsViewProvider';
import { registerCommands } from './commands';

let indexService: IndexService;
let syncService: SyncService;
let errorService: ErrorService;

export async function activate(context: vscode.ExtensionContext) {
  console.log('Memvid Code extension is now active');

  // Suppress deprecation warnings from dependencies (punycode, Buffer constructor)
  // These warnings come from transitive dependencies and cannot be fixed in our code
  // We intercept and filter out known deprecation warnings
  const originalEmitWarning = process.emitWarning;
  (process as any).emitWarning = function (warning: string | Error, options?: any) {
    if (typeof warning === 'string') {
      // Suppress punycode deprecation (DEP0040)
      if (warning.includes('punycode') || warning.includes('DEP0040')) {
        return;
      }
      // Suppress Buffer constructor deprecation (DEP0005) - from dependencies
      if (warning.includes('Buffer()') || warning.includes('DEP0005')) {
        return;
      }
    } else if (warning instanceof Error) {
      const message = warning.message || String(warning);
      // Suppress punycode deprecation (DEP0040)
      if (message.includes('punycode') || message.includes('DEP0040')) {
        return;
      }
      // Suppress Buffer constructor deprecation (DEP0005) - from dependencies
      if (message.includes('Buffer()') || message.includes('DEP0005')) {
        return;
      }
    }
    // Emit all other warnings normally
    return originalEmitWarning.call(process, warning, options);
  };

  // Initialize services
  indexService = new IndexService(context);
  syncService = new SyncService(context);
  const apiKeyService = new ApiKeyService(context);
  errorService = new ErrorService(context);

  // Configure SDK if sync is set up
  if (syncService.isConfigured()) {
    syncService.configureSdk();
    
    // Process any pending syncs from offline queue (in background)
    if (syncService.hasPendingSyncs()) {
      indexService.ensureOpen().then(() => {
        const mv = indexService.getMemoryInstance();
        if (mv) {
          syncService.processPendingSyncs(mv).catch(err => {
            console.error('Failed to process pending syncs:', err);
          });
        }
      }).catch(err => {
        console.error('Failed to open index for pending syncs:', err);
      });
    }
  }

  // Register the chat webview provider
  const chatViewProvider = new ChatViewProvider(context.extensionUri, indexService, context, errorService);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('memvid.chatView', chatViewProvider)
  );

  // Register the stats tree view provider
  const statsViewProvider = new StatsViewProvider(indexService, apiKeyService);
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('memvid.statsView', statsViewProvider)
  );

  // Register all commands
  registerCommands(context, indexService, syncService, chatViewProvider, statsViewProvider, errorService);

  // Auto-index on startup if configured
  const config = vscode.workspace.getConfiguration('memvid');
  if (config.get<boolean>('autoIndex')) {
    vscode.commands.executeCommand('memvid.indexWorkspace');
  }

  // Show welcome message on first activation
  const hasShownWelcome = context.globalState.get<boolean>('memvid.hasShownWelcome');
  if (!hasShownWelcome) {
    const action = await vscode.window.showInformationMessage(
      'Welcome to Memvid Code! Index your workspace to start asking questions about your codebase.',
      'Index Now',
      'Later'
    );
    if (action === 'Index Now') {
      vscode.commands.executeCommand('memvid.indexWorkspace');
    }
    context.globalState.update('memvid.hasShownWelcome', true);
  }
}

export async function deactivate() {
  if (indexService) {
    await indexService.close();
  }
}
