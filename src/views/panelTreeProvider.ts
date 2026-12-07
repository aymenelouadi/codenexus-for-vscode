import * as vscode from "vscode";
import type { ServerSummary } from "../api/client";
import { ApiError } from "../api/errors";
import type { ConfiguredPanel, ConnectionStore } from "../config/connectionStore";

type PanelNode = { readonly kind: "panel"; readonly panel: ConfiguredPanel };
type ServerNode = { readonly kind: "server"; readonly panel: ConfiguredPanel; readonly server: ServerSummary; readonly status: string };
type TreeNode = PanelNode | ServerNode;

const SERVER_CACHE_TTL_MS = 20_000;
const RESOURCE_FETCH_CONCURRENCY = 5;

const safeHost = (panelUrl: string): string => {
	try {
		return new URL(panelUrl).host || panelUrl;
	} catch {
		return panelUrl;
	}
};

const mapWithConcurrency = async <T, R>(
	items: readonly T[],
	limit: number,
	mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> => {
	const results = new Array<R>(items.length);
	if (items.length === 0) { return results; }
	const workerCount = Math.min(Math.max(1, limit), items.length);
	let nextIndex = 0;

	const worker = async (): Promise<void> => {
		while (nextIndex < items.length) {
			const index = nextIndex++;
			results[index] = await mapper(items[index], index);
		}
	};

	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	return results;
};

export class PanelTreeProvider implements vscode.TreeDataProvider<TreeNode> {
	private readonly changed = new vscode.EventEmitter<TreeNode | undefined | null | void>();
	private readonly serverCache = new Map<string, { expiresAt: number; nodes: ServerNode[] }>();
	private readonly serverRequests = new Map<string, Promise<ServerNode[]>>();
	private refreshEpoch = 0;
	public readonly onDidChangeTreeData = this.changed.event;

	public constructor(private readonly connection: ConnectionStore, private readonly log: (message: string) => void) {}

	public refresh(): void {
		this.refreshEpoch++;
		this.serverCache.clear();
		this.serverRequests.clear();
		this.changed.fire();
	}

	public getTreeItem(node: TreeNode): vscode.TreeItem {
		if (node.kind === "panel") {
			const item = new vscode.TreeItem(node.panel.name, vscode.TreeItemCollapsibleState.Collapsed);
			item.description = safeHost(node.panel.panelUrl);
			item.id = node.panel.id;
			item.contextValue = "codenexusPanel";
			item.iconPath = new vscode.ThemeIcon(node.panel.id === this.connection.activePanelId ? "vm-active" : "server-environment");
			return item;
		}
		const item = new vscode.TreeItem(node.server.attributes.name, vscode.TreeItemCollapsibleState.None);
		item.description = node.status;
		item.tooltip = node.server.attributes.description || node.server.attributes.identifier;
		item.contextValue = "codenexusServer";
		item.iconPath = new vscode.ThemeIcon(node.status === "running" ? "circle-filled" : node.status === "offline" ? "circle-outline" : "question");
		item.command = {
			command: "codenexus-vsc.openPanelServer",
			title: "Open Server",
			arguments: [node.panel.id, node.server.attributes.identifier, node.server.attributes.name]
		};
		return item;
	}

	public async getChildren(node?: TreeNode): Promise<TreeNode[]> {
		if (!node) { return (await this.connection.listPanels()).map(panel => ({ kind: "panel", panel })); }
		if (node.kind !== "panel") { return []; }
		return this.loadPanelChildren(node.panel, false);
	}

	private async loadPanelChildren(panel: ConfiguredPanel, retriedOnRefresh: boolean): Promise<ServerNode[]> {
		const panelId = panel.id;
		const cached = this.serverCache.get(panelId);
		if (cached && cached.expiresAt > Date.now()) { return cached.nodes; }
		this.serverCache.delete(panelId);

		const pending = this.serverRequests.get(panelId);
		if (pending) { return pending; }

		const epoch = this.refreshEpoch;
		const request = this.fetchServerNodes(panel, epoch, retriedOnRefresh)
			.finally(() => {
				if (this.serverRequests.get(panelId) === request) {
					this.serverRequests.delete(panelId);
				}
			});
		this.serverRequests.set(panelId, request);
		return request;
	}

	private async fetchServerNodes(panel: ConfiguredPanel, epoch: number, retriedOnRefresh: boolean): Promise<ServerNode[]> {
		const client = await this.connection.clientForPanel(panel.id);
		if (!client) { return []; }
		if (this.refreshEpoch !== epoch) {
			return retriedOnRefresh ? [] : await this.loadPanelChildren(panel, true);
		}
		try {
			const servers = await client.listServers();
			if (this.refreshEpoch !== epoch) {
				return retriedOnRefresh ? [] : await this.loadPanelChildren(panel, true);
			}

			let rateLimited = false;
			let rateLimitCooldownMs = SERVER_CACHE_TTL_MS;
			const nodes = await mapWithConcurrency(servers, RESOURCE_FETCH_CONCURRENCY, async server => {
				if (rateLimited || this.refreshEpoch !== epoch) {
					return { kind: "server", panel, server, status: "status unavailable" } satisfies ServerNode;
				}
				let status = "unknown";
				try {
					const resources = await client.getServerResources(server.attributes.identifier);
					status = resources.attributes.is_suspended ? "suspended" : String(resources.attributes.current_state || "unknown");
				} catch (error) {
					status = "status unavailable";
					if (error instanceof ApiError && error.status === 429) {
						if (!rateLimited) {
							rateLimited = true;
							rateLimitCooldownMs = error.retryAfterMs ?? SERVER_CACHE_TTL_MS;
							this.log("Rate limited while getting server statuses for panel " + panel.name + ": " + error.message);
						}
					} else {
						this.log("Could not get status for " + server.attributes.name + ": " + (error instanceof Error ? error.message : String(error)));
					}
				}
				return { kind: "server", panel, server, status } satisfies ServerNode;
			});

			if (this.refreshEpoch !== epoch) {
				return retriedOnRefresh ? [] : await this.loadPanelChildren(panel, true);
			}

			const ttl = rateLimited ? Math.min(SERVER_CACHE_TTL_MS, Math.max(0, rateLimitCooldownMs)) : SERVER_CACHE_TTL_MS;
			if (ttl > 0) {
				this.serverCache.set(panel.id, { nodes, expiresAt: Date.now() + ttl });
			}
			return nodes;
		} catch (error) {
			if (this.refreshEpoch !== epoch && !retriedOnRefresh) {
				return await this.loadPanelChildren(panel, true);
			}
			this.log("Could not list servers for panel " + panel.name + ": " + (error instanceof Error ? error.message : String(error)));
			return [];
		}
	}
}
