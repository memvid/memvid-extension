import * as vscode from 'vscode';

export class ApiKeyService {
  private context: vscode.ExtensionContext;
  private readonly SECRET_KEY = 'memvid.openaiApiKey';

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
  }

  /**
   * Get OpenAI API key from secret storage or settings (for backward compatibility)
   */
  async getApiKey(): Promise<string | undefined> {
    // First try secret storage (secure)
    try {
      const secret = await this.context.secrets.get(this.SECRET_KEY);
      if (secret) {
        return secret;
      }
    } catch (err) {
      console.error('Failed to read API key from secret storage:', err);
    }

    // Fallback to settings (for backward compatibility)
    const config = vscode.workspace.getConfiguration('memvid');
    const settingsKey = config.get<string>('openaiApiKey');
    if (settingsKey) {
      // Migrate to secret storage
      await this.setApiKey(settingsKey);
      // Clear from settings
      await config.update('openaiApiKey', undefined, vscode.ConfigurationTarget.Global);
      return settingsKey;
    }

    // Check environment variable as last resort
    return process.env.OPENAI_API_KEY;
  }

  /**
   * Set OpenAI API key in secret storage
   */
  async setApiKey(apiKey: string): Promise<void> {
    await this.context.secrets.store(this.SECRET_KEY, apiKey);
  }

  /**
   * Clear OpenAI API key from secret storage
   */
  async clearApiKey(): Promise<void> {
    await this.context.secrets.delete(this.SECRET_KEY);
  }

  /**
   * Check if API key is configured
   */
  async hasApiKey(): Promise<boolean> {
    const key = await this.getApiKey();
    return !!key;
  }

  /**
   * Validate API key format (basic validation)
   */
  isValidFormat(apiKey: string): boolean {
    // OpenAI API keys start with "sk-" and are typically 51 characters
    // But we'll be lenient and just check for "sk-" prefix
    return apiKey.trim().startsWith('sk-') && apiKey.trim().length >= 20;
  }

  /**
   * Validate API key by making a test request (optional, can be slow)
   */
  async validateApiKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
    if (!this.isValidFormat(apiKey)) {
      return { valid: false, error: 'Invalid API key format. OpenAI keys start with "sk-"' };
    }

    // Basic format validation is enough for now
    // Full validation would require an API call which is slow
    return { valid: true };
  }

  /**
   * Prompt user to set API key
   */
  async promptForApiKey(): Promise<boolean> {
    const action = await vscode.window.showInformationMessage(
      'OpenAI API key is required for Q&A features. Would you like to set it now?',
      'Set API Key',
      'Get API Key',
      'Cancel'
    );

    if (action === 'Get API Key') {
      vscode.env.openExternal(vscode.Uri.parse('https://platform.openai.com/api-keys'));
      return false;
    }

    if (action !== 'Set API Key') {
      return false;
    }

    const apiKey = await vscode.window.showInputBox({
      prompt: 'Enter your OpenAI API key',
      placeHolder: 'sk-...',
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) => {
        if (!value || value.trim().length === 0) {
          return 'API key cannot be empty';
        }
        if (!value.trim().startsWith('sk-')) {
          return 'OpenAI API keys start with "sk-"';
        }
        if (value.trim().length < 20) {
          return 'API key seems too short';
        }
        return null;
      }
    });

    if (!apiKey) {
      return false;
    }

    // Validate format
    const validation = await this.validateApiKey(apiKey);
    if (!validation.valid) {
      vscode.window.showErrorMessage(`Invalid API key: ${validation.error}`);
      return false;
    }

    // Store in secret storage
    await this.setApiKey(apiKey.trim());

    vscode.window.showInformationMessage('OpenAI API key saved securely!');
    return true;
  }
}
