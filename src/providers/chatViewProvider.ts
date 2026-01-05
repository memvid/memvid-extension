import * as vscode from "vscode";
import { IndexService } from "../services/indexService";
import { ErrorService } from "../services/errorService";

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "memvid.chatView";

  private _view?: vscode.WebviewView;
  private _chatHistory: Array<{ role: "user" | "assistant"; content: string }> =
    [];
  private _contextCode: string = ""; // Current code context

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _indexService: IndexService,
    private readonly _context: vscode.ExtensionContext,
    private readonly _errorService?: ErrorService
  ) {}

  /**
   * Add code to context for ongoing chat
   */
  addToContext(code: string, filePath?: string): void {
    const contextLabel = filePath
      ? `\n\nFrom ${filePath}:\n\`\`\`\n${code}\n\`\`\``
      : `\n\nCode:\n\`\`\`\n${code}\n\`\`\``;
    this._contextCode += contextLabel;

    // Show chat panel
    vscode.commands.executeCommand("memvid.chatView.focus");

    // Show notification
    vscode.window.showInformationMessage(
      "Code added to context. Ask a question in the chat panel."
    );
  }

  /**
   * Ask question with code context
   */
  async askWithContext(
    question: string,
    code: string,
    filePath?: string
  ): Promise<void> {
    const contextLabel = filePath
      ? `\n\nFrom ${filePath}:\n\`\`\`\n${code}\n\`\`\``
      : `\n\nCode:\n\`\`\`\n${code}\n\`\`\``;
    const fullQuestion = `${question}${contextLabel}`;

    // Show chat panel
    await vscode.commands.executeCommand("memvid.chatView.focus");

    // Wait a bit for webview to be ready if it wasn't already visible
    if (!this._view?.visible) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    // Add to chat and ask
    await this._handleAsk(fullQuestion);
  }

  /**
   * Explain code
   */
  async explainCode(code: string, filePath?: string): Promise<void> {
    const fileInfo = filePath ? ` in ${filePath}` : "";
    const question = `Explain this code${fileInfo}:\n\n\`\`\`\n${code}\n\`\`\``;

    // Show chat panel and ensure webview is ready
    await vscode.commands.executeCommand("memvid.chatView.focus");

    // Wait a bit for webview to be ready if it wasn't already visible
    if (!this._view?.visible) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    await this._handleAsk(question);
  }

  /**
   * Find similar code
   */
  async findSimilarCode(code: string): Promise<void> {
    // Use semantic search to find similar code
    try {
      const results = await this._indexService.search(code, 10);

      if (results.length === 0) {
        vscode.window.showInformationMessage(
          "No similar code found in the codebase."
        );
        return;
      }

      // Show results in a quick pick
      const items = results.map((r) => ({
        label: r.title || r.filePath || "Unknown",
        description: r.snippet?.substring(0, 100) || "",
        detail: r.filePath,
        filePath: r.filePath,
      }));

      const selected = await vscode.window.showQuickPick(items, {
        placeHolder: "Select similar code to view",
        canPickMany: false,
      });

      if (selected && selected.filePath) {
        const uri = vscode.Uri.file(selected.filePath);
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc);
      }
    } catch (err: any) {
      vscode.window.showErrorMessage(
        `Failed to find similar code: ${err.message}`
      );
    }
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ) {
    this._view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._extensionUri],
    };

    webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

    // Restore chat history when webview becomes visible
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        this._updateChat();
      }
    });

    webviewView.webview.onDidReceiveMessage(async (data) => {
      switch (data.type) {
        case "ask":
          await this._handleAsk(data.question);
          break;
        case "search":
          await this._handleSearch(data.query);
          break;
        case "clear":
          this._chatHistory = [];
          this._contextCode = "";
          this._updateChat();
          break;
        case "index":
          await vscode.commands.executeCommand("memvid.indexWorkspace");
          break;
      }
    });

    // Initial update to show any existing chat history
    this._updateChat();
  }

  private async _handleAsk(question: string) {
    if (!question.trim()) {
      return;
    }

    // Ensure webview is ready
    if (!this._view) {
      vscode.window.showErrorMessage(
        "Chat panel is not ready. Please open it first."
      );
      return;
    }

    // Add user message to history
    this._chatHistory.push({ role: "user", content: question });
    this._updateChat();

    // Show loading state
    try {
      this._view.webview.postMessage({ type: "loading", loading: true });
    } catch (err) {
      console.error("Failed to send loading message:", err);
    }

    try {
      console.log("Asking question:", question);
      const answer = await this._indexService.ask(question);
      console.log("Received answer:", answer?.text?.substring(0, 100));

      if (!answer || !answer.text) {
        throw new Error("Received empty answer from index service");
      }

      // Add assistant response to history
      this._chatHistory.push({ role: "assistant", content: answer.text });
      this._updateChat();
    } catch (err: any) {
      console.error("Error asking question:", err);
      console.error("Error stack:", err.stack);

      // Use ErrorService if available for better error handling
      if (this._errorService) {
        await this._errorService.showError(err);
      }

      let errorMessage = err?.message || String(err);

      if (
        err?.message?.includes("No documents") ||
        err?.message?.includes("frame_count")
      ) {
        errorMessage =
          'No documents indexed yet. Click "Index Workspace" to get started.';
      } else if (
        err?.message?.includes("API key") ||
        err?.message?.includes("api key")
      ) {
        errorMessage =
          "OpenAI API key is not configured or invalid. Please set it in settings.";
      } else if (!errorMessage || errorMessage === "[object Object]") {
        errorMessage =
          "Failed to get answer. Please check the Output panel for details.";
      }

      this._chatHistory.push({
        role: "assistant",
        content: `Error: ${errorMessage}`,
      });
      this._updateChat();

      // Also show error to user
      vscode.window.showErrorMessage(`Failed to get answer: ${errorMessage}`);
    } finally {
      try {
        this._view?.webview.postMessage({ type: "loading", loading: false });
      } catch (err) {
        console.error("Failed to send loading stop message:", err);
      }
    }
  }

  private async _handleSearch(query: string, filters?: any) {
    if (!query.trim()) {
      return;
    }

    this._chatHistory.push({ role: "user", content: `🔍 Search: ${query}` });
    this._updateChat();

    this._view?.webview.postMessage({ type: "loading", loading: true });

    try {
      console.log("Handling search query:", query);
      const results = await this._indexService.search(query, 5);
      console.log("Search returned results:", results.length);

      if (results.length === 0) {
        this._chatHistory.push({
          role: "assistant",
          content:
            "No results found for your search. Try:\n- Using different keywords\n- Checking if files are indexed (see Index Stats)\n- Re-indexing your workspace",
        });
      } else {
        const resultText = results
          .map(
            (r, i) =>
              `${i + 1}. **${r.title}** (score: ${r.score.toFixed(3)})\n   ${
                r.snippet || "No snippet available"
              }`
          )
          .join("\n\n");

        this._chatHistory.push({
          role: "assistant",
          content: `Found ${results.length} results:\n\n${resultText}`,
        });
      }
      this._updateChat();
    } catch (err: any) {
      console.error("Search error in chat:", err);
      this._chatHistory.push({
        role: "assistant",
        content: `Search error: ${err.message}\n\nCheck the Output panel (View → Output → Memvid Code) for details.`,
      });
      this._updateChat();

      // Also show error notification
      if (this._errorService) {
        await this._errorService.showError(err);
      }
    } finally {
      this._view?.webview.postMessage({ type: "loading", loading: false });
    }
  }

  private _updateChat() {
    if (!this._view) {
      // Webview not ready yet, try to resolve it
      return;
    }

    try {
      this._view.webview.postMessage({
        type: "updateChat",
        messages: this._chatHistory,
      });
    } catch (err) {
      console.error("Failed to update chat:", err);
    }
  }

  public addMessage(role: "user" | "assistant", content: string) {
    this._chatHistory.push({ role, content });
    this._updateChat();
  }

  private _getHtmlForWebview(webview: vscode.Webview): string {
    return `<!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <style>
        * {
          box-sizing: border-box;
          margin: 0;
          padding: 0;
        }
        body {
          font-family: var(--vscode-font-family);
          font-size: var(--vscode-font-size);
          color: var(--vscode-foreground);
          background-color: var(--vscode-sideBar-background);
          display: flex;
          flex-direction: column;
          height: 100vh;
          overflow: hidden;
        }
        .header {
          padding: 12px;
          border-bottom: 1px solid var(--vscode-panel-border);
          display: flex;
          gap: 8px;
          flex-wrap: wrap;
        }
        .header button {
          padding: 4px 8px;
          background: var(--vscode-button-secondaryBackground);
          color: var(--vscode-button-secondaryForeground);
          border: none;
          border-radius: 3px;
          cursor: pointer;
          font-size: 11px;
        }
        .header button:hover {
          background: var(--vscode-button-secondaryHoverBackground);
        }
        .header button.primary {
          background: var(--vscode-button-background);
          color: var(--vscode-button-foreground);
        }
        .header button.primary:hover {
          background: var(--vscode-button-hoverBackground);
        }
        .chat-container {
          flex: 1;
          overflow-y: auto;
          padding: 12px;
        }
        .message {
          margin-bottom: 12px;
          padding: 8px 12px;
          border-radius: 6px;
          max-width: 95%;
          line-height: 1.5;
          white-space: pre-wrap;
          word-wrap: break-word;
        }
        .message.user {
          background: var(--vscode-button-background);
          color: var(--vscode-button-foreground);
          margin-left: auto;
        }
        .message.assistant {
          background: var(--vscode-editor-background);
          border: 1px solid var(--vscode-panel-border);
        }
        .message.error {
          background: var(--vscode-inputValidation-errorBackground);
          border: 1px solid var(--vscode-inputValidation-errorBorder);
        }
        .empty-state {
          text-align: center;
          padding: 40px 20px;
          color: var(--vscode-descriptionForeground);
        }
        .empty-state h3 {
          margin-bottom: 8px;
          color: var(--vscode-foreground);
        }
        .input-container {
          padding: 12px;
          border-top: 1px solid var(--vscode-panel-border);
          display: flex;
          gap: 8px;
        }
        .input-container input {
          flex: 1;
          padding: 8px 12px;
          background: var(--vscode-input-background);
          color: var(--vscode-input-foreground);
          border: 1px solid var(--vscode-input-border);
          border-radius: 4px;
          outline: none;
        }
        .input-container input:focus {
          border-color: var(--vscode-focusBorder);
        }
        .input-container button {
          padding: 8px 16px;
          background: var(--vscode-button-background);
          color: var(--vscode-button-foreground);
          border: none;
          border-radius: 4px;
          cursor: pointer;
        }
        .input-container button:hover {
          background: var(--vscode-button-hoverBackground);
        }
        .input-container button:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }
        .loading {
          display: none;
          padding: 8px;
          text-align: center;
          color: var(--vscode-descriptionForeground);
        }
        .loading.active {
          display: block;
        }
        .mode-toggle {
          display: flex;
          gap: 4px;
          padding: 8px 12px;
          border-bottom: 1px solid var(--vscode-panel-border);
        }
        .mode-toggle button {
          flex: 1;
          padding: 6px;
          background: transparent;
          color: var(--vscode-foreground);
          border: 1px solid var(--vscode-panel-border);
          border-radius: 4px;
          cursor: pointer;
          font-size: 12px;
        }
        .mode-toggle button.active {
          background: var(--vscode-button-background);
          color: var(--vscode-button-foreground);
          border-color: var(--vscode-button-background);
        }
      </style>
    </head>
    <body>
      <div class="header">
        <button class="primary" id="indexBtn">Index</button>
        <button id="clearBtn">Clear</button>
      </div>
      <div class="mode-toggle">
        <button id="askMode" class="active">Ask</button>
        <button id="searchMode">Search</button>
      </div>
      <div class="chat-container" id="chatContainer">
        <div class="empty-state" id="emptyState">
          <h3>Memvid Code</h3>
          <p>Ask questions about your codebase or search for code.</p>
          <p style="margin-top: 12px; font-size: 11px;">
            First, click "Index Workspace" to index your code.
          </p>
        </div>
      </div>
      <div class="loading" id="loading">Thinking...</div>
      <div class="input-container">
        <input type="text" id="input" placeholder="Ask a question..." />
        <button id="sendBtn">Send</button>
      </div>
      <script>
        const vscode = acquireVsCodeApi();
        const chatContainer = document.getElementById('chatContainer');
        const emptyState = document.getElementById('emptyState');
        const input = document.getElementById('input');
        const sendBtn = document.getElementById('sendBtn');
        const loading = document.getElementById('loading');
        const indexBtn = document.getElementById('indexBtn');
        const clearBtn = document.getElementById('clearBtn');
        const askModeBtn = document.getElementById('askMode');
        const searchModeBtn = document.getElementById('searchMode');

        let mode = 'ask';

        askModeBtn.addEventListener('click', () => {
          mode = 'ask';
          askModeBtn.classList.add('active');
          searchModeBtn.classList.remove('active');
          input.placeholder = 'Ask a question...';
        });

        searchModeBtn.addEventListener('click', () => {
          mode = 'search';
          searchModeBtn.classList.add('active');
          askModeBtn.classList.remove('active');
          input.placeholder = 'Search for code...';
        });

        function sendMessage() {
          const text = input.value.trim();
          if (!text) return;

          vscode.postMessage({ type: mode, [mode === 'ask' ? 'question' : 'query']: text });
          input.value = '';
        }

        sendBtn.addEventListener('click', sendMessage);
        
        input.addEventListener('keypress', (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
          }
        });


        indexBtn.addEventListener('click', () => {
          vscode.postMessage({ type: 'index' });
        });

        clearBtn.addEventListener('click', () => {
          vscode.postMessage({ type: 'clear' });
        });


        window.addEventListener('message', (event) => {
          const message = event.data;
          switch (message.type) {
            case 'updateChat':
              renderChat(message.messages);
              break;
            case 'loading':
              loading.classList.toggle('active', message.loading);
              sendBtn.disabled = message.loading;
              break;
          }
        });

        function renderChat(messages) {
          if (messages.length === 0) {
            chatContainer.innerHTML = '';
            chatContainer.appendChild(emptyState);
            return;
          }

          emptyState.style.display = 'none';
          chatContainer.innerHTML = messages.map(m =>
            '<div class="message ' + m.role + (m.content.startsWith('Error:') ? ' error' : '') + '">' +
            escapeHtml(m.content) +
            '</div>'
          ).join('');
          chatContainer.scrollTop = chatContainer.scrollHeight;
        }

        function escapeHtml(text) {
          const div = document.createElement('div');
          div.textContent = text;
          return div.innerHTML;
        }
      </script>
    </body>
    </html>`;
  }
}
