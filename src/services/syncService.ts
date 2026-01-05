import * as vscode from 'vscode';
import { configure } from '@memvid/sdk';

export interface SyncConfig {
  apiKey: string;
  memoryId: string;
  dashboardUrl: string;
}

export interface SyncStatus {
  configured: boolean;
  memoryId?: string;
  lastSynced?: Date;
  ticketIssuer?: string;
  ticketSeq?: number;
  error?: string;
}

export interface SyncResult {
  success: boolean;
  issuer?: string;
  seq_no?: number;
  error?: string;
  retryable?: boolean; // Indicates if error is retryable
  statusCode?: number; // HTTP status code if available
}

export interface RetryOptions {
  maxRetries?: number;
  initialDelay?: number;
  maxDelay?: number;
  backoffMultiplier?: number;
}

export interface PendingSync {
  timestamp: string;
  memoryId: string;
  retryCount: number;
  lastError?: string;
}

export class SyncService {
  private context: vscode.ExtensionContext;
  private syncInProgress: boolean = false;

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
  }

  /**
   * Get pending syncs from offline queue
   */
  private getPendingSyncs(): PendingSync[] {
    return this.context.workspaceState.get<PendingSync[]>('memvid.pendingSyncs', []);
  }

  /**
   * Add sync to offline queue
   */
  private addPendingSync(memoryId: string, error?: string): void {
    const pending = this.getPendingSyncs();
    const existing = pending.find(p => p.memoryId === memoryId);
    
    if (existing) {
      existing.retryCount++;
      existing.lastError = error;
      existing.timestamp = new Date().toISOString();
    } else {
      pending.push({
        timestamp: new Date().toISOString(),
        memoryId,
        retryCount: 0,
        lastError: error,
      });
    }
    
    this.context.workspaceState.update('memvid.pendingSyncs', pending);
  }

  /**
   * Remove sync from offline queue
   */
  private removePendingSync(memoryId: string): void {
    const pending = this.getPendingSyncs();
    const filtered = pending.filter(p => p.memoryId !== memoryId);
    this.context.workspaceState.update('memvid.pendingSyncs', filtered);
  }

  /**
   * Process pending syncs from offline queue
   */
  async processPendingSyncs(mv: any): Promise<void> {
    const pending = this.getPendingSyncs();
    if (pending.length === 0) {
      return;
    }

    for (const sync of pending) {
      try {
        const result = await this.syncToCloud(mv, { maxRetries: 1 });
        if (result.success) {
          this.removePendingSync(sync.memoryId);
        } else if (result.retryable) {
          // Keep in queue for next attempt
          this.addPendingSync(sync.memoryId, result.error);
        } else {
          // Non-retryable error, remove from queue
          this.removePendingSync(sync.memoryId);
        }
      } catch (err: any) {
        // Keep in queue
        this.addPendingSync(sync.memoryId, err.message);
      }
    }
  }

  /**
   * Check if there are pending syncs
   */
  hasPendingSyncs(): boolean {
    return this.getPendingSyncs().length > 0;
  }

  private getConfig(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('memvid');
  }

  /**
   * Get current sync configuration from settings
   */
  getSyncConfig(): SyncConfig | null {
    const config = this.getConfig();
    const apiKey = config.get<string>('apiKey') || '';
    const memoryId = config.get<string>('memoryId') || '';
    const dashboardUrl = config.get<string>('dashboardUrl') || 'https://api.memvid.com';

    if (!apiKey || !memoryId) {
      return null;
    }

    return { apiKey, memoryId, dashboardUrl };
  }

  /**
   * Check if sync is configured
   */
  isConfigured(): boolean {
    return this.getSyncConfig() !== null;
  }

  /**
   * Configure the SDK with API key and dashboard URL
   */
  configureSdk(): boolean {
    const syncConfig = this.getSyncConfig();
    if (!syncConfig) {
      return false;
    }

    // Configure the SDK globally
    configure({
      apiKey: syncConfig.apiKey,
      dashboardUrl: syncConfig.dashboardUrl,
    });

    // Also set environment variables for Rust core
    process.env.MEMVID_API_KEY = syncConfig.apiKey;
    process.env.MEMVID_DASHBOARD_URL = syncConfig.dashboardUrl;
    process.env.MEMVID_MEMORY_ID = syncConfig.memoryId;
    process.env.MEMVID_OFFLINE = '0';

    return true;
  }

  /**
   * Sleep for specified milliseconds
   */
  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Extract HTTP status code from error message if available
   */
  private extractStatusCode(error: any): number | undefined {
    // Try to extract status code from error message
    const message = error.message || String(error);
    const statusMatch = message.match(/(?:status|code)[\s:]*(\d{3})/i);
    if (statusMatch) {
      return parseInt(statusMatch[1], 10);
    }
    return undefined;
  }

  /**
   * Check if error is retryable
   */
  private isRetryableError(error: any, statusCode?: number): boolean {
    const code = statusCode || this.extractStatusCode(error);
    
    // Retry on network errors, timeouts, and 5xx server errors
    if (!code) {
      // Network error or timeout
      return true;
    }
    
    // Retry on 5xx server errors
    if (code >= 500 && code < 600) {
      return true;
    }
    
    // Retry on 429 (Too Many Requests)
    if (code === 429) {
      return true;
    }
    
    // Don't retry on 4xx client errors (except 429)
    return false;
  }

  /**
   * Sync tickets to cloud using the memory instance with retry logic
   */
  async syncToCloud(
    mv: any,
    options: RetryOptions = {}
  ): Promise<SyncResult> {
    const syncConfig = this.getSyncConfig();
    if (!syncConfig) {
      return {
        success: false,
        error: 'Sync not configured. Set API key and Memory ID in settings.',
        retryable: false,
      };
    }

    const {
      maxRetries = 3,
      initialDelay = 1000, // 1 second
      maxDelay = 30000, // 30 seconds
      backoffMultiplier = 2,
    } = options;

    let lastError: any = null;
    let lastStatusCode: number | undefined = undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      // Configure SDK first
      this.configureSdk();

      // Get current binding status
      const binding = await mv.getMemoryBinding();

      // Perform sync
      const result = await mv.syncTickets(
        syncConfig.memoryId,
        syncConfig.apiKey,
        syncConfig.dashboardUrl
      );

      // Store last sync time
      this.context.workspaceState.update('memvid.lastSynced', new Date().toISOString());
      this.context.workspaceState.update('memvid.syncTicketIssuer', result.issuer);
      this.context.workspaceState.update('memvid.syncTicketSeq', result.seq_no);

        // Clear any pending sync errors and remove from queue
        this.context.workspaceState.update('memvid.syncError', undefined);
        this.removePendingSync(syncConfig.memoryId);

      return {
        success: true,
        issuer: result.issuer,
        seq_no: result.seq_no,
      };
    } catch (err: any) {
        lastError = err;
        lastStatusCode = this.extractStatusCode(err);
        const isRetryable = this.isRetryableError(err, lastStatusCode);

        // If not retryable or last attempt, return error
        if (!isRetryable || attempt === maxRetries) {
          // Store error for offline queue
          if (isRetryable) {
            this.context.workspaceState.update('memvid.syncError', err.message || String(err));
            // Add to offline queue for later retry
            this.addPendingSync(syncConfig.memoryId, err.message || String(err));
          }

      return {
        success: false,
        error: err.message || String(err),
            retryable: isRetryable,
            statusCode: lastStatusCode,
      };
    }

        // Calculate delay with exponential backoff
        const delay = Math.min(
          initialDelay * Math.pow(backoffMultiplier, attempt),
          maxDelay
        );

        // Wait before retrying
        await this.sleep(delay);
      }
    }

    // Should never reach here, but TypeScript needs it
    return {
      success: false,
      error: lastError?.message || 'Unknown error',
      retryable: false,
      statusCode: lastStatusCode,
    };
  }

  /**
   * Get current sync status
   */
  async getSyncStatus(mv: any): Promise<SyncStatus> {
    const syncConfig = this.getSyncConfig();

    if (!syncConfig) {
      return { configured: false };
    }

    try {
      const ticket = await mv.currentTicket();
      const binding = await mv.getMemoryBinding();
      const lastSynced = this.context.workspaceState.get<string>('memvid.lastSynced');
      const syncError = this.context.workspaceState.get<string>('memvid.syncError');

      return {
        configured: true,
        memoryId: binding?.memory_id || syncConfig.memoryId,
        lastSynced: lastSynced ? new Date(lastSynced) : undefined,
        ticketIssuer: ticket?.issuer,
        ticketSeq: ticket?.seq_no,
        error: syncError,
      };
    } catch (err: any) {
      return {
        configured: true,
        memoryId: syncConfig.memoryId,
        error: err.message,
      };
    }
  }

  /**
   * Handle sync errors with appropriate user feedback
   */
  async handleSyncError(result: SyncResult): Promise<void> {
    if (result.success) {
      return;
    }

    const statusCode = result.statusCode;

    // Handle specific error codes
    if (statusCode === 401) {
      // Unauthorized - prompt to re-authenticate
      const action = await vscode.window.showErrorMessage(
        'Sync failed: Authentication error. Please check your API key.',
        'Reconfigure',
        'Dismiss'
      );
      if (action === 'Reconfigure') {
        await this.promptForConfiguration();
      }
    } else if (statusCode === 409) {
      // Conflict - show conflict resolution
      const action = await vscode.window.showWarningMessage(
        'Sync conflict: Local and cloud versions differ.',
        'Force Sync (Overwrite Cloud)',
        'Keep Local',
        'Cancel'
      );
      if (action === 'Force Sync (Overwrite Cloud)') {
        // Retry sync (force mode would be handled by SDK if supported)
        vscode.commands.executeCommand('memvid.syncToCloud');
      } else if (action === 'Keep Local') {
        vscode.window.showInformationMessage('Keeping local version. Cloud sync skipped.');
      }
    } else if (statusCode && statusCode >= 500) {
      // Server error - queue for retry
      vscode.window.showWarningMessage(
        `Sync failed: Server error (${statusCode}). Will retry automatically.`,
        'Retry Now',
        'Dismiss'
      ).then(action => {
        if (action === 'Retry Now') {
          vscode.commands.executeCommand('memvid.syncToCloud');
        }
      });
    } else if (result.retryable) {
      // Network error or timeout
      vscode.window.showWarningMessage(
        'Sync failed: Network error. Will retry automatically when online.',
        'Retry Now',
        'Dismiss'
      ).then(action => {
        if (action === 'Retry Now') {
          vscode.commands.executeCommand('memvid.syncToCloud');
        }
      });
    } else {
      // Other errors
      vscode.window.showErrorMessage(`Sync failed: ${result.error}`);
    }
  }

  /**
   * Prompt user to configure sync settings
   */
  async promptForConfiguration(): Promise<boolean> {
    const action = await vscode.window.showInformationMessage(
      'Cloud sync requires a Memvid API key and Memory ID. Would you like to configure them now?',
      'Configure',
      'Get API Key',
      'Cancel'
    );

    if (action === 'Get API Key') {
      vscode.env.openExternal(vscode.Uri.parse('https://memvid.com/dashboard'));
      return false;
    }

    if (action !== 'Configure') {
      return false;
    }

    // Prompt for API key
    const apiKey = await vscode.window.showInputBox({
      prompt: 'Enter your Memvid API key',
      placeHolder: 'mv2_xxxxxxxxxxxxxxxx',
      password: true,
      ignoreFocusOut: true,
    });

    if (!apiKey) {
      return false;
    }

    // Prompt for Memory ID
    const memoryId = await vscode.window.showInputBox({
      prompt: 'Enter your Memory ID (from dashboard)',
      placeHolder: 'mem_xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
      ignoreFocusOut: true,
    });

    if (!memoryId) {
      return false;
    }

    // Save to settings
    const config = this.getConfig();
    await config.update('apiKey', apiKey, vscode.ConfigurationTarget.Global);
    await config.update('memoryId', memoryId, vscode.ConfigurationTarget.Global);

    vscode.window.showInformationMessage('Cloud sync configured successfully!');
    return true;
  }

  /**
   * Clear sync configuration
   */
  async clearConfiguration(): Promise<void> {
    const config = this.getConfig();
    await config.update('apiKey', undefined, vscode.ConfigurationTarget.Global);
    await config.update('memoryId', undefined, vscode.ConfigurationTarget.Global);
    this.context.workspaceState.update('memvid.lastSynced', undefined);
    this.context.workspaceState.update('memvid.syncTicketIssuer', undefined);
    this.context.workspaceState.update('memvid.syncTicketSeq', undefined);
  }
}
