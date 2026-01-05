import * as vscode from 'vscode';
import { IndexService, IndexStats } from '../services/indexService';
import { ApiKeyService } from '../services/apiKeyService';

export class StatsViewProvider implements vscode.TreeDataProvider<StatItem> {
  private _onDidChangeTreeData: vscode.EventEmitter<StatItem | undefined | void> =
    new vscode.EventEmitter<StatItem | undefined | void>();
  readonly onDidChangeTreeData: vscode.Event<StatItem | undefined | void> =
    this._onDidChangeTreeData.event;

  constructor(
    private readonly indexService: IndexService,
    private readonly apiKeyService?: ApiKeyService
  ) {}

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: StatItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: StatItem): Promise<StatItem[]> {
    if (element) {
      return [];
    }

    try {
      const stats = await this.indexService.getStats();
      return await this.getStatsItems(stats);
    } catch {
      return [
        new StatItem('Status', 'Not indexed', vscode.TreeItemCollapsibleState.None, 'info')
      ];
    }
  }

  private async getStatsItems(stats: IndexStats): Promise<StatItem[]> {
    const items: StatItem[] = [];

    // API Key Status
    if (this.apiKeyService) {
      const hasApiKey = await this.apiKeyService.hasApiKey();
      items.push(
        new StatItem(
          'OpenAI API Key',
          hasApiKey ? 'Configured' : 'Not set',
          vscode.TreeItemCollapsibleState.None,
          hasApiKey ? 'key' : 'warning'
        )
      );
    }

    // Status
    const isIndexed = stats.frameCount > 0;
    items.push(
      new StatItem(
        'Status',
        isIndexed ? 'Ready' : 'Not indexed',
        vscode.TreeItemCollapsibleState.None,
        isIndexed ? 'pass' : 'warning'
      )
    );

    // Document count
    items.push(
      new StatItem(
        'Documents',
        stats.frameCount.toString(),
        vscode.TreeItemCollapsibleState.None,
        'symbol-file'
      )
    );

    // File count
    if (stats.fileCount !== undefined) {
      items.push(
        new StatItem(
          'Files Indexed',
          stats.fileCount.toString(),
          vscode.TreeItemCollapsibleState.None,
          'files'
        )
      );
    }

    // Size
    const sizeKb = (stats.sizeBytes / 1024).toFixed(2);
    const sizeMb = (stats.sizeBytes / 1024 / 1024).toFixed(2);
    const sizeDisplay = stats.sizeBytes > 1024 * 1024 ? `${sizeMb} MB` : `${sizeKb} KB`;
    items.push(
      new StatItem(
        'Index Size',
        sizeDisplay,
        vscode.TreeItemCollapsibleState.None,
        'database'
      )
    );

    // Last indexed
    if (stats.lastIndexed) {
      const timeAgo = this.getTimeAgo(stats.lastIndexed);
      items.push(
        new StatItem(
          'Last Indexed',
          timeAgo,
          vscode.TreeItemCollapsibleState.None,
          'history'
        )
      );
    }

    return items;
  }

  private getTimeAgo(date: Date): string {
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) {
      return 'Just now';
    } else if (diffMins < 60) {
      return `${diffMins} min ago`;
    } else if (diffHours < 24) {
      return `${diffHours} hour${diffHours > 1 ? 's' : ''} ago`;
    } else {
      return `${diffDays} day${diffDays > 1 ? 's' : ''} ago`;
    }
  }
}

class StatItem extends vscode.TreeItem {
  constructor(
    public readonly label: string,
    private readonly value: string,
    public readonly collapsibleState: vscode.TreeItemCollapsibleState,
    private readonly iconName: string
  ) {
    super(label, collapsibleState);
    this.description = value;
    this.iconPath = new vscode.ThemeIcon(iconName);
    this.contextValue = 'statItem';
  }
}
