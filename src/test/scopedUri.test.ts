import assert from "node:assert/strict";
import Module from "node:module";
import { test } from "node:test";
import type * as vscode from "vscode";
import type { FileEntry } from "../api/client";
import type { ConfiguredPanel, ConnectionStore as ConnectionStoreClass } from "../config/connectionStore";
import type { ReviactylFileSystemProvider as ProviderClass } from "../filesystem/provider";
import type * as ServerUriModule from "../uri/serverUri";

interface UriStub {
	readonly scheme: string
	readonly authority: string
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

interface WorkspaceFolderStub {
	readonly uri: UriStub
	readonly name: string
	readonly index?: number
}

interface ConfigState {
	panels: ConfiguredPanel[]
	activePanelId: string
	panelUrl: string
	serverId: string
	proxyUrl: string
	apiKey: string
}

const configState: ConfigState = {
	panels: [],
	activePanelId: "",
	panelUrl: "",
	serverId: "",
	proxyUrl: "",
	apiKey: ""
};

let workspaceFoldersState: WorkspaceFolderStub[] = [];
const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();

const vscodeStub = {
	EventEmitter: EventEmitterStub,
	FileSystemError: FileSystemErrorStub,
	FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
	FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
	FilePermission: { Readonly: 1 },
	ConfigurationTarget: { Global: 1 },
	Uri: {
		parse(raw: string): UriStub {
			const parsed = new URL(raw);
			return {
				scheme: parsed.protocol.replace(":", ""),
				authority: parsed.host,
				path: parsed.pathname || "/",
				toString: () => raw
			};
		}
	},
	commands: {
		registerCommand(id: string, handler: (...args: unknown[]) => unknown) {
			registeredCommands.set(id, handler);
			return { dispose: () => undefined };
		},
		async executeCommand() { return undefined; }
	},
	window: {
		createOutputChannel() {
			return { appendLine: () => undefined, show: () => undefined, dispose: () => undefined };
		},
		showInputBox: async () => undefined,
		showQuickPick: async () => undefined,
		showInformationMessage: async () => undefined,
		showWarningMessage: async () => undefined,
		showErrorMessage: async () => undefined,
		setStatusBarMessage: () => ({ dispose: () => undefined })
	},
	workspace: {
		get workspaceFolders() {
			return workspaceFoldersState;
		},
		updateWorkspaceFolders(start: number, deleteCount: number | undefined, ...foldersToAdd: WorkspaceFolderStub[]) {
			workspaceFoldersState.splice(start, deleteCount ?? 0, ...foldersToAdd);
			return true;
		},
		getConfiguration() {
			return {
				get<T>(key: string, defaultValue?: T): T {
					const record = configState as unknown as Record<string, unknown>;
					return (key in record && record[key] !== undefined ? record[key] : defaultValue) as T;
				},
				async update(key: string, value: unknown): Promise<void> {
					const record = configState as unknown as Record<string, unknown>;
					record[key] = value === undefined ? (key === "panels" ? [] : "") : value;
				}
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

class SecretStorageStub implements vscode.SecretStorage {
	private readonly storeMap = new Map<string, string>();
	public readonly onDidChange = new EventEmitterStub<vscode.SecretStorageChangeEvent>().event;

	public async get(key: string): Promise<string | undefined> {
		return this.storeMap.get(key);
	}
	public async store(key: string, value: string): Promise<void> {
		this.storeMap.set(key, value);
	}
	public async delete(key: string): Promise<void> {
		this.storeMap.delete(key);
	}
	public async keys(): Promise<string[]> {
		return [...this.storeMap.keys()];
	}
}

const makeEntry = (name: string, isFile: boolean, size = 0): FileEntry => ({
	attributes: {
		name,
		mode: isFile ? "-rw-r--r--" : "drwxr-xr-x",
		size,
		is_file: isFile,
		is_symlink: false,
		created_at: "2026-01-01T00:00:00Z",
		modified_at: "2026-01-01T00:00:00Z"
	}
});

interface MockTargetState {
	readonly dirs: Map<string, FileEntry[]>
	readonly files: Map<string, string>
}

const setupMultiServerEnv = async () => {
	const serverUriMod = await import("../uri/serverUri.js") as typeof ServerUriModule;
	const { ConnectionStore } = await import("../config/connectionStore.js") as {
		ConnectionStore: typeof ConnectionStoreClass
	};
	const { ReviactylFileSystemProvider } = await import("../filesystem/provider.js") as {
		ReviactylFileSystemProvider: typeof ProviderClass
	};
	const { registerCommands } = await import("../commands/registerCommands.js");

	const panel1: ConfiguredPanel = { id: "panel-alpha-uuid", name: "Alpha", panelUrl: "https://alpha.example.test" };
	const panel2: ConfiguredPanel = { id: "panel-beta-uuid", name: "Beta", panelUrl: "https://beta.example.test" };
	configState.panels = [panel1, panel2];
	configState.activePanelId = panel1.id;
	configState.panelUrl = panel1.panelUrl;
	configState.serverId = "c8778132";
	configState.proxyUrl = "";
	configState.apiKey = "";
	workspaceFoldersState = [];
	registeredCommands.clear();

	const secrets = new SecretStorageStub();
	await secrets.store("codenexus-vsc.panel." + panel1.id + ".apiKey", "rtlc_" + "a".repeat(43));
	await secrets.store("codenexus-vsc.panel." + panel2.id + ".apiKey", "rtlc_" + "b".repeat(43));

	const store = new ConnectionStore(secrets, () => undefined);
	const provider = new ReviactylFileSystemProvider(store, () => undefined);

	// Keyed by "<hostname>:<serverId>"
	const servers = new Map<string, MockTargetState>([
		["alpha.example.test:c8778132", {
			dirs: new Map([
				["/", [makeEntry("plugins", false), makeEntry("config.yml", true, 12)]],
				["/plugins", [makeEntry("config.yml", true, 15)]]
			]),
			files: new Map([
				["/config.yml", "alpha-c8778132"],
				["/plugins/config.yml", "alpha-plugins"]
			])
		}],
		["alpha.example.test:d9990001", {
			dirs: new Map([
				["/", [makeEntry("plugins", false), makeEntry("config.yml", true, 13)]],
				["/plugins", [makeEntry("config.yml", true, 16)]]
			]),
			files: new Map([
				["/config.yml", "alpha-d9990001"],
				["/plugins/config.yml", "alpha-2-plugins"]
			])
		}],
		["beta.example.test:c8778132", {
			dirs: new Map([
				["/", [makeEntry("plugins", false), makeEntry("config.yml", true, 11)]],
				["/plugins", [makeEntry("config.yml", true, 14)]]
			]),
			files: new Map([
				["/config.yml", "beta-c8778132"],
				["/plugins/config.yml", "beta-plugins"]
			])
		}]
	]);

	const listCalls: string[] = [];
	const writeCalls: Array<{ target: string; path: string; content: string }> = [];

	const fetchImpl: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const match = /^\/api\/client\/servers\/([^/]+)(\/.*)$/.exec(url.pathname);
		if (!match) {
			if (url.pathname === "/api/client/") {
				return new Response(JSON.stringify({
					data: [
						{ attributes: { identifier: "c8778132", name: "Primary" } },
						{ attributes: { identifier: "d9990001", name: "Secondary" } }
					]
				}), { status: 200 });
			}
			return new Response(null, { status: 404 });
		}
		const [, serverId, subPath] = match;
		const key = `${url.hostname}:${serverId}`;
		const state = servers.get(key);
		if (!state) {return new Response(JSON.stringify({ message: "Server missing" }), { status: 404 });}

		if (subPath === "/files/list") {
			const dir = url.searchParams.get("directory") ?? "/";
			listCalls.push(`${key}:${dir}`);
			const entries = state.dirs.get(dir);
			return entries
				? new Response(JSON.stringify({ data: entries }), { status: 200 })
				: new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
		}
		if (subPath === "/files/contents") {
			const filePath = url.searchParams.get("file") ?? "/";
			const body = state.files.get(filePath);
			return body !== undefined
				? new Response(body, { status: 200 })
				: new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
		}
		if (subPath === "/files/write") {
			const filePath = "/" + (url.searchParams.get("file") ?? "").replace(/^\/+/, "");
			const text = init?.body ? await new Response(init.body).text() : "";
			writeCalls.push({ target: key, path: filePath, content: text });
			state.files.set(filePath, text);
			const parent = filePath.slice(0, filePath.lastIndexOf("/")) || "/";
			const name = filePath.slice(filePath.lastIndexOf("/") + 1);
			const existing = [...(state.dirs.get(parent) ?? [])].filter(entry => entry.attributes.name !== name);
			existing.push(makeEntry(name, true, text.length));
			state.dirs.set(parent, existing);
			return new Response(null, { status: 204 });
		}
		if (subPath === "/files/create-folder") {
			const { name } = JSON.parse(String(init?.body)) as { name: string };
			const folderPath = name.startsWith("/") ? name : "/" + name;
			const parent = folderPath.slice(0, folderPath.lastIndexOf("/")) || "/";
			const dirName = folderPath.slice(folderPath.lastIndexOf("/") + 1);
			const existing = [...(state.dirs.get(parent) ?? [])].filter(entry => entry.attributes.name !== dirName);
			existing.push(makeEntry(dirName, false));
			state.dirs.set(parent, existing);
			state.dirs.set(folderPath, []);
			return new Response(null, { status: 204 });
		}
		if (subPath === "/files/copy") {
			const { location } = JSON.parse(String(init?.body)) as { location: string };
			const srcPath = "/" + location.replace(/^\/+/, "");
			const content = state.files.get(srcPath) ?? "";
			const dot = srcPath.lastIndexOf(".");
			const copiedPath = dot > 0 ? srcPath.slice(0, dot) + " copy" + srcPath.slice(dot) : srcPath + " copy";
			state.files.set(copiedPath, content);
			const parent = copiedPath.slice(0, copiedPath.lastIndexOf("/")) || "/";
			const copiedName = copiedPath.slice(copiedPath.lastIndexOf("/") + 1);
			state.dirs.set(parent, [...(state.dirs.get(parent) ?? []), makeEntry(copiedName, true, content.length)]);
			return new Response(null, { status: 204 });
		}
		if (subPath === "/files/rename") {
			const { files } = JSON.parse(String(init?.body)) as { files: Array<{ from: string; to: string }> };
			for (const move of files) {
				const fromPath = "/" + move.from.replace(/^\/+/, "");
				const toPath = "/" + move.to.replace(/^\/+/, "");
				const content = state.files.get(fromPath);
				if (content !== undefined) {
					state.files.delete(fromPath);
					state.files.set(toPath, content);
				}
				const fromParent = fromPath.slice(0, fromPath.lastIndexOf("/")) || "/";
				const fromName = fromPath.slice(fromPath.lastIndexOf("/") + 1);
				const toParent = toPath.slice(0, toPath.lastIndexOf("/")) || "/";
				const toName = toPath.slice(toPath.lastIndexOf("/") + 1);
				const item = (state.dirs.get(fromParent) ?? []).find(entry => entry.attributes.name === fromName);
				if (item) {
					state.dirs.set(fromParent, (state.dirs.get(fromParent) ?? []).filter(entry => entry.attributes.name !== fromName));
					state.dirs.set(toParent, [...(state.dirs.get(toParent) ?? []), makeEntry(toName, item.attributes.is_file, item.attributes.size)]);
				}
			}
			return new Response(null, { status: 204 });
		}
		if (subPath === "/files/delete") {
			const { files } = JSON.parse(String(init?.body)) as { files: string[] };
			for (const rel of files) {
				const target = "/" + rel.replace(/^\/+/, "");
				state.files.delete(target);
				const parent = target.slice(0, target.lastIndexOf("/")) || "/";
				const name = target.slice(target.lastIndexOf("/") + 1);
				state.dirs.set(parent, (state.dirs.get(parent) ?? []).filter(entry => entry.attributes.name !== name));
			}
			return new Response(null, { status: 204 });
		}
		return new Response(null, { status: 404 });
	};

	const previousFetch = globalThis.fetch;
	globalThis.fetch = fetchImpl;
	await store.restore();
	const contextStub = { subscriptions: [] } as unknown as vscode.ExtensionContext;
	const outputStub = { appendLine: () => undefined, show: () => undefined, dispose: () => undefined } as unknown as vscode.OutputChannel;
	registerCommands(contextStub, store, provider, outputStub, () => undefined);

	return {
		...serverUriMod,
		panel1,
		panel2,
		store,
		provider,
		listCalls,
		writeCalls,
		servers,
		cleanup: () => { globalThis.fetch = previousFetch; }
	};
};

test("two panels with identical serverIds resolve to distinct scoped URIs without collisions", async () => {
	const env = await setupMultiServerEnv();
	try {
		const uriA = env.buildServerUri(env.panel1.id, "c8778132", "/plugins/config.yml") as unknown as vscode.Uri;
		const uriB = env.buildServerUri(env.panel2.id, "c8778132", "/plugins/config.yml") as unknown as vscode.Uri;

		assert.notEqual(uriA.authority, uriB.authority);
		const textA = new TextDecoder().decode(await env.provider.readFile(uriA));
		const textB = new TextDecoder().decode(await env.provider.readFile(uriB));
		assert.equal(textA, "alpha-plugins");
		assert.equal(textB, "beta-plugins");
	} finally {
		env.cleanup();
	}
});

test("opening Server A and Server B simultaneously and switching active servers keeps open editor tab saves bound to Server A", async () => {
	const env = await setupMultiServerEnv();
	try {
		const openPanelServer = registeredCommands.get("codenexus-vsc.openPanelServer")!;
		await openPanelServer(env.panel1.id, "c8778132", "Alpha Primary");
		await openPanelServer(env.panel2.id, "c8778132", "Beta Primary");

		// Both servers are mounted simultaneously in workspaceFolders
		assert.equal(workspaceFoldersState.length, 2);
		assert.equal(env.store.activePanelId, env.panel2.id);

		// Existing editor tab URI for Server A (Alpha)
		const tabUriA = env.buildServerUri(env.panel1.id, "c8778132", "/config.yml") as unknown as vscode.Uri;
		const tabUriB = env.buildServerUri(env.panel2.id, "c8778132", "/config.yml") as unknown as vscode.Uri;

		assert.equal(new TextDecoder().decode(await env.provider.readFile(tabUriA)), "alpha-c8778132");
		assert.equal(new TextDecoder().decode(await env.provider.readFile(tabUriB)), "beta-c8778132");

		// Switch active server again to Alpha secondary (d9990001)
		await env.store.activatePanel(env.panel1.id, "d9990001");
		assert.equal(env.store.serverId, "d9990001");

		// Save tabUriA (Server A) while d9990001 is active -> MUST write to alpha:c8778132, NOT d9990001 or beta
		await env.provider.writeFile(tabUriA, new TextEncoder().encode("saved-to-alpha-c8778132"), { create: false, overwrite: true });
		assert.equal(env.writeCalls[0]?.target, "alpha.example.test:c8778132");
		assert.equal(env.servers.get("alpha.example.test:c8778132")!.files.get("/config.yml"), "saved-to-alpha-c8778132");
		assert.equal(env.servers.get("alpha.example.test:d9990001")!.files.get("/config.yml"), "alpha-d9990001");
		assert.equal(env.servers.get("beta.example.test:c8778132")!.files.get("/config.yml"), "beta-c8778132");
	} finally {
		env.cleanup();
	}
});

test("createDirectory, copy, rename, and delete operate on scoped server and block cross-server moves", async () => {
	const env = await setupMultiServerEnv();
	try {
		// Make panel2 active so any accidental fallback would hit panel2 instead of panel1
		await env.store.activatePanel(env.panel2.id, "c8778132");

		const dirUri = env.buildServerUri(env.panel1.id, "c8778132", "/data") as unknown as vscode.Uri;
		const fileUri = env.buildServerUri(env.panel1.id, "c8778132", "/config.yml") as unknown as vscode.Uri;
		const copyUri = env.buildServerUri(env.panel1.id, "c8778132", "/data/copied.yml") as unknown as vscode.Uri;
		const renamedUri = env.buildServerUri(env.panel1.id, "c8778132", "/data/renamed.yml") as unknown as vscode.Uri;
		const otherServerUri = env.buildServerUri(env.panel2.id, "c8778132", "/data/foreign.yml") as unknown as vscode.Uri;

		await env.provider.createDirectory(dirUri);
		await env.provider.copy(fileUri, copyUri);
		assert.equal(new TextDecoder().decode(await env.provider.readFile(copyUri)), "alpha-c8778132");

		await env.provider.rename(copyUri, renamedUri);
		assert.equal(new TextDecoder().decode(await env.provider.readFile(renamedUri)), "alpha-c8778132");

		// Cross-server rename & copy are rejected cleanly
		await assert.rejects(
			env.provider.rename(renamedUri, otherServerUri),
			(err: unknown) => (err as FileSystemErrorStub).code === "Unavailable"
		);
		await assert.rejects(
			env.provider.copy(renamedUri, otherServerUri),
			(err: unknown) => (err as FileSystemErrorStub).code === "Unavailable"
		);

		await env.provider.delete(renamedUri);
		await assert.rejects(
			env.provider.stat(renamedUri),
			(err: unknown) => (err as FileSystemErrorStub).code === "FileNotFound"
		);
		// Beta server remained completely untouched
		assert.equal(env.servers.get("beta.example.test:c8778132")!.dirs.has("/data"), false);
	} finally {
		env.cleanup();
	}
});

test("caches are isolated between servers with identical paths and scoped invalidation preserves other server caches", async () => {
	const env = await setupMultiServerEnv();
	try {
		const uriA = env.buildServerUri(env.panel1.id, "c8778132", "/plugins") as unknown as vscode.Uri;
		const uriB = env.buildServerUri(env.panel2.id, "c8778132", "/plugins") as unknown as vscode.Uri;
		const fileA = env.buildServerUri(env.panel1.id, "c8778132", "/plugins/config.yml") as unknown as vscode.Uri;

		await env.provider.readDirectory(uriA);
		await env.provider.readDirectory(uriB);
		assert.equal(env.listCalls.length, 2);

		// Modify /plugins/config.yml on Server A
		await env.provider.writeFile(fileA, new TextEncoder().encode("updated-alpha"), { create: false, overwrite: true });

		// Server B /plugins stays cached (0 new list calls), Server A /plugins refreshes (1 new list call)
		await env.provider.readDirectory(uriB);
		assert.equal(env.listCalls.length, 2);

		await env.provider.readDirectory(uriA);
		assert.equal(env.listCalls.length, 3);
		assert.equal((await env.provider.stat(fileA)).size, "updated-alpha".length);
		assert.equal((await env.provider.stat(env.buildServerUri(env.panel2.id, "c8778132", "/plugins/config.yml") as unknown as vscode.Uri)).size, 14);
	} finally {
		env.cleanup();
	}
});

test("missing or invalid URI authority is rejected without falling back to active server", async () => {
	const env = await setupMultiServerEnv();
	try {
		const malformed = vscodeStub.Uri.parse("codenexus://not-a-valid-scope/config.yml") as unknown as vscode.Uri;
		const wrongScheme = vscodeStub.Uri.parse("file:///config.yml") as unknown as vscode.Uri;

		await assert.rejects(env.provider.readFile(malformed), (err: unknown) => (err as FileSystemErrorStub).code === "Unavailable");
		await assert.rejects(env.provider.stat(malformed), (err: unknown) => (err as FileSystemErrorStub).code === "Unavailable");
		await assert.rejects(env.provider.readDirectory(malformed), (err: unknown) => (err as FileSystemErrorStub).code === "Unavailable");
		await assert.rejects(env.provider.readFile(wrongScheme), (err: unknown) => (err as FileSystemErrorStub).code === "Unavailable");
		assert.throws(() => env.provider.watch(malformed), (err: unknown) => (err as FileSystemErrorStub).code === "Unavailable");

		// Valid authority works synchronously in watch
		const valid = env.buildServerUri(env.panel1.id, "c8778132", "/config.yml") as unknown as vscode.Uri;
		const watcher = env.provider.watch(valid);
		watcher.dispose();
	} finally {
		env.cleanup();
	}
});

test("removing a panel causes open scoped URIs for that panel to fail cleanly without falling back to another panel", async () => {
	const env = await setupMultiServerEnv();
	try {
		const tabUriA = env.buildServerUri(env.panel1.id, "c8778132", "/config.yml") as unknown as vscode.Uri;
		const tabUriB = env.buildServerUri(env.panel2.id, "c8778132", "/config.yml") as unknown as vscode.Uri;

		// Activate panel2 as active, then remove panel1
		await env.store.activatePanel(env.panel2.id, "c8778132");
		await env.store.removePanel(env.panel1.id);

		await assert.rejects(
			env.provider.readFile(tabUriA),
			(err: unknown) => (err as FileSystemErrorStub).code === "Unavailable"
		);
		await assert.rejects(
			env.provider.writeFile(tabUriA, new TextEncoder().encode("fail"), { create: true, overwrite: true }),
			(err: unknown) => (err as FileSystemErrorStub).code === "Unavailable"
		);
		// Panel2 still works unaffected
		assert.equal(new TextDecoder().decode(await env.provider.readFile(tabUriB)), "beta-c8778132");
	} finally {
		env.cleanup();
	}
});

test("legacy unscoped codenexus:/ URI works before server switch and refuses to silently redirect after switching servers", async () => {
	const env = await setupMultiServerEnv();
	try {
		const legacyUri = vscodeStub.Uri.parse("codenexus:/config.yml") as unknown as vscode.Uri;
		assert.equal(new TextDecoder().decode(await env.provider.readFile(legacyUri)), "alpha-c8778132");

		// Switch active server to beta
		await env.store.activatePanel(env.panel2.id, "c8778132");

		// Legacy unscoped URI MUST fail rather than silently redirecting to beta
		await assert.rejects(
			env.provider.readFile(legacyUri),
			(err: unknown) => (err as FileSystemErrorStub).code === "Unavailable"
		);
		await assert.rejects(
			env.provider.writeFile(legacyUri, new TextEncoder().encode("unsafe"), { create: true, overwrite: true }),
			(err: unknown) => (err as FileSystemErrorStub).code === "Unavailable"
		);
	} finally {
		env.cleanup();
	}
});
