import assert from "node:assert/strict";
import Module from "node:module";
import { test } from "node:test";
import type * as vscode from "vscode";
import type { ConfiguredPanel, ConnectionStore as ConnectionStoreClass } from "../config/connectionStore";
import type { PanelTreeProvider as PanelTreeProviderClass } from "../views/panelTreeProvider";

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

const vscodeStub = {
	EventEmitter: EventEmitterStub,
	ThemeIcon: ThemeIconStub,
	TreeItem: TreeItemStub,
	TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
	ConfigurationTarget: { Global: 1 },
	workspace: {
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

const loadModules = async () => {
	const { ConnectionStore } = await import("../config/connectionStore.js") as {
		ConnectionStore: typeof ConnectionStoreClass
	};
	const { PanelTreeProvider } = await import("../views/panelTreeProvider.js") as {
		PanelTreeProvider: typeof PanelTreeProviderClass
	};
	return { ConnectionStore, PanelTreeProvider };
};

const resetConfig = (panels: ConfiguredPanel[], activePanelId = "", serverId = "srv00001", proxyUrl = ""): void => {
	configState.panels = panels;
	configState.activePanelId = activePanelId;
	configState.panelUrl = panels.find(p => p.id === activePanelId)?.panelUrl ?? "";
	configState.serverId = serverId;
	configState.proxyUrl = proxyUrl;
	configState.apiKey = "";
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

test("PanelTreeProvider limits /resources concurrency to 5 for 25 servers and preserves server order", async () => {
	const { ConnectionStore, PanelTreeProvider } = await loadModules();
	const panel: ConfiguredPanel = { id: "p1", name: "Prod", panelUrl: "https://panel1.example.test" };
	resetConfig([panel], "p1");

	const secrets = new SecretStorageStub();
	await secrets.store("codenexus-vsc.panel.p1.apiKey", "rtlc_" + "a".repeat(43));
	const store = new ConnectionStore(secrets, () => undefined);
	const tree = new PanelTreeProvider(store, () => undefined);

	let inFlightResources = 0;
	let maxConcurrentResources = 0;
	let totalCalls = 0;

	await withMockFetch(async input => {
		totalCalls++;
		const url = new URL(String(input));
		if (url.pathname === "/api/client/") {
			const data = Array.from({ length: 25 }, (_, i) => ({
				attributes: { identifier: `srv${String(i + 1).padStart(5, "0")}`, name: `Server ${i + 1}` }
			}));
			return new Response(JSON.stringify({ data }), { status: 200 });
		}
		if (url.pathname.endsWith("/resources")) {
			inFlightResources++;
			if (inFlightResources > maxConcurrentResources) {
				maxConcurrentResources = inFlightResources;
			}
			await new Promise(resolve => setTimeout(resolve, 10));
			inFlightResources--;
			return new Response(JSON.stringify({ attributes: { current_state: "running", is_suspended: false } }), { status: 200 });
		}
		return new Response(null, { status: 404 });
	}, async () => {
		const panels = await tree.getChildren();
		const children = await tree.getChildren(panels[0]);
		assert.equal(children.length, 25);
		assert.equal(totalCalls, 26);
		assert.equal(maxConcurrentResources, 5);
		assert.deepEqual(
			children.map(node => (node as { server: { attributes: { name: string } } }).server.attributes.name),
			Array.from({ length: 25 }, (_, i) => `Server ${i + 1}`)
		);
	});
});

test("concurrent getChildren calls for the same panel coalesce into one request flow and clean up", async () => {
	const { ConnectionStore, PanelTreeProvider } = await loadModules();
	const panel: ConfiguredPanel = { id: "p1", name: "Prod", panelUrl: "https://panel1.example.test" };
	resetConfig([panel], "p1");

	const secrets = new SecretStorageStub();
	await secrets.store("codenexus-vsc.panel.p1.apiKey", "rtlc_" + "a".repeat(43));
	const store = new ConnectionStore(secrets, () => undefined);
	const tree = new PanelTreeProvider(store, () => undefined);

	let listCalls = 0;
	let resourceCalls = 0;

	await withMockFetch(async input => {
		const url = new URL(String(input));
		await new Promise(resolve => setTimeout(resolve, 15));
		if (url.pathname === "/api/client/") {
			listCalls++;
			return new Response(JSON.stringify({
				data: [
					{ attributes: { identifier: "srv00001", name: "Alpha" } },
					{ attributes: { identifier: "srv00002", name: "Beta" } }
				]
			}), { status: 200 });
		}
		resourceCalls++;
		return new Response(JSON.stringify({ attributes: { current_state: "running", is_suspended: false } }), { status: 200 });
	}, async () => {
		const panels = await tree.getChildren();
		const [first, second, third] = await Promise.all([
			tree.getChildren(panels[0]),
			tree.getChildren(panels[0]),
			tree.getChildren(panels[0])
		]);
		assert.equal(first.length, 2);
		assert.equal(second.length, 2);
		assert.equal(third.length, 2);
		assert.equal(listCalls, 1);
		assert.equal(resourceCalls, 2);

		// Refresh cleans up and allows a fresh request
		tree.refresh();
		await tree.getChildren(panels[0]);
		assert.equal(listCalls, 2);
		assert.equal(resourceCalls, 4);
	});
});

test("different panels run independent in-flight requests without blocking each other", async () => {
	const { ConnectionStore, PanelTreeProvider } = await loadModules();
	const panelA: ConfiguredPanel = { id: "p1", name: "Panel A", panelUrl: "https://a.example.test" };
	const panelB: ConfiguredPanel = { id: "p2", name: "Panel B", panelUrl: "https://b.example.test" };
	resetConfig([panelA, panelB], "p1");

	const secrets = new SecretStorageStub();
	await secrets.store("codenexus-vsc.panel.p1.apiKey", "rtlc_" + "a".repeat(43));
	await secrets.store("codenexus-vsc.panel.p2.apiKey", "rtlc_" + "b".repeat(43));
	const store = new ConnectionStore(secrets, () => undefined);
	const tree = new PanelTreeProvider(store, () => undefined);

	let releasePanelA!: () => void;
	const panelAGate = new Promise<void>(resolve => { releasePanelA = resolve; });

	await withMockFetch(async input => {
		const url = new URL(String(input));
		if (url.hostname === "a.example.test") {
			await panelAGate;
		}
		if (url.pathname === "/api/client/") {
			return new Response(JSON.stringify({
				data: [{ attributes: { identifier: url.hostname === "a.example.test" ? "aaaa0001" : "bbbb0001", name: url.hostname } }]
			}), { status: 200 });
		}
		return new Response(JSON.stringify({ attributes: { current_state: "running", is_suspended: false } }), { status: 200 });
	}, async () => {
		const panels = await tree.getChildren();
		const promiseA = tree.getChildren(panels[0]);
		const childrenB = await tree.getChildren(panels[1]);
		assert.equal(childrenB.length, 1);
		assert.equal((childrenB[0] as { server: { attributes: { identifier: string } } }).server.attributes.identifier, "bbbb0001");

		releasePanelA();
		const childrenA = await promiseA;
		assert.equal(childrenA.length, 1);
		assert.equal((childrenA[0] as { server: { attributes: { identifier: string } } }).server.attributes.identifier, "aaaa0001");
	});
});

test("ConnectionStore reuses panel clients and replaces or evicts them on credential/config changes", async () => {
	const { ConnectionStore } = await loadModules();
	const panel: ConfiguredPanel = { id: "p1", name: "Prod", panelUrl: "https://panel1.example.test" };
	resetConfig([panel], "p1", "srv00001");

	const secrets = new SecretStorageStub();
	await secrets.store("codenexus-vsc.panel.p1.apiKey", "rtlc_" + "a".repeat(43));
	const store = new ConnectionStore(secrets, () => undefined);

	const c1 = await store.clientForPanel("p1");
	const c2 = await store.clientForPanel("p1");
	const restored = await store.restore();
	assert.ok(c1);
	assert.equal(c1, c2);
	assert.equal(c1, restored);

	// Change proxyUrl -> replaces client
	configState.proxyUrl = "https://proxy.example.test/";
	const c3 = await store.clientForPanel("p1");
	assert.ok(c3);
	assert.notEqual(c3, c1);

	// Change API key -> replaces client
	await secrets.store("codenexus-vsc.panel.p1.apiKey", "rtlc_" + "b".repeat(43));
	const c4 = await store.clientForPanel("p1");
	assert.ok(c4);
	assert.notEqual(c4, c3);

	// Change panelUrl -> replaces client
	configState.panels = [{ id: "p1", name: "Prod", panelUrl: "https://panel2.example.test" }];
	const c5 = await store.clientForPanel("p1");
	assert.ok(c5);
	assert.notEqual(c5, c4);

	// Remove panel -> evicts client and returns undefined
	await store.removePanel("p1");
	const afterRemove = await store.clientForPanel("p1");
	assert.equal(afterRemove, undefined);
});

test("HTTP 429 cooldown stops remaining queued resource fetches and suppresses repeat calls during cooldown", async () => {
	const { ConnectionStore, PanelTreeProvider } = await loadModules();
	const panel: ConfiguredPanel = { id: "p1", name: "Prod", panelUrl: "https://panel1.example.test" };
	resetConfig([panel], "p1");

	const secrets = new SecretStorageStub();
	await secrets.store("codenexus-vsc.panel.p1.apiKey", "rtlc_" + "a".repeat(43));
	const store = new ConnectionStore(secrets, () => undefined);
	const tree = new PanelTreeProvider(store, () => undefined);

	let httpCalls = 0;
	let resourceCalls = 0;

	await withMockFetch(async input => {
		httpCalls++;
		const url = new URL(String(input));
		if (url.pathname === "/api/client/") {
			const data = Array.from({ length: 15 }, (_, i) => ({
				attributes: { identifier: `srv${String(i + 1).padStart(5, "0")}`, name: `Server ${i + 1}` }
			}));
			return new Response(JSON.stringify({ data }), { status: 200 });
		}
		resourceCalls++;
		// Trigger 429 immediately on first batch
		return new Response("{}", { status: 429, headers: { "Retry-After": "30" } });
	}, async () => {
		const panels = await tree.getChildren();
		const children = await tree.getChildren(panels[0]);
		assert.equal(children.length, 15);
		// Only initial concurrent batch (<=5) ran before short-circuiting the remaining 10 queued items
		assert.ok(resourceCalls <= 5, `expected <= 5 resource calls, got ${resourceCalls}`);
		assert.ok(children.every(node => (node as { status: string }).status === "status unavailable"));

		const callsBeforeRefresh = httpCalls;
		// Even after manual refresh during the 30s cooldown, shared client blocks all HTTP requests
		tree.refresh();
		const afterRefresh = await tree.getChildren(panels[0]);
		assert.equal(afterRefresh.length, 0);
		assert.equal(httpCalls, callsBeforeRefresh);
	});
});

test("individual server resource failures do not fail the remaining servers in the panel tree", async () => {
	const { ConnectionStore, PanelTreeProvider } = await loadModules();
	const panel: ConfiguredPanel = { id: "p1", name: "Prod", panelUrl: "https://panel1.example.test" };
	resetConfig([panel], "p1");

	const secrets = new SecretStorageStub();
	await secrets.store("codenexus-vsc.panel.p1.apiKey", "rtlc_" + "a".repeat(43));
	const store = new ConnectionStore(secrets, () => undefined);
	const tree = new PanelTreeProvider(store, () => undefined);

	await withMockFetch(async input => {
		const url = new URL(String(input));
		if (url.pathname === "/api/client/") {
			return new Response(JSON.stringify({
				data: [
					{ attributes: { identifier: "srv00001", name: "Healthy 1" } },
					{ attributes: { identifier: "srv00002", name: "Broken 2" } },
					{ attributes: { identifier: "srv00003", name: "Suspended 3" } }
				]
			}), { status: 200 });
		}
		if (url.pathname.includes("/srv00002/")) {
			return new Response(JSON.stringify({ message: "Daemon offline" }), { status: 500 });
		}
		if (url.pathname.includes("/srv00003/")) {
			return new Response(JSON.stringify({ attributes: { current_state: "offline", is_suspended: true } }), { status: 200 });
		}
		return new Response(JSON.stringify({ attributes: { current_state: "running", is_suspended: false } }), { status: 200 });
	}, async () => {
		const panels = await tree.getChildren();
		const children = await tree.getChildren(panels[0]);
		assert.deepEqual(
			children.map(node => (node as { status: string }).status),
			["running", "status unavailable", "suspended"]
		);
	});
});

test("refresh invalidates in-flight fetches so callers and cache never receive stale server lists", async () => {
	const { ConnectionStore, PanelTreeProvider } = await loadModules();
	const panel: ConfiguredPanel = { id: "p1", name: "Prod", panelUrl: "https://panel1.example.test" };
	resetConfig([panel], "p1");

	const secrets = new SecretStorageStub();
	await secrets.store("codenexus-vsc.panel.p1.apiKey", "rtlc_" + "a".repeat(43));
	const store = new ConnectionStore(secrets, () => undefined);
	const tree = new PanelTreeProvider(store, () => undefined);

	let releaseFirstList!: () => void;
	const firstListGate = new Promise<void>(resolve => { releaseFirstList = resolve; });
	let signalFirstListStarted!: () => void;
	const firstListStarted = new Promise<void>(resolve => { signalFirstListStarted = resolve; });
	let listAttempt = 0;

	await withMockFetch(async input => {
		const url = new URL(String(input));
		if (url.pathname === "/api/client/") {
			listAttempt++;
			const currentAttempt = listAttempt;
			if (currentAttempt === 1) {
				signalFirstListStarted();
				await firstListGate;
				return new Response(JSON.stringify({
					data: [{ attributes: { identifier: "old00001", name: "Stale Server" } }]
				}), { status: 200 });
			}
			return new Response(JSON.stringify({
				data: [{ attributes: { identifier: "new00001", name: "Fresh Server" } }]
			}), { status: 200 });
		}
		return new Response(JSON.stringify({ attributes: { current_state: "running", is_suspended: false } }), { status: 200 });
	}, async () => {
		const panels = await tree.getChildren();
		const firstCall = tree.getChildren(panels[0]);
		await firstListStarted;

		tree.refresh();
		const secondCall = tree.getChildren(panels[0]);

		releaseFirstList();
		const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);

		assert.deepEqual(
			firstResult.map(node => (node as { server: { attributes: { name: string } } }).server.attributes.name),
			["Fresh Server"]
		);
		assert.deepEqual(
			secondResult.map(node => (node as { server: { attributes: { name: string } } }).server.attributes.name),
			["Fresh Server"]
		);

		// Cache holds the fresh list, not the stale list
		const cachedResult = await tree.getChildren(panels[0]);
		assert.deepEqual(
			cachedResult.map(node => (node as { server: { attributes: { name: string } } }).server.attributes.name),
			["Fresh Server"]
		);
		assert.equal(listAttempt, 2);
	});
});
