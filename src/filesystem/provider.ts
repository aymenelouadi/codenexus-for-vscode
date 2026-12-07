import * as vscode from "vscode";
import type { FileEntry, ReviactylApiClient, WriteMode } from "../api/client";
import { ApiError } from "../api/errors";
import type { ConnectionStore } from "../config/connectionStore";
import {
	buildServerUri,
	CODENEXUS_SCHEME,
	decodeServerAuthority,
	normalizeRemotePath,
	parseServerUri
} from "../uri/serverUri";

interface DirectoryCacheEntry {
	readonly expiresAt: number
	readonly entries: FileEntry[]
}

interface ResolvedServerTarget {
	readonly client: ReviactylApiClient
	readonly serverId: string
	readonly scopeKey: string
}

const DIRECTORY_CACHE_TTL_MS = 5_000;
const STAT_CACHE_TTL_MS = 10_000;
const NOT_FOUND_CACHE_TTL_MS = 5_000;

const parentDirectory = (normalizedPath: string): string => {
	if (normalizedPath === "/") {return "/";}
	const slashIndex = normalizedPath.lastIndexOf("/");
	return slashIndex <= 0 ? "/" : normalizedPath.slice(0, slashIndex);
};

export class ReviactylFileSystemProvider implements vscode.FileSystemProvider {
	private readonly eventEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
	private readonly directoryCache = new Map<string, DirectoryCacheEntry>();
	private readonly directoryRequests = new Map<string, Promise<FileEntry[]>>();
	private readonly directoryFailures = new Map<string, { expiresAt: number; error: unknown }>();
	private readonly statCache = new Map<string, { expiresAt: number; stat?: vscode.FileStat; notFound?: true }>();
	private readonly directoryGenerations = new Map<string, number>();
	private cacheEpoch = 0;

	public readonly onDidChangeFile = this.eventEmitter.event;

	public constructor(
		private readonly connection: ConnectionStore,
		private readonly log: (message: string) => void
	) {}

	public clearCaches(scopeKey?: string): void {
		if (!scopeKey) {
			this.cacheEpoch++;
			this.directoryCache.clear();
			this.directoryRequests.clear();
			this.directoryFailures.clear();
			this.statCache.clear();
			this.directoryGenerations.clear();
			return;
		}
		const prefix = scopeKey + ":";
		this.deleteByPrefix(this.statCache, prefix);
		this.deleteByPrefix(this.directoryCache, prefix);
		this.deleteByPrefix(this.directoryFailures, prefix);
		this.deleteByPrefix(this.directoryRequests, prefix);
		for (const key of this.directoryGenerations.keys()) {
			if (key.startsWith(prefix)) {
				this.bumpGeneration(key);
			}
		}
	}

	public async refresh(targetUri?: vscode.Uri): Promise<number> {
		if (targetUri) {
			const target = await this.resolveTarget(targetUri);
			this.clearCaches(target.scopeKey);
			const entries = await this.readDirectory(targetUri);
			this.eventEmitter.fire([{ type: vscode.FileChangeType.Changed, uri: targetUri }]);
			this.log("Remote listing returned " + entries.length + " entries for " + targetUri.toString());
			return entries.length;
		}

		this.clearCaches();
		const workspaceRoots = (vscode.workspace.workspaceFolders ?? [])
			.filter(folder => folder.uri.scheme === CODENEXUS_SCHEME)
			.map(folder => folder.uri);

		if (workspaceRoots.length > 0) {
			let total = 0;
			const events: vscode.FileChangeEvent[] = [];
			for (const root of workspaceRoots) {
				const entries = await this.readDirectory(root);
				total += entries.length;
				events.push({ type: vscode.FileChangeType.Changed, uri: root });
			}
			this.eventEmitter.fire(events);
			this.log("Remote root listing returned " + total + " entries");
			return total;
		}

		const fallbackRoot = this.connection.activePanelId && this.connection.serverId
			? buildServerUri(this.connection.activePanelId, this.connection.serverId, "/")
			: vscode.Uri.parse(`${CODENEXUS_SCHEME}:/`);
		const entries = await this.readDirectory(fallbackRoot);
		this.eventEmitter.fire([{ type: vscode.FileChangeType.Changed, uri: fallbackRoot }]);
		this.log("Remote root listing returned " + entries.length + " entries");
		return entries.length;
	}

	public async copy(source: vscode.Uri, destination: vscode.Uri, options: { overwrite: boolean } = { overwrite: false }): Promise<void> {
		const sourceTarget = await this.resolveTarget(source);
		const destTarget = await this.resolveTarget(destination);
		if (sourceTarget.scopeKey !== destTarget.scopeKey) {
			throw vscode.FileSystemError.Unavailable("Cannot copy files across different Code Nexus servers.");
		}
		if (options.overwrite) {await this.delete(destination);}

		await this.withApiErrors(() => sourceTarget.client.copyFile(sourceTarget.serverId, source.path));

		const oldName = source.path.split("/").pop() ?? "";
		const extensionIndex = oldName.lastIndexOf(".");
		const copiedName = extensionIndex > 0
			? oldName.slice(0, extensionIndex) + " copy" + oldName.slice(extensionIndex)
			: oldName + " copy";
		const copiedPath = source.path.split("/").slice(0, -1).concat(copiedName).join("/");
		if (copiedPath !== destination.path) {
			try {
				await this.withApiErrors(() => sourceTarget.client.renameFiles(sourceTarget.serverId, [{ from: copiedPath, to: destination.path }]));
			} catch (error) {
				this.invalidatePath(sourceTarget.scopeKey, copiedPath);
				throw error;
			}
		}
		this.changed(sourceTarget.scopeKey, { type: vscode.FileChangeType.Created, uri: destination });
	}

	public async createDirectory(uri: vscode.Uri): Promise<void> {
		const target = await this.resolveTarget(uri);
		await this.withApiErrors(() => target.client.createFolder(target.serverId, uri.path));
		this.changed(target.scopeKey, { type: vscode.FileChangeType.Created, uri });
	}

	public async delete(uri: vscode.Uri, options: { recursive: boolean } = { recursive: true }): Promise<void> {
		const target = await this.resolveTarget(uri);
		if (!options.recursive) {
			const entries = await this.readDirectory(uri);
			if (entries.length > 0) {throw vscode.FileSystemError.Unavailable("Directory not empty");}
		}

		await this.withApiErrors(() => target.client.deleteFiles(target.serverId, [uri.path]));
		this.changed(target.scopeKey, { type: vscode.FileChangeType.Deleted, uri });
	}

	public async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
		const target = await this.resolveTarget(uri);
		const entries = await this.getDirectoryEntries(target, uri.path);
		return entries.map(({ attributes }) => [
			attributes.name,
			attributes.is_file
				? (attributes.is_symlink ? vscode.FileType.File | vscode.FileType.SymbolicLink : vscode.FileType.File)
				: (attributes.is_symlink ? vscode.FileType.Directory | vscode.FileType.SymbolicLink : vscode.FileType.Directory)
		]);
	}

	public async readFile(uri: vscode.Uri): Promise<Uint8Array> {
		const target = await this.resolveTarget(uri);
		return this.withApiErrors(() => target.client.readFile(target.serverId, uri.path));
	}

	public async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean } = { overwrite: false }): Promise<void> {
		const oldTarget = await this.resolveTarget(oldUri);
		const newTarget = await this.resolveTarget(newUri);
		if (oldTarget.scopeKey !== newTarget.scopeKey) {
			throw vscode.FileSystemError.Unavailable("Cannot rename files across different Code Nexus servers.");
		}
		if (options.overwrite) {await this.delete(newUri);}
		await this.withApiErrors(() => oldTarget.client.renameFiles(oldTarget.serverId, [{ from: oldUri.path, to: newUri.path }]));
		this.changed(
			oldTarget.scopeKey,
			{ type: vscode.FileChangeType.Deleted, uri: oldUri },
			{ type: vscode.FileChangeType.Created, uri: newUri }
		);
	}

	public async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
		const target = await this.resolveTarget(uri);
		const normalizedPath = normalizeRemotePath(uri.path);
		if (normalizedPath === "/") {return { ctime: 0, mtime: 0, size: 0, type: vscode.FileType.Directory };}

		const cacheKey = this.cacheKey(target.scopeKey, normalizedPath);
		const cached = this.statCache.get(cacheKey);
		if (cached && cached.expiresAt > Date.now()) {
			if (cached.notFound) {throw vscode.FileSystemError.FileNotFound(uri);}
			if (cached.stat) {return cached.stat;}
		} else {
			this.statCache.delete(cacheKey);
		}

		const parent = parentDirectory(normalizedPath);
		const entries = await this.getDirectoryEntries(target, parent);
		const fileName = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
		const file = entries.find(entry => entry.attributes.name === fileName)?.attributes;
		if (!file) {
			this.statCache.set(cacheKey, { expiresAt: Date.now() + NOT_FOUND_CACHE_TTL_MS, notFound: true });
			throw vscode.FileSystemError.FileNotFound(uri);
		}

		const stat: vscode.FileStat = {
			ctime: Date.parse(file.created_at),
			mtime: Date.parse(file.modified_at),
			permissions: file.mode[2] === "w" ? undefined : vscode.FilePermission.Readonly,
			size: file.size,
			type: file.is_file
				? (file.is_symlink ? vscode.FileType.File | vscode.FileType.SymbolicLink : vscode.FileType.File)
				: (file.is_symlink ? vscode.FileType.Directory | vscode.FileType.SymbolicLink : vscode.FileType.Directory)
		};
		this.statCache.set(cacheKey, { expiresAt: Date.now() + STAT_CACHE_TTL_MS, stat });
		return stat;
	}

	public async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
		const target = await this.resolveTarget(uri);
		let exists = true;
		try {
			const existing = await this.stat(uri);
			if (existing.type === vscode.FileType.Directory) {throw vscode.FileSystemError.FileIsADirectory(uri);}
		} catch (error) {
			if (error instanceof vscode.FileSystemError && error.code === "FileNotFound") {exists = false;}
			else {throw error;}
		}
		if (exists && !options.overwrite) {throw vscode.FileSystemError.FileExists(uri);}
		if (!exists && !options.create) {throw vscode.FileSystemError.FileNotFound(uri);}

		const mode: WriteMode = exists ? "update" : "create";
		await this.withApiErrors(() => target.client.writeFile(target.serverId, uri.path, content, mode));
		this.changed(target.scopeKey, { type: mode === "create" ? vscode.FileChangeType.Created : vscode.FileChangeType.Changed, uri });
	}

	public watch(uri: vscode.Uri): vscode.Disposable {
		if (uri.scheme !== CODENEXUS_SCHEME) {
			throw vscode.FileSystemError.Unavailable("Unsupported URI scheme: " + uri.scheme);
		}
		if (uri.authority && !parseServerUri(uri)) {
			throw vscode.FileSystemError.Unavailable("Invalid Code Nexus server URI authority.");
		}
		return { dispose: () => undefined };
	}

	private async getDirectoryEntries(target: ResolvedServerTarget, directory: string): Promise<FileEntry[]> {
		const normalizedDir = normalizeRemotePath(directory);
		const key = this.cacheKey(target.scopeKey, normalizedDir);
		const failed = this.directoryFailures.get(key);
		if (failed && failed.expiresAt > Date.now()) {throw failed.error;}
		this.directoryFailures.delete(key);
		const cached = this.directoryCache.get(key);
		if (cached && cached.expiresAt > Date.now()) {return cached.entries;}
		this.directoryCache.delete(key);

		const pending = this.directoryRequests.get(key);
		if (pending) {return pending;}

		const epoch = this.cacheEpoch;
		const generation = this.getGeneration(key);
		const request = this.withApiErrors(() => target.client.listFiles(target.serverId, normalizedDir))
			.then(entries => {
				if (this.cacheEpoch === epoch && this.getGeneration(key) === generation) {
					this.directoryCache.set(key, { entries, expiresAt: Date.now() + DIRECTORY_CACHE_TTL_MS });
				}
				return entries;
			})
			.catch(error => {
				if (this.cacheEpoch === epoch && this.getGeneration(key) === generation) {
					this.directoryFailures.set(key, { error, expiresAt: Date.now() + NOT_FOUND_CACHE_TTL_MS });
				}
				throw error;
			})
			.finally(() => {
				if (this.directoryRequests.get(key) === request) {
					this.directoryRequests.delete(key);
				}
			});
		this.directoryRequests.set(key, request);
		return request;
	}

	private async resolveTarget(uri: vscode.Uri): Promise<ResolvedServerTarget> {
		if (uri.scheme !== CODENEXUS_SCHEME) {
			throw vscode.FileSystemError.Unavailable("Unsupported URI scheme: " + uri.scheme);
		}

		if (uri.authority) {
			const scope = decodeServerAuthority(uri.authority);
			if (!scope) {
				throw vscode.FileSystemError.Unavailable("Invalid Code Nexus server URI authority.");
			}
			const client = await this.connection.clientForPanel(scope.panelId);
			if (!client) {
				throw vscode.FileSystemError.Unavailable("No configured Code Nexus panel or API key for this server.");
			}
			return { client, serverId: scope.serverId, scopeKey: scope.authority };
		}

		if (this.connection.isLegacyScopeInvalidated) {
			throw vscode.FileSystemError.Unavailable("Legacy unscoped codenexus:/ URI cannot be resolved after switching or removing servers. Reopen the folder or file using a server-scoped URI.");
		}
		const legacy = typeof this.connection.resolveLegacyConnection === "function"
			? this.connection.resolveLegacyConnection()
			: (this.connection.client && this.connection.serverId
				? { client: this.connection.client, panelId: this.connection.activePanelId, serverId: this.connection.serverId }
				: undefined);
		if (!legacy) {
			throw vscode.FileSystemError.Unavailable("No saved Code Nexus connection. Run Setup/Connect to server first.");
		}
		return {
			client: legacy.client,
			serverId: legacy.serverId,
			scopeKey: "legacy:" + (legacy.panelId || "default") + ":" + legacy.serverId
		};
	}

	private async withApiErrors<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (error) {
			if (!(error instanceof ApiError)) {throw error;}
			if (error.status === 401 || error.status === 403) {throw vscode.FileSystemError.NoPermissions(error.message);}
			if (error.status === 404) {throw vscode.FileSystemError.FileNotFound(error.message);}
			throw vscode.FileSystemError.Unavailable(error.message);
		}
	}

	private changed(scopeKey: string, ...events: vscode.FileChangeEvent[]): void {
		for (const event of events) {
			this.invalidatePath(scopeKey, event.uri.path);
		}
		this.eventEmitter.fire(events);
	}

	private cacheKey(scopeKey: string, normalizedPath: string): string {
		return scopeKey + ":" + normalizedPath;
	}

	private getGeneration(key: string): number {
		return this.directoryGenerations.get(key) ?? 0;
	}

	private bumpGeneration(key: string): void {
		this.directoryGenerations.set(key, this.getGeneration(key) + 1);
	}

	private matchesSubtree(key: string, exactKey: string, childPrefix: string): boolean {
		return key === exactKey || key.startsWith(childPrefix);
	}

	private deleteByPrefix<T>(map: Map<string, T>, prefix: string): void {
		for (const key of map.keys()) {
			if (key.startsWith(prefix)) {
				map.delete(key);
			}
		}
	}

	private deleteSubtreeEntries<T>(map: Map<string, T>, exactKey: string, childPrefix: string): void {
		for (const key of map.keys()) {
			if (this.matchesSubtree(key, exactKey, childPrefix)) {
				map.delete(key);
			}
		}
	}

	private invalidatePath(scopeKey: string, rawPath: string): void {
		const targetPath = normalizeRemotePath(rawPath);
		const parentPath = parentDirectory(targetPath);
		const exactKey = this.cacheKey(scopeKey, targetPath);
		const childPrefix = targetPath === "/" ? scopeKey + ":/" : exactKey + "/";

		this.deleteSubtreeEntries(this.statCache, exactKey, childPrefix);
		this.deleteSubtreeEntries(this.directoryCache, exactKey, childPrefix);
		this.deleteSubtreeEntries(this.directoryFailures, exactKey, childPrefix);
		this.deleteSubtreeEntries(this.directoryRequests, exactKey, childPrefix);

		this.bumpGeneration(exactKey);
		for (const key of this.directoryGenerations.keys()) {
			if (key !== exactKey && this.matchesSubtree(key, exactKey, childPrefix)) {
				this.bumpGeneration(key);
			}
		}

		if (parentPath !== targetPath) {
			const parentKey = this.cacheKey(scopeKey, parentPath);
			this.directoryCache.delete(parentKey);
			this.directoryFailures.delete(parentKey);
			this.directoryRequests.delete(parentKey);
			this.bumpGeneration(parentKey);
		}
	}
}
