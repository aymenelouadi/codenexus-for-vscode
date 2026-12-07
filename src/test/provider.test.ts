import assert from "node:assert/strict";
import Module from "node:module";
import { test } from "node:test";
import type * as vscode from "vscode";
import type { FileEntry } from "../api/client";
import { ReviactylApiClient } from "../api/client";
import type { ConnectionStore } from "../config/connectionStore";
import type { ReviactylFileSystemProvider as ProviderClass } from "../filesystem/provider";

interface UriStub {
	readonly scheme: string
	readonly path: string
	toString(): string
}

class FileSystemErrorStub extends Error {
	public constructor(public readonly code: string, message?: string) {
		super(message ?? code);
	}
	public static FileNotFound(uri?: UriStub | string): FileSystemErrorStub {
		return new FileSystemErrorStub("FileNotFound", String(uri ?? ""));
	}
	public static FileIsADirectory(uri?: UriStub | string): FileSystemErrorStub {
		return new FileSystemErrorStub("FileIsADirectory", String(uri ?? ""));
	}
	public static FileExists(uri?: UriStub | string): FileSystemErrorStub {
		return new FileSystemErrorStub("FileExists", String(uri ?? ""));
	}
	public static NoPermissions(message?: string): FileSystemErrorStub {
		return new FileSystemErrorStub("NoPermissions", message);
	}
	public static Unavailable(message?: string): FileSystemErrorStub {
		return new FileSystemErrorStub("Unavailable", message);
	}
}

class EventEmitterStub<T> {
	private readonly listeners: Array<(event: T) => void> = [];
	public readonly event = (listener: (event: T) => void): { dispose(): void } => {
		this.listeners.push(listener);
		return { dispose: () => undefined };
	};
	public fire(value: T): void {
		for (const listener of this.listeners) {
			listener(value);
		}
	}
}

const vscodeStub = {
	EventEmitter: EventEmitterStub,
	FileSystemError: FileSystemErrorStub,
	FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
	FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
	FilePermission: { Readonly: 1 },
	Uri: {
		parse(raw: string): UriStub {
			const parsed = new URL(raw);
			return {
				scheme: parsed.protocol.replace(":", ""),
				path: parsed.pathname || "/",
				toString: () => raw
			};
		}
	}
};

type LoadFn = (request: string, parent: NodeModule | null, isMain: boolean) => unknown;
const moduleWithLoad = Module as unknown as { _load: LoadFn };
const originalLoad = moduleWithLoad._load;
moduleWithLoad._load = (request, parent, isMain) => {
	if (request === "vscode") {return vscodeStub;}
	return originalLoad(request, parent, isMain);
};

const uri = (path: string): vscode.Uri => vscodeStub.Uri.parse("codenexus:" + path) as unknown as vscode.Uri;

const makeEntry = (name: string, isFile: boolean, size = 0, modifiedAt = "2026-01-01T00:00:00Z"): FileEntry => ({
	attributes: {
		name,
		mode: isFile ? "-rw-r--r--" : "drwxr-xr-x",
		size,
		is_file: isFile,
		is_symlink: false,
		created_at: "2026-01-01T00:00:00Z",
		modified_at: modifiedAt
	}
});

interface FakeServerOptions {
	readonly initialDirs: Record<string, FileEntry[]>
	readonly onListFiles?: (dir: string, currentEntries: FileEntry[]) => Promise<FileEntry[]> | FileEntry[]
	readonly forceListStatus?: number
}

const createProvider = async (options: FakeServerOptions) => {
	const { ReviactylFileSystemProvider } = await import("../filesystem/provider.js") as {
		ReviactylFileSystemProvider: typeof ProviderClass
	};
	const dirs = new Map<string, FileEntry[]>(
		Object.entries(options.initialDirs).map(([dir, entries]) => [dir, [...entries]])
	);
	const listCalls: string[] = [];

	const fetchImplementation: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";

		if (url.pathname.endsWith("/files/list")) {
			const dir = url.searchParams.get("directory") ?? "/";
			listCalls.push(dir);
			if (options.forceListStatus) {
				return new Response(JSON.stringify({ message: "Forced error" }), { status: options.forceListStatus });
			}
			const existing = dirs.get(dir);
			if (!existing) {
				return new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
			}
			const result = options.onListFiles ? await options.onListFiles(dir, existing) : existing;
			return new Response(JSON.stringify({ data: result }), { status: 200 });
		}

		if (url.pathname.endsWith("/files/write")) {
			const filePath = "/" + (url.searchParams.get("file") ?? "").replace(/^\/+/, "");
			const slash = filePath.lastIndexOf("/");
			const parent = slash <= 0 ? "/" : filePath.slice(0, slash);
			const name = filePath.slice(slash + 1);
			const bodyBytes = init?.body ? (await new Response(init.body).arrayBuffer()).byteLength : 0;
			const entries = [...(dirs.get(parent) ?? [])].filter(entry => entry.attributes.name !== name);
			entries.push(makeEntry(name, true, bodyBytes, method === "POST" ? "2026-01-02T00:00:00Z" : "2026-01-03T00:00:00Z"));
			dirs.set(parent, entries);
			return new Response(null, { status: 204 });
		}

		if (url.pathname.endsWith("/files/create-folder")) {
			const payload = JSON.parse(String(init?.body)) as { name: string };
			const folderPath = payload.name.startsWith("/") ? payload.name : "/" + payload.name;
			const slash = folderPath.lastIndexOf("/");
			const parent = slash <= 0 ? "/" : folderPath.slice(0, slash);
			const name = folderPath.slice(slash + 1);
			const entries = [...(dirs.get(parent) ?? [])].filter(entry => entry.attributes.name !== name);
			entries.push(makeEntry(name, false));
			dirs.set(parent, entries);
			dirs.set(folderPath, []);
			return new Response(null, { status: 204 });
		}

		if (url.pathname.endsWith("/files/delete")) {
			const payload = JSON.parse(String(init?.body)) as { files: string[] };
			for (const rel of payload.files) {
				const target = "/" + rel.replace(/^\/+/, "");
				const slash = target.lastIndexOf("/");
				const parent = slash <= 0 ? "/" : target.slice(0, slash);
				const name = target.slice(slash + 1);
				const parentEntries = dirs.get(parent);
				if (parentEntries) {
					dirs.set(parent, parentEntries.filter(entry => entry.attributes.name !== name));
				}
				for (const key of [...dirs.keys()]) {
					if (key === target || key.startsWith(target + "/")) {
						dirs.delete(key);
					}
				}
			}
			return new Response(null, { status: 204 });
		}

		if (url.pathname.endsWith("/files/rename")) {
			const payload = JSON.parse(String(init?.body)) as { files: Array<{ from: string; to: string }> };
			for (const move of payload.files) {
				const fromPath = "/" + move.from.replace(/^\/+/, "");
				const toPath = "/" + move.to.replace(/^\/+/, "");
				const fromParent = fromPath.slice(0, fromPath.lastIndexOf("/")) || "/";
				const fromName = fromPath.slice(fromPath.lastIndexOf("/") + 1);
				const toParent = toPath.slice(0, toPath.lastIndexOf("/")) || "/";
				const toName = toPath.slice(toPath.lastIndexOf("/") + 1);

				const movedItem = (dirs.get(fromParent) ?? []).find(entry => entry.attributes.name === fromName);
				if (movedItem) {
					dirs.set(fromParent, (dirs.get(fromParent) ?? []).filter(entry => entry.attributes.name !== fromName));
					const toEntries = [...(dirs.get(toParent) ?? [])].filter(entry => entry.attributes.name !== toName);
					toEntries.push(makeEntry(toName, movedItem.attributes.is_file, movedItem.attributes.size, movedItem.attributes.modified_at));
					dirs.set(toParent, toEntries);
				}

				for (const key of [...dirs.keys()]) {
					if (key === fromPath || key.startsWith(fromPath + "/")) {
						const entries = dirs.get(key)!;
						dirs.delete(key);
						dirs.set(toPath + key.slice(fromPath.length), entries);
					}
				}
			}
			return new Response(null, { status: 204 });
		}

		return new Response(null, { status: 404 });
	};

	const client = new ReviactylApiClient({
		panelUrl: "https://panel.example.test",
		apiKey: "secret",
		fetchImplementation
	});
	const connection = { client, serverId: "srv00001" } as unknown as ConnectionStore;
	const provider = new ReviactylFileSystemProvider(connection, () => undefined);
	return { provider, listCalls, dirs };
};

test("writeFile (update and create) invalidates target stat and parent directory while keeping unrelated directories cached", async () => {
	const { provider, listCalls } = await createProvider({
		initialDirs: {
			"/": [makeEntry("plugins", false), makeEntry("config", false)],
			"/plugins": [makeEntry("bStats.yml", true, 50)],
			"/config": [makeEntry("paper.yml", true, 100)]
		}
	});

	await provider.readDirectory(uri("/"));
	await provider.readDirectory(uri("/plugins"));
	await provider.readDirectory(uri("/config"));
	await provider.stat(uri("/plugins/bStats.yml"));
	await provider.stat(uri("/config/paper.yml"));
	await assert.rejects(provider.stat(uri("/config/new.yml")), (err: unknown) => (err as FileSystemErrorStub).code === "FileNotFound");
	assert.deepEqual(listCalls, ["/", "/plugins", "/config"]);

	// Update existing file in /config
	await provider.writeFile(uri("/config/paper.yml"), new TextEncoder().encode("updated-content"), { create: true, overwrite: true });

	// Unrelated directories and stats remain cached (0 extra list calls)
	await provider.readDirectory(uri("/"));
	await provider.readDirectory(uri("/plugins"));
	await provider.stat(uri("/plugins/bStats.yml"));
	assert.equal(listCalls.length, 3);

	// Affected stat and parent directory refresh with updated metadata
	const updatedStat = await provider.stat(uri("/config/paper.yml"));
	assert.equal(updatedStat.size, "updated-content".length);
	assert.equal(updatedStat.mtime, Date.parse("2026-01-03T00:00:00Z"));
	await provider.readDirectory(uri("/config"));
	assert.deepEqual(listCalls, ["/", "/plugins", "/config", "/config"]);

	// Create new file whose notFound stat was previously cached
	await provider.writeFile(uri("/config/new.yml"), new TextEncoder().encode("fresh"), { create: true, overwrite: false });
	const newStat = await provider.stat(uri("/config/new.yml"));
	assert.equal(newStat.size, 5);
	await provider.readDirectory(uri("/"));
	await provider.readDirectory(uri("/plugins"));
	assert.deepEqual(listCalls, ["/", "/plugins", "/config", "/config", "/config"]);
});

test("delete file invalidates parent directory and file stat without evicting unrelated directories", async () => {
	const { provider, listCalls } = await createProvider({
		initialDirs: {
			"/": [makeEntry("plugins", false), makeEntry("config", false)],
			"/plugins": [makeEntry("bStats.yml", true, 50)],
			"/config": [makeEntry("paper.yml", true, 100), makeEntry("keep.yml", true, 20)]
		}
	});

	await provider.readDirectory(uri("/"));
	await provider.readDirectory(uri("/plugins"));
	await provider.readDirectory(uri("/config"));
	await provider.stat(uri("/config/paper.yml"));
	assert.equal(listCalls.length, 3);

	await provider.delete(uri("/config/paper.yml"));

	await provider.readDirectory(uri("/"));
	await provider.readDirectory(uri("/plugins"));
	assert.equal(listCalls.length, 3);

	const configEntries = await provider.readDirectory(uri("/config"));
	assert.deepEqual(configEntries.map(([name]) => name), ["keep.yml"]);
	await assert.rejects(provider.stat(uri("/config/paper.yml")), (err: unknown) => (err as FileSystemErrorStub).code === "FileNotFound");
	assert.deepEqual(listCalls, ["/", "/plugins", "/config", "/config"]);
});

test("delete directory invalidates parent, directory, and subtree caches while preserving prefix-similar siblings and unrelated dirs", async () => {
	const { provider, listCalls } = await createProvider({
		initialDirs: {
			"/": [makeEntry("plugins", false), makeEntry("plugins-extra", false), makeEntry("config", false)],
			"/plugins": [makeEntry("Essentials", false)],
			"/plugins/Essentials": [makeEntry("config.yml", true, 42)],
			"/plugins-extra": [makeEntry("keep.yml", true, 12)],
			"/config": [makeEntry("paper.yml", true, 100)]
		}
	});

	await provider.readDirectory(uri("/"));
	await provider.readDirectory(uri("/plugins"));
	await provider.readDirectory(uri("/plugins/Essentials"));
	await provider.stat(uri("/plugins/Essentials/config.yml"));
	await provider.readDirectory(uri("/plugins-extra"));
	await provider.stat(uri("/plugins-extra/keep.yml"));
	await provider.readDirectory(uri("/config"));
	assert.equal(listCalls.length, 5);

	await provider.delete(uri("/plugins"));

	// Sibling with shared prefix ("/plugins-extra") and unrelated "/config" remain cached
	await provider.readDirectory(uri("/plugins-extra"));
	await provider.stat(uri("/plugins-extra/keep.yml"));
	await provider.readDirectory(uri("/config"));
	assert.equal(listCalls.length, 5);

	// Parent "/" refreshes without "plugins"
	const rootEntries = await provider.readDirectory(uri("/"));
	assert.deepEqual(rootEntries.map(([name]) => name), ["plugins-extra", "config"]);

	// Deleted directory and its subtree stats/listings are invalidated (no stale data)
	await assert.rejects(provider.readDirectory(uri("/plugins")), (err: unknown) => (err as FileSystemErrorStub).code === "FileNotFound");
	await assert.rejects(provider.readDirectory(uri("/plugins/Essentials")), (err: unknown) => (err as FileSystemErrorStub).code === "FileNotFound");
	await assert.rejects(provider.stat(uri("/plugins/Essentials/config.yml")), (err: unknown) => (err as FileSystemErrorStub).code === "FileNotFound");
});

test("rename directory invalidates old subtree and both parents while preserving unrelated directories", async () => {
	const { provider, listCalls } = await createProvider({
		initialDirs: {
			"/": [makeEntry("plugins", false), makeEntry("archive", false), makeEntry("config", false)],
			"/plugins": [makeEntry("Essentials", false)],
			"/plugins/Essentials": [makeEntry("config.yml", true, 42)],
			"/archive": [],
			"/config": [makeEntry("paper.yml", true, 100)]
		}
	});

	await provider.readDirectory(uri("/"));
	await provider.readDirectory(uri("/plugins"));
	await provider.readDirectory(uri("/plugins/Essentials"));
	await provider.stat(uri("/plugins/Essentials/config.yml"));
	await provider.readDirectory(uri("/archive"));
	await provider.readDirectory(uri("/config"));
	assert.equal(listCalls.length, 5);

	await provider.rename(uri("/plugins"), uri("/archive/plugins"));

	// Unrelated "/config" stays cached
	await provider.readDirectory(uri("/config"));
	assert.equal(listCalls.length, 5);

	// Old parent, new parent, and moved subtree reflect new state; old subtree is invalidated
	const rootEntries = await provider.readDirectory(uri("/"));
	assert.deepEqual(rootEntries.map(([name]) => name), ["archive", "config"]);
	const archiveEntries = await provider.readDirectory(uri("/archive"));
	assert.deepEqual(archiveEntries.map(([name]) => name), ["plugins"]);
	const movedChildStat = await provider.stat(uri("/archive/plugins/Essentials/config.yml"));
	assert.equal(movedChildStat.size, 42);
	await assert.rejects(provider.readDirectory(uri("/plugins/Essentials")), (err: unknown) => (err as FileSystemErrorStub).code === "FileNotFound");
});

test("in-flight readDirectory started before mutation does not poison cache with stale listing", async () => {
	let releaseFirstList!: () => void;
	const firstListGate = new Promise<void>(resolve => { releaseFirstList = resolve; });
	let firstCall = true;

	const { provider, listCalls } = await createProvider({
		initialDirs: {
			"/": [makeEntry("config", false)],
			"/config": [makeEntry("paper.yml", true, 100), makeEntry("keep.yml", true, 20)]
		},
		onListFiles: async (dir, entries) => {
			if (dir === "/config" && firstCall) {
				firstCall = false;
				await firstListGate;
			}
			return entries;
		}
	});

	const pendingRead = provider.readDirectory(uri("/config"));
	await provider.delete(uri("/config/paper.yml"));
	releaseFirstList();
	await pendingRead;

	const freshEntries = await provider.readDirectory(uri("/config"));
	assert.deepEqual(freshEntries.map(([name]) => name), ["keep.yml"]);
	assert.equal(listCalls.filter(dir => dir === "/config").length, 2);
});

test("API errors continue to map to VS Code FileSystemError codes", async () => {
	const unauthorized = await createProvider({ initialDirs: { "/": [] }, forceListStatus: 403 });
	await assert.rejects(unauthorized.provider.readDirectory(uri("/")), (err: unknown) => (err as FileSystemErrorStub).code === "NoPermissions");

	const unavailable = await createProvider({ initialDirs: { "/": [] }, forceListStatus: 500 });
	await assert.rejects(unavailable.provider.readDirectory(uri("/")), (err: unknown) => (err as FileSystemErrorStub).code === "Unavailable");
});
