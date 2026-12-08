import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import path from "node:path";
import { test } from "node:test";
import type * as vscode from "vscode";
import type * as ExtensionModule from "../extension";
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
		return {
			dispose: () => {
				const idx = this.listeners.indexOf(listener);
				if (idx >= 0) {this.listeners.splice(idx, 1);}
			}
		};
	};
	public fire(value: T): void {
		for (const listener of [...this.listeners]) {
			listener(value);
		}
	}
}

class ThemeIconStub {
	public constructor(public readonly id: string) {}
}

class TreeItemStub {
	public description?: string;
	public id?: string;
	public contextValue?: string;
	public iconPath?: ThemeIconStub;
	public tooltip?: string;
	public command?: unknown;
	public constructor(
		public readonly label: string,
		public readonly collapsibleState: number
	) {}
}

interface WorkspaceFolderStub {
	readonly uri: UriStub
	readonly name: string
}

interface HostHarnessState {
	config: Record<string, unknown>
	workspaceFolders: WorkspaceFolderStub[]
	registeredCommands: Map<string, (...args: unknown[]) => unknown>
	duplicateCommands: string[]
	fileSystemProviders: Map<string, { provider: vscode.FileSystemProvider; options: unknown; disposed: boolean }>
	treeProviders: Map<string, { provider: vscode.TreeDataProvider<unknown>; disposed: boolean }>
	outputChannels: Array<{ name: string; lines: string[]; shown: boolean; disposed: boolean }>
	executedCommands: string[]
	infoMessages: string[]
	warningMessages: string[]
	errorMessages: string[]
	statusBarMessages: string[]
	inputBoxQueue: Array<(options?: vscode.InputBoxOptions) => Promise<string | undefined> | string | undefined>
	quickPickQueue: Array<(items: unknown) => Promise<unknown> | unknown>
	messageChoiceQueue: Array<string | undefined>
	activeTextEditor: unknown
	throwOnRegisterFs?: Error
	throwOnRegisterTree?: Error
	throwOnRegisterCommandAt?: number
	configEmitter: EventEmitterStub<{ affectsConfiguration(section: string): boolean }>
}

const createHarnessState = (): HostHarnessState => ({
	config: {
		panels: [],
		activePanelId: "",
		panelUrl: "",
		serverId: "",
		proxyUrl: "",
		apiKey: ""
	},
	workspaceFolders: [],
	registeredCommands: new Map(),
	duplicateCommands: [],
	fileSystemProviders: new Map(),
	treeProviders: new Map(),
	outputChannels: [],
	executedCommands: [],
	infoMessages: [],
	warningMessages: [],
	errorMessages: [],
	statusBarMessages: [],
	inputBoxQueue: [],
	quickPickQueue: [],
	messageChoiceQueue: [],
	activeTextEditor: undefined,
	configEmitter: new EventEmitterStub()
});

let hostState = createHarnessState();

const vscodeStub = {
	EventEmitter: EventEmitterStub,
	ThemeIcon: ThemeIconStub,
	TreeItem: TreeItemStub,
	TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
	FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
	FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
	FilePermission: { Readonly: 1 },
	FileSystemError: FileSystemErrorStub,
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
			if (hostState.throwOnRegisterCommandAt && hostState.registeredCommands.size + 1 === hostState.throwOnRegisterCommandAt) {
				throw new Error("Failed registering command " + id);
			}
			if (hostState.registeredCommands.has(id)) {
				hostState.duplicateCommands.push(id);
			}
			hostState.registeredCommands.set(id, handler);
			return {
				dispose: () => {
					hostState.registeredCommands.delete(id);
				}
			};
		},
		async executeCommand(id: string) {
			hostState.executedCommands.push(id);
			return undefined;
		}
	},
	window: {
		get activeTextEditor() {
			return hostState.activeTextEditor;
		},
		createOutputChannel(name: string) {
			const record = { name, lines: [] as string[], shown: false, disposed: false };
			hostState.outputChannels.push(record);
			return {
				appendLine: (msg: string) => record.lines.push(msg),
				show: () => { record.shown = true; },
				dispose: () => { record.disposed = true; }
			};
		},
		registerTreeDataProvider(id: string, provider: vscode.TreeDataProvider<unknown>) {
			if (hostState.throwOnRegisterTree) {throw hostState.throwOnRegisterTree;}
			const entry = { provider, disposed: false };
			hostState.treeProviders.set(id, entry);
			return {
				dispose: () => {
					entry.disposed = true;
					hostState.treeProviders.delete(id);
				}
			};
		},
		async showInputBox(options?: vscode.InputBoxOptions) {
			const next = hostState.inputBoxQueue.shift();
			return next ? await next(options) : undefined;
		},
		async showQuickPick(items: unknown) {
			const next = hostState.quickPickQueue.shift();
			return next ? await next(items) : undefined;
		},
		async showInformationMessage(message: string) {
			hostState.infoMessages.push(message);
			return hostState.messageChoiceQueue.shift();
		},
		async showWarningMessage(message: string) {
			hostState.warningMessages.push(message);
			return hostState.messageChoiceQueue.shift();
		},
		async showErrorMessage(message: string) {
			hostState.errorMessages.push(message);
			return hostState.messageChoiceQueue.shift();
		},
		setStatusBarMessage(message: string) {
			hostState.statusBarMessages.push(message);
			return { dispose: () => undefined };
		}
	},
	workspace: {
		get workspaceFolders() {
			return hostState.workspaceFolders;
		},
		updateWorkspaceFolders(start: number, deleteCount: number | undefined, ...foldersToAdd: WorkspaceFolderStub[]) {
			hostState.workspaceFolders.splice(start, deleteCount ?? 0, ...foldersToAdd);
			return true;
		},
		registerFileSystemProvider(scheme: string, provider: vscode.FileSystemProvider, options: unknown) {
			if (hostState.throwOnRegisterFs) {throw hostState.throwOnRegisterFs;}
			const entry = { provider, options, disposed: false };
			hostState.fileSystemProviders.set(scheme, entry);
			return {
				dispose: () => {
					entry.disposed = true;
					hostState.fileSystemProviders.delete(scheme);
				}
			};
		},
		onDidChangeConfiguration(listener: (event: { affectsConfiguration(section: string): boolean }) => void) {
			return hostState.configEmitter.event(listener);
		},
		getConfiguration() {
			return {
				get<T>(key: string, defaultValue?: T): T {
					return (key in hostState.config && hostState.config[key] !== undefined ? hostState.config[key] : defaultValue) as T;
				},
				async update(key: string, value: unknown): Promise<void> {
					hostState.config[key] = value === undefined ? (key === "panels" ? [] : "") : value;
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
	public readonly storeMap = new Map<string, string>();
	public failOnGet = false;
	public readonly onDidChange = new EventEmitterStub<vscode.SecretStorageChangeEvent>().event;

	public async get(key: string): Promise<string | undefined> {
		if (this.failOnGet) {throw new Error("SecretStorage unavailable");}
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

const createContext = (secrets = new SecretStorageStub()) => {
	const subscriptions: vscode.Disposable[] = [];
	return {
		secrets,
		subscriptions,
		context: { secrets, subscriptions } as unknown as vscode.ExtensionContext
	};
};

const disposeContext = (subscriptions: vscode.Disposable[]): void => {
	for (let i = subscriptions.length - 1; i >= 0; i--) {
		subscriptions[i].dispose();
	}
	subscriptions.length = 0;
};

const withMockFetch = async (
	handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response,
	fn: () => Promise<void>
): Promise<void> => {
	const previousFetch = globalThis.fetch;
	globalThis.fetch = handler as typeof fetch;
	try {
		await fn();
	} finally {
		globalThis.fetch = previousFetch;
	}
};

const loadExtModules = async () => {
	const ext = await import("../extension.js") as typeof ExtensionModule;
	const serverUri = await import("../uri/serverUri.js") as typeof ServerUriModule;
	return { ext, serverUri };
};

test("activate registers every package.json command once, registers providers/listeners, and disposes cleanly", async () => {
	hostState = createHarnessState();
	const { ext } = await loadExtModules();
	const pkgPath = path.resolve(__dirname, "../../package.json");
	const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
		contributes: { commands: Array<{ command: string }> }
	};
	const declaredCommands = pkg.contributes.commands.map(c => c.command).sort();

	const { context, subscriptions } = createContext();
	await ext.activate(context);

	// 1:1 command coverage, zero duplicates
	assert.deepEqual([...hostState.registeredCommands.keys()].sort(), declaredCommands);
	assert.equal(hostState.duplicateCommands.length, 0);

	// Providers and output channel
	assert.equal(hostState.outputChannels.length, 1);
	assert.equal(hostState.outputChannels[0].name, "Code Nexus file system");
	assert.ok(hostState.fileSystemProviders.has("codenexus"));
	assert.deepEqual(hostState.fileSystemProviders.get("codenexus")!.options, { isCaseSensitive: true });
	assert.ok(hostState.treeProviders.has("codenexus.panels"));

	// Total tracked disposables: output (1) + fs (1) + tree (1) + config (1) + 11 commands = 15
	assert.equal(subscriptions.length, 4 + declaredCommands.length);

	// Disposal cleans up every owner and allows clean re-activation
	ext.deactivate();
	disposeContext(subscriptions);
	assert.equal(hostState.outputChannels[0].disposed, true);
	assert.equal(hostState.fileSystemProviders.size, 0);
	assert.equal(hostState.treeProviders.size, 0);
	assert.equal(hostState.registeredCommands.size, 0);

	const second = createContext();
	await ext.activate(second.context);
	assert.equal(hostState.registeredCommands.size, declaredCommands.length);
	disposeContext(second.subscriptions);
});

test("onDidChangeConfiguration reacts only to codenexus-vsc settings", async () => {
	hostState = createHarnessState();
	const { ext } = await loadExtModules();
	const { context, subscriptions } = createContext();
	await ext.activate(context);

	const treeProvider = hostState.treeProviders.get("codenexus.panels")!.provider as vscode.TreeDataProvider<unknown>;
	let treeRefreshCount = 0;
	treeProvider.onDidChangeTreeData!(() => { treeRefreshCount++; });

	hostState.configEmitter.fire({ affectsConfiguration: section => section === "editor.tabSize" });
	assert.equal(treeRefreshCount, 0);

	hostState.configEmitter.fire({ affectsConfiguration: section => section === "codenexus-vsc.serverId" });
	assert.equal(treeRefreshCount, 1);

	disposeContext(subscriptions);
});

test("failed provider or command registration rolls back all partial disposables cleanly", async () => {
	const { ext } = await loadExtModules();

	// 1. Failed FileSystemProvider registration
	hostState = createHarnessState();
	hostState.throwOnRegisterFs = new Error("FS registration failed");
	const ctx1 = createContext();
	await assert.rejects(ext.activate(ctx1.context), /FS registration failed/);
	assert.equal(ctx1.subscriptions.length, 0);
	assert.equal(hostState.outputChannels[0].disposed, true);

	// 2. Failed TreeDataProvider registration rolls back FileSystemProvider & OutputChannel
	hostState = createHarnessState();
	hostState.throwOnRegisterTree = new Error("Tree registration failed");
	const ctx2 = createContext();
	await assert.rejects(ext.activate(ctx2.context), /Tree registration failed/);
	assert.equal(ctx2.subscriptions.length, 0);
	assert.equal(hostState.fileSystemProviders.size, 0);
	assert.equal(hostState.outputChannels[0].disposed, true);

	// 3. Unexpected exception mid-command registration rolls back earlier commands, providers, and output
	hostState = createHarnessState();
	hostState.throwOnRegisterCommandAt = 4;
	const ctx3 = createContext();
	await assert.rejects(ext.activate(ctx3.context), /Failed registering command/);
	assert.equal(ctx3.subscriptions.length, 0);
	assert.equal(hostState.registeredCommands.size, 0);
	assert.equal(hostState.fileSystemProviders.size, 0);
	assert.equal(hostState.treeProviders.size, 0);
	assert.equal(hostState.outputChannels[0].disposed, true);
});

test("activation survives SecretStorage read failures and disconnected state, and tree tolerates invalid panelUrl", async () => {
	hostState = createHarnessState();
	hostState.config.panels = [{ id: "bad-panel", name: "Broken", panelUrl: "not a valid url" }];
	hostState.config.activePanelId = "bad-panel";
	const secrets = new SecretStorageStub();
	secrets.failOnGet = true;

	const { ext } = await loadExtModules();
	const { context, subscriptions } = createContext(secrets);
	await ext.activate(context);

	assert.ok(hostState.outputChannels[0].lines.some(line => line.includes("Could not restore connection")));

	const treeProvider = hostState.treeProviders.get("codenexus.panels")!.provider as vscode.TreeDataProvider<unknown>;
	const children = await treeProvider.getChildren(undefined);
	assert.equal(children!.length, 1);
	const item = await treeProvider.getTreeItem(children![0]);
	assert.equal(item.description, "not a valid url");

	disposeContext(subscriptions);
});

test("codenexus-vsc.init validates inputs, handles cancellation, prevents concurrent runs, and completes setup", async () => {
	hostState = createHarnessState();
	const { ext, serverUri } = await loadExtModules();
	const secrets = new SecretStorageStub();
	const { context, subscriptions } = createContext(secrets);
	await ext.activate(context);

	const initCmd = hostState.registeredCommands.get("codenexus-vsc.init")!;
	const validKey = "rtlc_" + "x".repeat(43);

	// 1. Cancellation at step 1 does nothing
	hostState.inputBoxQueue.push(() => undefined);
	await initCmd();
	assert.equal((hostState.config.panels as unknown[]).length, 0);

	// 2. Concurrent re-entry guard while awaiting step 1
	let releaseStep1!: (v: string | undefined) => void;
	hostState.inputBoxQueue.push(() => new Promise<string | undefined>(resolve => { releaseStep1 = resolve; }));
	const inFlightInit = initCmd();
	await initCmd(); // Ignored because setupInProgress = true
	assert.ok(hostState.outputChannels[0].lines.some(line => line.includes("Setup is already in progress")));
	releaseStep1(undefined);
	await inFlightInit;

	// 3. Invalid API response / empty servers / network error resets setupInProgress
	hostState.inputBoxQueue.push(
		() => "Prod",
		() => validKey
	);
	await withMockFetch(async () => new Response(JSON.stringify({ invalid: true }), { status: 200 }), async () => {
		await initCmd();
	});
	assert.ok(hostState.errorMessages.some(msg => msg.includes("Code Nexus setup failed")));
	assert.equal((hostState.config.panels as unknown[]).length, 0);

	// 4. Empty server list informs user and aborts cleanly
	hostState.inputBoxQueue.push(
		() => "Prod",
		() => validKey
	);
	await withMockFetch(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }), async () => {
		await initCmd();
	});
	assert.ok(hostState.infoMessages.some(msg => msg.includes("no accessible servers")));

	// 5. Default happy path (promptForPanelUrl=false): skips URL prompt and uses https://panel.codnex.xyz
	let keyValidator!: (v: string) => unknown;
	let requestedHost = "";
	hostState.inputBoxQueue.push(
		() => "Prod",
		opts => { keyValidator = opts!.validateInput as (v: string) => unknown; return validKey; }
	);
	hostState.quickPickQueue.push(items => (items as Array<unknown>)[0]);

	await withMockFetch(async input => {
		const url = new URL(String(input));
		requestedHost = url.hostname;
		if (url.pathname === "/api/client/") {
			return new Response(JSON.stringify({
				data: [{ attributes: { identifier: "abc12345", name: "Survival" } }]
			}), { status: 200 });
		}
		if (url.pathname.endsWith("/files/list")) {
			return new Response(JSON.stringify({ data: [] }), { status: 200 });
		}
		return new Response(null, { status: 404 });
	}, async () => {
		await initCmd();
	});

	assert.equal(requestedHost, "panel.codnex.xyz");
	assert.equal(keyValidator("bad"), "Enter a valid panel client API key");
	assert.equal(keyValidator(validKey), undefined);

	const panels = hostState.config.panels as Array<{ id: string; panelUrl: string }>;
	assert.equal(panels.length, 1);
	assert.equal(panels[0].panelUrl, "https://panel.codnex.xyz");
	assert.equal(hostState.workspaceFolders.length, 1);
	assert.equal(hostState.workspaceFolders[0].uri.authority, serverUri.encodeServerAuthority(panels[0].id, "abc12345"));

	// 6. Custom panelUrl in settings with promptForPanelUrl=false uses configured URL without prompting
	hostState.config.panelUrl = "https://custom.example.test/";
	hostState.inputBoxQueue.push(
		() => "Custom",
		() => validKey
	);
	hostState.quickPickQueue.push(items => (items as Array<unknown>)[0]);
	await withMockFetch(async input => {
		const url = new URL(String(input));
		requestedHost = url.hostname;
		if (url.pathname === "/api/client/") {
			return new Response(JSON.stringify({ data: [{ attributes: { identifier: "def67890", name: "CustomSrv" } }] }), { status: 200 });
		}
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	}, async () => {
		await initCmd();
	});
	assert.equal(requestedHost, "custom.example.test");
	assert.equal((hostState.config.panels as Array<{ panelUrl: string }>)[1].panelUrl, "https://custom.example.test");

	// 7. promptForPanelUrl=true prompts for URL with validator and pre-filled value
	hostState.config.panelUrl = "";
	hostState.config.promptForPanelUrl = true;
	let urlValidator!: (v: string) => unknown;
	let prefilledUrl: string | undefined;
	hostState.inputBoxQueue.push(
		() => "SelfHosted",
		opts => {
			prefilledUrl = opts!.value;
			urlValidator = opts!.validateInput as (v: string) => unknown;
			return "https://selfhosted.example.test/";
		},
		() => validKey
	);
	hostState.quickPickQueue.push(items => (items as Array<unknown>)[0]);
	await withMockFetch(async input => {
		const url = new URL(String(input));
		requestedHost = url.hostname;
		if (url.pathname === "/api/client/") {
			return new Response(JSON.stringify({ data: [{ attributes: { identifier: "ghi11111", name: "SelfSrv" } }] }), { status: 200 });
		}
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	}, async () => {
		await initCmd();
	});
	assert.equal(prefilledUrl, "https://panel.codnex.xyz");
	assert.equal(urlValidator(""), "Enter a panel URL");
	assert.equal(urlValidator("ftp://example.com"), "Use an HTTP or HTTPS URL");
	assert.equal(urlValidator("https://panel.example.test"), undefined);
	assert.equal(requestedHost, "selfhosted.example.test");

	disposeContext(subscriptions);
});

test("switchServer, openPanelServer, removePanel, editConfig, refresh, reset, and power commands work safely across edge cases", async () => {
	hostState = createHarnessState();
	const { ext, serverUri } = await loadExtModules();
	const secrets = new SecretStorageStub();
	const validKey = "rtlc_" + "a".repeat(43);
	hostState.config.panels = [
		{ id: "p1", name: "Panel 1", panelUrl: "https://p1.example.test" },
		{ id: "p2", name: "Panel 2", panelUrl: "https://p2.example.test" }
	];
	await secrets.store("codenexus-vsc.panel.p1.apiKey", validKey);
	await secrets.store("codenexus-vsc.panel.p2.apiKey", "rtlc_" + "b".repeat(43));

	const { context, subscriptions } = createContext(secrets);
	await ext.activate(context);

	// 1. Power command fails safely when no active server is configured
	await hostState.registeredCommands.get("codenexus-vsc.powerStart")!();
	assert.ok(hostState.errorMessages.some(msg => msg.includes("No saved Code Nexus connection")));

	// 2. openPanelServer rejects missing/invalid arguments without mounting "undefined"
	await hostState.registeredCommands.get("codenexus-vsc.openPanelServer")!();
	await hostState.registeredCommands.get("codenexus-vsc.openPanelServer")!("p1", "");
	assert.equal(hostState.workspaceFolders.length, 0);

	// 3. openPanelServer with valid args mounts scoped folder
	const powerSignals: Array<{ host: string; serverId: string; signal: string }> = [];
	let listStatus = 200;
	await withMockFetch(async (input, init) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("/files/list")) {
			if (listStatus !== 200) {return new Response(JSON.stringify({ message: "Unauthorized" }), { status: listStatus });}
			return new Response(JSON.stringify({ data: [] }), { status: 200 });
		}
		if (url.pathname === "/api/client/") {
			return new Response(JSON.stringify({
				data: [
					{ attributes: { identifier: "srv00001", name: "One" } },
					{ attributes: { identifier: "srv00002", name: "Two" } }
				]
			}), { status: 200 });
		}
		if (url.pathname.endsWith("/power")) {
			if (listStatus === 401) {return new Response(JSON.stringify({ message: "Expired token" }), { status: 401 });}
			const serverId = url.pathname.split("/")[4];
			const body = JSON.parse(String(init?.body)) as { signal: string };
			powerSignals.push({ host: url.hostname, serverId, signal: body.signal });
			return new Response(null, { status: 204 });
		}
		return new Response(null, { status: 404 });
	}, async () => {
		await hostState.registeredCommands.get("codenexus-vsc.openPanelServer")!("p1", "srv00001", "One");
		await hostState.registeredCommands.get("codenexus-vsc.openPanelServer")!("p2", "srv00099", "Beta");
		assert.equal(hostState.workspaceFolders.length, 2);
		assert.equal(hostState.config.activePanelId, "p2");

		// Power commands work with NO activeTextEditor (Command Palette) -> targets active p2:srv00099
		assert.equal(hostState.activeTextEditor, undefined);
		await hostState.registeredCommands.get("codenexus-vsc.powerStart")!();
		await hostState.registeredCommands.get("codenexus-vsc.powerStop")!();
		await hostState.registeredCommands.get("codenexus-vsc.powerRestart")!();
		await hostState.registeredCommands.get("codenexus-vsc.powerKill")!();
		assert.deepEqual(powerSignals.slice(0, 4).map(s => `${s.host}:${s.serverId}:${s.signal}`), [
			"p2.example.test:srv00099:start",
			"p2.example.test:srv00099:stop",
			"p2.example.test:srv00099:restart",
			"p2.example.test:srv00099:kill"
		]);

		// Power command from editor/title with scoped resourceUri targets p1:srv00001 even though p2 is active
		const scopedUriP1 = serverUri.buildServerUri("p1", "srv00001", "/server.properties") as unknown as vscode.Uri;
		await hostState.registeredCommands.get("codenexus-vsc.powerRestart")!(scopedUriP1);
		assert.equal(powerSignals[4].host, "p1.example.test");
		assert.equal(powerSignals[4].serverId, "srv00001");
		assert.equal(powerSignals[4].signal, "restart");

		// switchServer: switching on active panel p2
		hostState.quickPickQueue.push(items => (items as Array<{ description: string }>).find(i => i.description === "srv00002"));
		await hostState.registeredCommands.get("codenexus-vsc.switchServer")!();
		assert.equal(hostState.config.serverId, "srv00002");

		// editConfig and refresh
		await hostState.registeredCommands.get("codenexus-vsc.editConfig")!();
		await hostState.registeredCommands.get("codenexus-vsc.refresh")!();
		assert.ok(hostState.executedCommands.includes("workbench.action.openSettingsJson"));
		assert.ok(hostState.executedCommands.includes("workbench.files.action.refreshFilesExplorer"));

		// Expired credentials (401) during power and refresh surface error messages cleanly
		listStatus = 401;
		await hostState.registeredCommands.get("codenexus-vsc.powerStart")!();
		await hostState.registeredCommands.get("codenexus-vsc.refresh")!();
		assert.ok(hostState.errorMessages.some(msg => msg.includes("Expired token")));
		assert.ok(hostState.errorMessages.some(msg => msg.includes("Could not refresh Code Nexus files")));
		listStatus = 200;

		// removePanel: cancelling keeps panel; confirming removes panel and its folders
		hostState.messageChoiceQueue.push(undefined);
		await hostState.registeredCommands.get("codenexus-vsc.removePanel")!({ id: "p1" });
		assert.equal((hostState.config.panels as unknown[]).length, 2);

		hostState.messageChoiceQueue.push("Remove");
		await hostState.registeredCommands.get("codenexus-vsc.removePanel")!({ id: "p1" });
		assert.equal((hostState.config.panels as unknown[]).length, 1);
		assert.equal(hostState.workspaceFolders.some(f => f.uri.authority === serverUri.encodeServerAuthority("p1", "srv00001")), false);

		// reset clears remaining panels, secrets, and workspace folders
		await hostState.registeredCommands.get("codenexus-vsc.reset")!();
		assert.equal((hostState.config.panels as unknown[]).length, 0);
		assert.equal(hostState.workspaceFolders.length, 0);
		assert.equal(secrets.storeMap.size, 0);
	});

	disposeContext(subscriptions);
});
