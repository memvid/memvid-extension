import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { create, use } from "@memvid/sdk";

export interface IndexStats {
  frameCount: number;
  sizeBytes: number;
  lastIndexed?: Date;
  fileCount?: number;
}

export interface FileMetadata {
  filePath: string;
  hash: string;
  mtime: number; // Modification time
  size: number;
}

export interface SearchResult {
  title: string;
  snippet: string;
  score: number;
  filePath?: string;
  lineNumber?: number;
}


export interface AskResult {
  text: string;
  context: string[];
  sources: Array<{
    title: string;
    filePath?: string;
  }>;
}

export class IndexService {
  private mv: any = null;
  private context: vscode.ExtensionContext;
  private indexPath: string = "";
  private isIndexing: boolean = false;
  private fileWatcher: vscode.FileSystemWatcher | null = null;

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
  }

  private getConfig() {
    return vscode.workspace.getConfiguration("memvid");
  }

  private async getIndexPath(folderUri?: vscode.Uri): Promise<string> {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
      throw new Error("No workspace folder open");
    }

    const config = this.getConfig();
    const relativePath =
      config.get<string>("indexPath") || ".memvid/codebase.mv2";
    
    // Use provided folder or first folder
    const targetFolder = folderUri || workspaceFolders[0].uri;
    const fullPath = path.join(targetFolder.fsPath, relativePath);

    // Ensure directory exists
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    return fullPath;
  }

  async ensureOpen(): Promise<void> {
    if (this.mv) {
      return;
    }

    this.indexPath = await this.getIndexPath();

    if (fs.existsSync(this.indexPath)) {
      this.mv = await use("basic", this.indexPath, { mode: "open" });
    } else {
      this.mv = await create(this.indexPath);
    }
  }

  async close(): Promise<void> {
    if (this.mv) {
      try {
        // Check if index file exists before trying to seal
        if (this.indexPath && fs.existsSync(this.indexPath)) {
          await this.mv.seal();
        } else {
          // File doesn't exist, just clear the reference
          console.log('Index file does not exist, skipping seal');
        }
      } catch (err: any) {
        // If seal fails (e.g., file was deleted), just log and continue
        console.warn('Failed to seal index (file may have been deleted):', err.message);
      } finally {
        this.mv = null;
      }
    }
    this.stopFileWatcher();
  }

  /**
   * Start file watcher to detect changes
   */
  private startFileWatcher(): void {
    this.stopFileWatcher();

    const config = this.getConfig();
    const includePatterns = config.get<string[]>("includePatterns") || [];

    // Watch for file changes
    this.fileWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(
        vscode.workspace.workspaceFolders?.[0] || "",
        `{${includePatterns.join(",")}}`
      )
    );

    this.fileWatcher.onDidChange(async (uri) => {
      // Mark file as changed in tracked files
      const tracked = this.getTrackedFiles();
      const metadata = await this.getFileMetadata(uri);
      if (metadata) {
        // Invalidate the hash to force re-index
        tracked.set(uri.fsPath, { ...metadata, hash: "" });
        this.saveTrackedFiles(tracked);
        this.showIndexOutdatedWarning();
      }
    });

    this.fileWatcher.onDidCreate(async (uri) => {
      // New file - will be indexed on next index
      this.showIndexOutdatedWarning();
    });

    this.fileWatcher.onDidDelete((uri) => {
      // File deleted - remove from tracked
      const tracked = this.getTrackedFiles();
      tracked.delete(uri.fsPath);
      this.saveTrackedFiles(tracked);
      this.showIndexOutdatedWarning();
    });
  }

  /**
   * Stop file watcher
   */
  private stopFileWatcher(): void {
    if (this.fileWatcher) {
      this.fileWatcher.dispose();
      this.fileWatcher = null;
    }
  }

  /**
   * Show warning that index is outdated
   */
  private showIndexOutdatedWarning(): void {
    // Don't show warning if indexing is already in progress
    if (this.isIndexing) {
      return;
    }

    // Only show once per session to avoid spam
    const lastWarning = this.context.workspaceState.get<number>(
      "memvid.lastOutdatedWarning"
    );
    const now = Date.now();
    if (lastWarning && now - lastWarning < 60000) {
      // Already warned in last minute
      return;
    }

    this.context.workspaceState.update("memvid.lastOutdatedWarning", now);

    vscode.window
      .showWarningMessage(
        "Index may be outdated. Some files have changed.",
        "Re-index Now",
        "Later"
      )
      .then((action) => {
        if (action === "Re-index Now") {
          // Force full re-index when triggered from warning
          vscode.commands.executeCommand("memvid.indexWorkspace", true);
        }
      });
  }

  /**
   * Process a single file and return document or null if skipped
   */
  private async processFile(
    file: vscode.Uri,
    maxFileSize: number,
    embeddingModel: string
  ): Promise<{
        title: string;
        label: string;
        text: string;
        metadata: Record<string, any>;
        enableEmbedding?: boolean;
        embeddingModel?: string;
  } | null> {
        const relativePath = vscode.workspace.asRelativePath(file);

        try {
          const stat = await vscode.workspace.fs.stat(file);

          if (stat.size > maxFileSize) {
        return null; // Will be counted as skipped
          }

          const content = await vscode.workspace.fs.readFile(file);
      // Use TextDecoder instead of Buffer to avoid deprecation warnings
      const text = new TextDecoder("utf-8", { fatal: false }).decode(content);

          // Skip binary files
      if (text.includes("\0")) {
        return null; // Will be counted as skipped
          }

          const ext = path.extname(file.fsPath).slice(1);
          const fileName = path.basename(file.fsPath);


      return {
            title: relativePath,
        label: ext || "file",
            text: text,
            metadata: {
              filePath: file.fsPath,
              relativePath: relativePath,
              fileName: fileName,
              size: stat.size,
            },
            enableEmbedding: true,
        embeddingModel: embeddingModel,
      };
    } catch (err: any) {
      // Re-throw with context for error handling
      throw new Error(`Failed to index ${relativePath}: ${err.message}`);
    }
  }

  /**
   * Process files in parallel with concurrency limit
   * Returns documents and errors separately
   */
  private async processFilesInParallel(
    files: vscode.Uri[],
    concurrency: number,
    maxFileSize: number,
    embeddingModel: string,
    onProgress?: (processed: number, total: number) => void
  ): Promise<{
    documents: Array<{
      title: string;
      label: string;
      text: string;
      metadata: Record<string, any>;
      enableEmbedding?: boolean;
      embeddingModel?: string;
    }>;
    errors: string[];
  }> {
    const documents: Array<{
      title: string;
      label: string;
      text: string;
      metadata: Record<string, any>;
      enableEmbedding?: boolean;
      embeddingModel?: string;
    }> = [];
    const errors: string[] = [];
    let processed = 0;

    // Process files in batches with concurrency limit
    for (let i = 0; i < files.length; i += concurrency) {
      const batch = files.slice(i, i + concurrency);

      const batchResults = await Promise.allSettled(
        batch.map((file) => this.processFile(file, maxFileSize, embeddingModel))
      );

      // Process results - handle both success and failure
      for (let j = 0; j < batchResults.length; j++) {
        const result = batchResults[j];
        const file = batch[j];

        if (result.status === "fulfilled") {
          if (result.value !== null) {
            documents.push(result.value);
          }
          // null means skipped (too large or binary), don't add to errors
        } else {
          // Error occurred during processing
          const relativePath = vscode.workspace.asRelativePath(file);
          errors.push(
            result.reason?.message ||
              `Failed to index ${relativePath}: ${result.reason}`
          );
        }
      }

      processed += batch.length;
      onProgress?.(processed, files.length);
    }

    return { documents, errors };
  }

  /**
   * Split array into chunks of specified size
   */
  private chunkArray<T>(array: T[], chunkSize: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < array.length; i += chunkSize) {
      chunks.push(array.slice(i, i + chunkSize));
    }
    return chunks;
  }

  /**
   * Get file hash for change detection
   */
  private async getFileHash(fileUri: vscode.Uri): Promise<string> {
    try {
      const content = await vscode.workspace.fs.readFile(fileUri);
      return crypto.createHash("sha256").update(content).digest("hex");
    } catch {
      return "";
    }
  }

  /**
   * Get file metadata (hash, mtime, size)
   */
  private async getFileMetadata(
    fileUri: vscode.Uri
  ): Promise<FileMetadata | null> {
    try {
      const stat = await vscode.workspace.fs.stat(fileUri);
      const hash = await this.getFileHash(fileUri);
      return {
        filePath: fileUri.fsPath,
        hash,
        mtime: stat.mtime,
        size: stat.size,
      };
    } catch {
      return null;
    }
  }

  /**
   * Get tracked file metadata from workspace state
   * 
   * Performance note: For very large codebases (10k+ files), loading all tracked
   * files into memory may be slow. The current implementation uses a Map which is
   * efficient for typical codebases. Future optimization could include:
   * - Lazy loading or pagination
   * - Using a database instead of workspace state
   * - Caching frequently accessed files
   */
  private getTrackedFiles(): Map<string, FileMetadata> {
    const tracked = this.context.workspaceState.get<
      Record<string, FileMetadata>
    >("memvid.trackedFiles", {});
    return new Map(Object.entries(tracked));
  }

  /**
   * Save tracked file metadata to workspace state
   */
  private saveTrackedFiles(tracked: Map<string, FileMetadata>): void {
    const obj = Object.fromEntries(tracked);
    this.context.workspaceState.update("memvid.trackedFiles", obj);
  }

  /**
   * Determine which files need to be indexed (new, modified, or deleted)
   */
  private async determineFileChanges(
    currentFiles: vscode.Uri[],
    trackedFiles: Map<string, FileMetadata>
  ): Promise<{
    toIndex: vscode.Uri[];
    toRemove: string[];
    unchanged: number;
  }> {
    const toIndex: vscode.Uri[] = [];
    const toRemove: string[] = [];
    let unchanged = 0;

    // Check current files
    for (const file of currentFiles) {
      const filePath = file.fsPath;
      const tracked = trackedFiles.get(filePath);

      if (!tracked) {
        // New file
        toIndex.push(file);
      } else {
        // Check if file changed
        const current = await this.getFileMetadata(file);
        if (!current) {
          // File no longer exists, mark for removal
          toRemove.push(filePath);
        } else if (
          current.hash !== tracked.hash ||
          current.mtime !== tracked.mtime
        ) {
          // File modified
          toIndex.push(file);
        } else {
          // File unchanged
          unchanged++;
        }
      }
    }

    // Find deleted files (in tracked but not in current)
    const currentPaths = new Set(currentFiles.map((f) => f.fsPath));
    for (const [filePath] of trackedFiles) {
      if (!currentPaths.has(filePath)) {
        toRemove.push(filePath);
      }
    }

    return { toIndex, toRemove, unchanged };
  }

  /**
   * Remove files from index (by file path pattern)
   * 
   * Note: The @memvid/sdk does not currently support direct deletion of documents.
   * Deleted files are removed from the tracked files list, but their entries remain
   * in the index until the next full re-index. This is an SDK limitation.
   * 
   * To fully clean up deleted files, users can:
   * 1. Disable incremental indexing and run a full re-index
   * 2. Clear the index and re-index from scratch
   * 
   * The tracked files list is updated immediately to prevent re-indexing deleted files.
   */
  private async removeFilesFromIndex(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0 || !this.mv) {
      return;
    }

    // SDK limitation: No direct delete method available
    // Files are removed from tracking, but remain in index until full re-index
    // This is acceptable for MVP - deleted files won't be re-indexed and will
    // be cleaned up on next full index (when incrementalIndexing is disabled)
  }

  async indexWorkspace(
    progressCallback?: (message: string, increment?: number) => void,
    cancellationToken?: vscode.CancellationToken,
    forceFullReindex?: boolean
  ): Promise<{ indexed: number; skipped: number; errors: string[] }> {
    if (this.isIndexing) {
      throw new Error("Indexing already in progress");
    }

    this.isIndexing = true;
    const errors: string[] = [];
    let indexed = 0;
    let skipped = 0;

    // Stop file watcher during indexing to avoid false warnings
    this.stopFileWatcher();
    
    // Clear any pending outdated warnings
    this.context.workspaceState.update("memvid.lastOutdatedWarning", undefined);

    try {
      this.indexPath = await this.getIndexPath();
      const config = this.getConfig();
      // If forceFullReindex is true, disable incremental indexing
      const incremental = forceFullReindex ? false : (config.get<boolean>("incrementalIndexing") !== false); // Default to true

      // Check if we should do incremental indexing
      let trackedFiles = this.getTrackedFiles();
      const hasExistingIndex = fs.existsSync(this.indexPath);
      const hasTrackedFiles = trackedFiles.size > 0;

      if (incremental && hasExistingIndex && hasTrackedFiles) {
        // Incremental indexing: open existing index
        // Only close if we have an open index
        if (this.mv) {
          await this.close();
        }
        this.mv = await use("basic", this.indexPath, { mode: "open" });
      } else {
        // Full indexing: create fresh index
        // Only close if we have an open index
        if (this.mv) {
          await this.close();
        }
        if (fs.existsSync(this.indexPath)) {
          fs.unlinkSync(this.indexPath);
        }
        this.mv = await create(this.indexPath);
        // Clear tracked files for fresh start
        this.context.workspaceState.update("memvid.trackedFiles", {});
        trackedFiles = new Map();
      }

      const includePatterns = config.get<string[]>("includePatterns") || [];
      const excludePatterns = config.get<string[]>("excludePatterns") || [];
      const maxFileSize = config.get<number>("maxFileSize") || 100000;
      const embeddingModel =
        config.get<string>("embeddingModel") || "bge-small";
      const batchSize = config.get<number>("batchSize") || 100;
      const parallelReads = config.get<number>("parallelReads") || 10;

      progressCallback?.("Scanning workspace for files...", 0);

      // Find all matching files
      const allFiles = await vscode.workspace.findFiles(
        `{${includePatterns.join(",")}}`,
        `{${excludePatterns.join(",")}}`
      );

      // Determine which files need indexing (incremental mode)
      let files: vscode.Uri[] = allFiles;
      let filesToRemove: string[] = [];
      let unchangedCount = 0;
      let currentTrackedFiles = trackedFiles;

      if (incremental && currentTrackedFiles.size > 0) {
        progressCallback?.("Comparing files with previous index...", 2);
        const changes = await this.determineFileChanges(
          allFiles,
          currentTrackedFiles
        );
        files = changes.toIndex;
        filesToRemove = changes.toRemove;
        unchangedCount = changes.unchanged;

        progressCallback?.(
          `Found ${files.length} files to index (${unchangedCount} unchanged, ${filesToRemove.length} deleted)`,
          5
        );

        // Remove deleted files from tracked list
        if (filesToRemove.length > 0) {
          for (const filePath of filesToRemove) {
            currentTrackedFiles.delete(filePath);
          }
          this.saveTrackedFiles(currentTrackedFiles);
        }
      } else {
        progressCallback?.(`Found ${files.length} files to index`, 5);
      }

      // Check for cancellation after file scanning
      if (cancellationToken?.isCancellationRequested) {
        await this.close();
        if (fs.existsSync(this.indexPath)) {
          fs.unlinkSync(this.indexPath);
        }
        this.context.workspaceState.update("memvid.lastIndexed", undefined);
        this.context.workspaceState.update("memvid.fileCount", undefined);
        throw new Error("Indexing cancelled");
      }

      if (files.length === 0) {
        progressCallback?.("No files to index", 100);
        return { indexed: 0, skipped: 0, errors: [] };
      }

      // Calculate number of chunks
      const totalChunks = Math.ceil(files.length / batchSize);
      let currentChunk = 0;

      // Process files in chunks to avoid memory issues
      const fileChunks = this.chunkArray(files, batchSize);

      for (const fileChunk of fileChunks) {
        // Check for cancellation before processing each batch
        if (cancellationToken?.isCancellationRequested) {
          // Clean up partial index on cancellation
          await this.close();
          if (fs.existsSync(this.indexPath)) {
            fs.unlinkSync(this.indexPath);
          }
          this.context.workspaceState.update("memvid.lastIndexed", undefined);
          this.context.workspaceState.update("memvid.fileCount", undefined);
          throw new Error("Indexing cancelled");
        }

        currentChunk++;
        const chunkProgress = 5 + (currentChunk / totalChunks) * 85;

        progressCallback?.(
          `Batch ${currentChunk}/${totalChunks}: Processing ${fileChunk.length} files...`,
          chunkProgress
        );

        // Check for cancellation before processing files
        if (cancellationToken?.isCancellationRequested) {
          // Clean up partial index on cancellation
          await this.close();
          if (fs.existsSync(this.indexPath)) {
            fs.unlinkSync(this.indexPath);
          }
          this.context.workspaceState.update("memvid.lastIndexed", undefined);
          this.context.workspaceState.update("memvid.fileCount", undefined);
          throw new Error("Indexing cancelled");
        }

        // Process files in parallel with concurrency limit
        const { documents: validDocuments, errors: chunkErrors } =
          await this.processFilesInParallel(
            fileChunk,
            parallelReads,
            maxFileSize,
            embeddingModel,
            (processed, total) => {
              const batchProgress =
                chunkProgress + (processed / total) * (85 / totalChunks);
              progressCallback?.(
                `Batch ${currentChunk}/${totalChunks}: ${processed}/${total} files processed`,
                batchProgress
              );
            }
          );

        // Count indexed and skipped files
        indexed += validDocuments.length;
        skipped +=
          fileChunk.length - validDocuments.length - chunkErrors.length;
        errors.push(...chunkErrors);

        // Check for cancellation before ingesting
        if (cancellationToken?.isCancellationRequested) {
          // Clean up partial index on cancellation
          await this.close();
          if (fs.existsSync(this.indexPath)) {
            fs.unlinkSync(this.indexPath);
          }
          this.context.workspaceState.update("memvid.lastIndexed", undefined);
          this.context.workspaceState.update("memvid.fileCount", undefined);
          throw new Error("Indexing cancelled");
        }

        // Ingest this chunk into memory
        if (validDocuments.length > 0) {
          progressCallback?.(
            `Batch ${currentChunk}/${totalChunks}: Ingesting ${validDocuments.length} documents...`,
            chunkProgress + (85 / totalChunks) * 0.8
          );
          await this.mv.putMany(validDocuments);
        }
      }

      progressCallback?.("Indexing complete!", 100);

      // Update tracked files metadata
      if (incremental) {
        // Update metadata for newly indexed files
        for (const file of files) {
          const metadata = await this.getFileMetadata(file);
          if (metadata) {
            currentTrackedFiles.set(file.fsPath, metadata);
          }
        }
        this.saveTrackedFiles(currentTrackedFiles);
      } else {
        // Full index: track all indexed files
        const newTracked = new Map<string, FileMetadata>();
        for (const file of files) {
          const metadata = await this.getFileMetadata(file);
          if (metadata) {
            newTracked.set(file.fsPath, metadata);
          }
        }
        this.saveTrackedFiles(newTracked);
      }

      // Store last indexed time
      this.context.workspaceState.update(
        "memvid.lastIndexed",
        new Date().toISOString()
      );
      this.context.workspaceState.update(
        "memvid.fileCount",
        indexed + (incremental ? unchangedCount : 0)
      );
      this.context.workspaceState.update(
        "memvid.lastOutdatedWarning",
        undefined
      );

      return { indexed, skipped, errors };
    } finally {
      this.isIndexing = false;
      // Always restart file watcher after indexing completes (or fails/cancelled)
      // This ensures we can detect future file changes
      this.startFileWatcher();
    }
  }

  async search(query: string, k: number = 10): Promise<SearchResult[]> {
    await this.ensureOpen();

    console.log('Searching with query:', query, 'k:', k);
    
    try {
      const results = await this.mv.find(query, { k });
      
      console.log('SDK find returned:', {
        hasResults: !!results,
        resultsType: typeof results,
        resultsKeys: results ? Object.keys(results) : [],
        hasHits: results?.hits !== undefined,
        hitsLength: results?.hits?.length,
        hitsType: Array.isArray(results?.hits) ? 'array' : typeof results?.hits,
        totalHits: results?.total_hits,
        tookMs: results?.took_ms,
        engine: results?.engine,
        query: results?.query
      });

      if (!results) {
        console.warn('SDK find returned null/undefined');
        return [];
      }

      // Handle different possible result structures
      const hits = results.hits || results.results || results || [];
      
      if (!Array.isArray(hits)) {
        console.error('Hits is not an array:', hits);
        return [];
      }

      if (hits.length === 0) {
        console.log('No hits found for query:', query);
        console.log('Diagnostic info:', {
          totalHits: results.total_hits,
          tookMs: results.took_ms,
          engine: results.engine,
          hasEmbeddings: 'Check if embeddings were generated during indexing'
        });
        
        // If total_hits > 0 but hits is empty, there might be a pagination issue
        if (results.total_hits > 0 && hits.length === 0) {
          console.warn('total_hits > 0 but hits array is empty - possible pagination issue');
        }
        
        return [];
      }

      const searchResults = hits.map((hit: any) => {
        console.log('Processing hit:', {
          hasTitle: !!hit.title,
          hasSnippet: !!hit.snippet,
          hasScore: hit.score !== undefined,
          hasMetadata: !!hit.metadata,
          hitKeys: Object.keys(hit)
        });

        return {
          title: hit.title || hit.name || hit.filePath || 'Unknown',
          snippet: hit.snippet || hit.text || hit.content || '',
          score: hit.score || 0,
          filePath: hit.metadata?.filePath || hit.filePath,
          lineNumber: hit.metadata?.lineNumber || hit.lineNumber,
        };
      });

      console.log('Returning search results:', searchResults.length);
      return searchResults;
    } catch (err: any) {
      console.error('Search error:', err);
      console.error('Search error stack:', err.stack);
      throw new Error(`Search failed: ${err.message}`);
    }
  }

  async ask(question: string, k: number = 6): Promise<AskResult> {
    await this.ensureOpen();

    // Ensure OpenAI API key is set in environment for SDK
    await this.ensureApiKeyInEnvironment();

    const config = this.getConfig();
    const model = config.get<string>("llmModel") || "openai:gpt-4o-mini";

    console.log('Calling SDK ask with:', { question: question.substring(0, 50), model, k });
    console.log('OPENAI_API_KEY set:', !!process.env.OPENAI_API_KEY);
    
    const answer = await this.mv.ask(question, { model, k });

    console.log('SDK ask returned:', {
      hasAnswer: !!answer,
      answerType: typeof answer,
      answerKeys: answer ? Object.keys(answer) : [],
      hasText: answer?.text !== undefined,
      textLength: answer?.text?.length,
      textPreview: answer?.text?.substring(0, 100)
    });

    if (!answer) {
      throw new Error('SDK ask method returned null or undefined');
    }

    // Handle different possible answer structures
    const text = answer.text || answer.response || answer.answer || answer.content;
    
    if (!text) {
      console.error('Answer object structure:', JSON.stringify(answer, null, 2));
      throw new Error(`SDK returned answer without text field. Available keys: ${Object.keys(answer).join(', ')}`);
    }

    return {
      text: String(text),
      context: answer.context || answer.contexts || [],
      sources: answer.sources || [],
    };
  }

  /**
   * Ensure OpenAI API key is set in environment variable for SDK
   */
  private async ensureApiKeyInEnvironment(): Promise<void> {
    // If already set, don't override
    if (process.env.OPENAI_API_KEY) {
      return;
    }

    // Try to get from secret storage
    try {
      const apiKey = await this.context.secrets.get('memvid.openaiApiKey');
      if (apiKey) {
        process.env.OPENAI_API_KEY = apiKey;
        return;
      }
    } catch (err) {
      console.error('Failed to get API key from secret storage:', err);
    }

    // Try to get from settings (backward compatibility)
    const config = this.getConfig();
    const settingsKey = config.get<string>('openaiApiKey');
    if (settingsKey) {
      process.env.OPENAI_API_KEY = settingsKey;
      return;
    }

    // Check if already in environment
    if (process.env.OPENAI_API_KEY) {
      return;
    }

    // If not found, throw error
    throw new Error('OpenAI API key is not configured. Please set it using "Set OpenAI API Key" command.');
  }

  async getStats(): Promise<IndexStats> {
    try {
      await this.ensureOpen();
      const stats = await this.mv.stats();

      const lastIndexed =
        this.context.workspaceState.get<string>("memvid.lastIndexed");
      const fileCount =
        this.context.workspaceState.get<number>("memvid.fileCount");

      return {
        frameCount: stats.frame_count || 0,
        sizeBytes: stats.size_bytes || 0,
        lastIndexed: lastIndexed ? new Date(lastIndexed) : undefined,
        fileCount: fileCount,
      };
    } catch {
      return {
        frameCount: 0,
        sizeBytes: 0,
      };
    }
  }

  async clearIndex(): Promise<void> {
    await this.close();

    const indexPath = await this.getIndexPath();
    if (fs.existsSync(indexPath)) {
      fs.unlinkSync(indexPath);
    }

    this.context.workspaceState.update("memvid.lastIndexed", undefined);
    this.context.workspaceState.update("memvid.fileCount", undefined);
    this.context.workspaceState.update("memvid.trackedFiles", {});
  }

  isReady(): boolean {
    return this.mv !== null;
  }

  getIsIndexing(): boolean {
    return this.isIndexing;
  }

  /**
   * Get the underlying memory instance for advanced operations (like sync)
   */
  getMemoryInstance(): any {
    return this.mv;
  }
}
