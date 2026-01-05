import * as vscode from 'vscode';

export enum ErrorCode {
  // Indexing errors
  INDEXING_IN_PROGRESS = 'INDEXING_IN_PROGRESS',
  NO_WORKSPACE = 'NO_WORKSPACE',
  INDEX_NOT_FOUND = 'INDEX_NOT_FOUND',
  INDEXING_FAILED = 'INDEXING_FAILED',
  INDEXING_CANCELLED = 'INDEXING_CANCELLED',
  
  // API Key errors
  API_KEY_MISSING = 'API_KEY_MISSING',
  API_KEY_INVALID = 'API_KEY_INVALID',
  
  // Search/Query errors
  NO_DOCUMENTS_INDEXED = 'NO_DOCUMENTS_INDEXED',
  SEARCH_FAILED = 'SEARCH_FAILED',
  QUERY_FAILED = 'QUERY_FAILED',
  
  // Sync errors
  SYNC_NOT_CONFIGURED = 'SYNC_NOT_CONFIGURED',
  SYNC_FAILED = 'SYNC_FAILED',
  SYNC_AUTH_ERROR = 'SYNC_AUTH_ERROR',
  SYNC_CONFLICT = 'SYNC_CONFLICT',
  SYNC_NETWORK_ERROR = 'SYNC_NETWORK_ERROR',
  
  // File errors
  FILE_READ_ERROR = 'FILE_READ_ERROR',
  FILE_TOO_LARGE = 'FILE_TOO_LARGE',
  
  // Generic
  UNKNOWN_ERROR = 'UNKNOWN_ERROR'
}

export interface ErrorInfo {
  code: ErrorCode;
  message: string;
  originalError?: any;
  suggestions?: string[];
  actions?: Array<{ label: string; command: string }>;
}

export class ErrorService {
  private outputChannel: vscode.OutputChannel;
  private context: vscode.ExtensionContext;

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.outputChannel = vscode.window.createOutputChannel('Memvid Code');
  }

  /**
   * Parse error and create ErrorInfo
   */
  parseError(error: any): ErrorInfo {
    const message = error?.message || String(error);
    const lowerMessage = message.toLowerCase();

    // Indexing errors
    if (message.includes('Indexing already in progress') || message.includes('indexing is already')) {
      return {
        code: ErrorCode.INDEXING_IN_PROGRESS,
        message: 'Indexing is already in progress',
        originalError: error,
        suggestions: ['Wait for the current indexing to complete', 'Cancel the current indexing operation'],
      };
    }

    if (message.includes('No workspace folder open') || message.includes('No workspace')) {
      return {
        code: ErrorCode.NO_WORKSPACE,
        message: 'No workspace folder is open',
        originalError: error,
        suggestions: ['Open a workspace folder first', 'File > Open Folder...'],
        actions: [{ label: 'Open Folder', command: 'workbench.action.files.openFolder' }],
      };
    }

    if (message.includes('No documents') || message.includes('frame_count') || message.includes('not indexed')) {
      return {
        code: ErrorCode.NO_DOCUMENTS_INDEXED,
        message: 'No documents indexed yet',
        originalError: error,
        suggestions: ['Index your workspace first', 'Run "Index Workspace" command'],
        actions: [{ label: 'Index Workspace', command: 'memvid.indexWorkspace' }],
      };
    }

    // API Key errors
    if (lowerMessage.includes('api key') && (lowerMessage.includes('missing') || lowerMessage.includes('not set'))) {
      return {
        code: ErrorCode.API_KEY_MISSING,
        message: 'OpenAI API key is not configured',
        originalError: error,
        suggestions: ['Set your OpenAI API key', 'Use the "Set OpenAI API Key" command'],
        actions: [{ label: 'Set API Key', command: 'memvid.setApiKey' }],
      };
    }

    if (lowerMessage.includes('api key') && (lowerMessage.includes('invalid') || lowerMessage.includes('authentication'))) {
      return {
        code: ErrorCode.API_KEY_INVALID,
        message: 'OpenAI API key is invalid',
        originalError: error,
        suggestions: ['Check your API key format', 'Get a new key from OpenAI'],
        actions: [
          { label: 'Set API Key', command: 'memvid.setApiKey' },
          { label: 'Get API Key', command: 'openai.apiKeys' },
        ],
      };
    }

    // Sync errors
    if (lowerMessage.includes('sync not configured') || lowerMessage.includes('api key and memory id')) {
      return {
        code: ErrorCode.SYNC_NOT_CONFIGURED,
        message: 'Cloud sync is not configured',
        originalError: error,
        suggestions: ['Configure cloud sync', 'Set API key and Memory ID'],
        actions: [{ label: 'Configure Sync', command: 'memvid.configureSync' }],
      };
    }

    if (lowerMessage.includes('401') || lowerMessage.includes('unauthorized') || lowerMessage.includes('authentication error')) {
      return {
        code: ErrorCode.SYNC_AUTH_ERROR,
        message: 'Authentication failed',
        originalError: error,
        suggestions: ['Check your API key', 'Reconfigure cloud sync'],
        actions: [{ label: 'Reconfigure Sync', command: 'memvid.configureSync' }],
      };
    }

    // Network errors
    if (lowerMessage.includes('network') || lowerMessage.includes('timeout') || lowerMessage.includes('econnrefused')) {
      return {
        code: ErrorCode.SYNC_NETWORK_ERROR,
        message: 'Network error occurred',
        originalError: error,
        suggestions: ['Check your internet connection', 'Retry the operation'],
        actions: [{ label: 'Retry', command: 'memvid.syncToCloud' }],
      };
    }

    // File errors
    if (lowerMessage.includes('file') && lowerMessage.includes('too large')) {
      return {
        code: ErrorCode.FILE_TOO_LARGE,
        message: 'File is too large to index',
        originalError: error,
        suggestions: ['Increase maxFileSize setting', 'Exclude large files from indexing'],
      };
    }

    // Generic error
    return {
      code: ErrorCode.UNKNOWN_ERROR,
      message: message,
      originalError: error,
      suggestions: ['Check the output channel for details', 'Report the issue if it persists'],
    };
  }

  /**
   * Show error to user with actionable suggestions
   */
  async showError(error: any, showOutputChannel: boolean = true): Promise<void> {
    const errorInfo = this.parseError(error);
    
    // Log to output channel
    this.logError(errorInfo);

    // Build message with suggestions
    let fullMessage = errorInfo.message;
    if (errorInfo.suggestions && errorInfo.suggestions.length > 0) {
      fullMessage += '\n\nSuggestions:\n' + errorInfo.suggestions.map(s => `• ${s}`).join('\n');
    }

    // Show error with actions
    const actionLabels = errorInfo.actions?.map(a => a.label) || [];
    actionLabels.push('Show Details', 'Report Issue', 'Dismiss');

    const action = await vscode.window.showErrorMessage(fullMessage, ...actionLabels);

    if (action === 'Show Details') {
      this.outputChannel.show();
    } else if (action === 'Report Issue') {
      vscode.commands.executeCommand('memvid.reportIssue');
    } else if (action && errorInfo.actions) {
      const actionInfo = errorInfo.actions.find(a => a.label === action);
      if (actionInfo) {
        vscode.commands.executeCommand(actionInfo.command);
      }
    }
  }

  /**
   * Show warning with suggestions
   */
  async showWarning(error: any): Promise<string | undefined> {
    const errorInfo = this.parseError(error);
    this.logError(errorInfo);

    const actionLabels = errorInfo.actions?.map(a => a.label) || [];
    actionLabels.push('Dismiss');

    return vscode.window.showWarningMessage(errorInfo.message, ...actionLabels);
  }

  /**
   * Log error to output channel
   */
  logError(errorInfo: ErrorInfo): void {
    const timestamp = new Date().toISOString();
    this.outputChannel.appendLine(`[${timestamp}] Error: ${errorInfo.code}`);
    this.outputChannel.appendLine(`Message: ${errorInfo.message}`);
    
    if (errorInfo.originalError) {
      this.outputChannel.appendLine(`Original Error: ${errorInfo.originalError.message || String(errorInfo.originalError)}`);
      if (errorInfo.originalError.stack) {
        this.outputChannel.appendLine(`Stack: ${errorInfo.originalError.stack}`);
      }
    }

    if (errorInfo.suggestions) {
      this.outputChannel.appendLine(`Suggestions: ${errorInfo.suggestions.join('; ')}`);
    }

    this.outputChannel.appendLine('---');
  }

  /**
   * Log info message
   */
  logInfo(message: string): void {
    const timestamp = new Date().toISOString();
    this.outputChannel.appendLine(`[${timestamp}] Info: ${message}`);
  }

  /**
   * Show output channel
   */
  showOutputChannel(): void {
    this.outputChannel.show();
  }

  /**
   * Get error report for issue reporting
   */
  getErrorReport(errorInfo: ErrorInfo): string {
    return `
## Error Report

**Error Code:** ${errorInfo.code}
**Message:** ${errorInfo.message}

**Suggestions:**
${errorInfo.suggestions?.map(s => `- ${s}`).join('\n') || 'None'}

**Original Error:**
\`\`\`
${errorInfo.originalError?.message || String(errorInfo.originalError)}
\`\`\`

**Stack Trace:**
\`\`\`
${errorInfo.originalError?.stack || 'N/A'}
\`\`\`
`;
  }
}
