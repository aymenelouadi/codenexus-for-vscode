import * as vscode from "vscode";
import type { PowerSignal, ServerSummary } from "../api/client";
import { ReviactylApiClient } from "../api/client";
import { ApiError } from "../api/errors";
import type { ConnectionStore } from "../config/connectionStore";
import type { ReviactylFileSystemProvider } from "../filesystem/provider";
import { buildServerUri, CODENEXUS_SCHEME, parseServerUri } from "../uri/serverUri";
import type { PanelTreeProvider } from "../views/panelTreeProvider";

type ServerQuickPickItem = vscode.QuickPickItem & { readonly server: ServerSummary }

export const DEFAULT_PANEL_URL = "https://panel.codnex.xyz";

const isValidApiKey = (value: string): boolean => /^rtlc_[a-zA-Z0-9]{43}$/.test(value);

const validatePanelUrl = (value: string): string | undefined => {
	if (!value.trim()) {return "Enter a panel URL";}
	try {
		const url = new URL(value.trim());
		if (url.protocol !== "http:" && url.protocol !== "https:") {return "Use an HTTP or HTTPS URL";}
		return url.hostname ? undefined : "Enter a valid panel URL";
	} catch {
		return "Enter a valid panel URL";
	}
};

const getErrorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

const showApiError = (error: unknown): string => {
	if (error instanceof ApiError) {return error.message;}
	return getErrorMessage(error);
};

export const registerCommands = (
	context: vscode.ExtensionContext,
	connection: ConnectionStore,
	fileSystem: ReviactylFileSystemProvider,
	output: vscode.OutputChannel,
	log: (message: string) => void,
	panelTree?: PanelTreeProvider
): void => {
	let setupInProgress = false;

	const mountServerFolder = (panelId: string, serverId: string, serverName: string): vscode.Uri => {
		const uri = panelId ? buildServerUri(panelId, serverId, "/") : vscode.Uri.parse(`${CODENEXUS_SCHEME}:/`);
		const folder = { uri, name: "Code Nexus - " + serverName };
		const folders = vscode.workspace.workspaceFolders ?? [];
		const sameScopeIndex = folders.findIndex(item => item.uri.scheme === CODENEXUS_SCHEME && item.uri.authority === uri.authority);
		if (sameScopeIndex >= 0) {
			if (folders[sameScopeIndex].name !== folder.name) {
				vscode.workspace.updateWorkspaceFolders(sameScopeIndex, 1, folder);
			}
			return uri;
		}
		const legacyIndex = folders.findIndex(item => item.uri.scheme === CODENEXUS_SCHEME && !item.uri.authority);
		if (legacyIndex >= 0) {
			vscode.workspace.updateWorkspaceFolders(legacyIndex, 1, folder);
			return uri;
		}
		vscode.workspace.updateWorkspaceFolders(folders.length, 0, folder);
		return uri;
	};

	const removeWorkspaceFolders = (predicate: (folder: vscode.WorkspaceFolder) => boolean): void => {
		const folders = vscode.workspace.workspaceFolders ?? [];
		for (let i = folders.length - 1; i >= 0; i--) {
			if (predicate(folders[i])) {
				vscode.workspace.updateWorkspaceFolders(i, 1);
			}
		}
	};

	const runSetup = async (): Promise<void> => {
		if (setupInProgress) {
			log("Setup is already in progress");
			return;
		}
		setupInProgress = true;
		try {
			const config = vscode.workspace.getConfiguration("codenexus-vsc");
			const promptForPanelUrl = config.get<boolean>("promptForPanelUrl", false);
			const configuredPanelUrl = config.get<string>("panelUrl")?.trim() ?? "";
			const totalSteps = promptForPanelUrl ? 3 : 2;

			log("Showing panel name input");
			const panelName = await vscode.window.showInputBox({
				title: `Add Code Nexus panel (1/${totalSteps})`, prompt: "Name this panel", placeHolder: "Production", ignoreFocusOut: true
			});
			if (!panelName?.trim()) {return;}

			const initialPanelUrl = configuredPanelUrl || DEFAULT_PANEL_URL;
			let panelUrlValue: string | undefined = initialPanelUrl;
			if (promptForPanelUrl) {
				log("Showing panel URL input");
				panelUrlValue = await vscode.window.showInputBox({
					title: "Add Code Nexus panel (2/3)",
					prompt: "Enter the Code Nexus panel URL",
					placeHolder: DEFAULT_PANEL_URL,
					value: initialPanelUrl,
					ignoreFocusOut: true,
					validateInput: validatePanelUrl
				});
				if (!panelUrlValue) {return;}
			} else {
				const urlError = validatePanelUrl(panelUrlValue);
				if (urlError) {
					vscode.window.showErrorMessage("Code Nexus setup failed: " + urlError);
					return;
				}
			}

			const parsedPanelUrl = new URL(panelUrlValue.trim());
			log("Showing API key input");
			const apiKey = await vscode.window.showInputBox({
				title: `Add Code Nexus panel (${totalSteps}/${totalSteps})`,
				prompt: "Enter your panel client API key",
				placeHolder: "rtlc_…",
				ignoreFocusOut: true,
				password: true,
				validateInput: value => isValidApiKey(value) ? undefined : "Enter a valid panel client API key"
			});
			if (!apiKey) {return;}

			const client = new ReviactylApiClient({
				panelUrl: parsedPanelUrl.origin,
				apiKey,
				proxyUrl: config.get<string>("proxyUrl")
			});
			const servers = await client.listServers();
			if (servers.length === 0) {
				vscode.window.showInformationMessage("This panel account has no accessible servers.");
				return;
			}

			const selected = await vscode.window.showQuickPick(
				servers.map(server => ({
					label: server.attributes.name,
					description: server.attributes.identifier,
					detail: server.attributes.description ?? undefined,
					server
				} satisfies ServerQuickPickItem)),
				{ placeHolder: "Select a server to open in VS Code" }
			);
			if (!selected) {return;}

			const panel = await connection.addPanel(panelName.trim(), parsedPanelUrl.origin, apiKey);
			await connection.activatePanel(panel.id, selected.server.attributes.identifier);
			const rootUri = mountServerFolder(panel.id, selected.server.attributes.identifier, selected.server.attributes.name);
			await fileSystem.refresh(rootUri);
			panelTree?.refresh();
		} catch (error) {
			log("Setup failed: " + showApiError(error));
			vscode.window.showErrorMessage("Code Nexus setup failed: " + showApiError(error));
		} finally {
			setupInProgress = false;
		}
	};

	const switchServer = async (): Promise<void> => {
		const client = await connection.restore();
		if (!client) {
			const choice = await vscode.window.showErrorMessage("No saved Code Nexus connection. Set up a panel first.", "Setup/Connect");
			if (choice === "Setup/Connect") {await runSetup();}
			return;
		}

		try {
			const servers = await client.listServers();
			const items = servers.map(server => ({
				label: server.attributes.name,
				description: server.attributes.identifier,
				detail: server.attributes.identifier === connection.serverId ? "Current server" : server.attributes.description ?? undefined,
				server
			} satisfies ServerQuickPickItem));
			const selected = await vscode.window.showQuickPick(items, { placeHolder: "Select a Code Nexus server to open" });
			if (!selected || selected.server.attributes.identifier === connection.serverId) {return;}

			await connection.selectServer(selected.server.attributes.identifier);
			const rootUri = mountServerFolder(connection.activePanelId, selected.server.attributes.identifier, selected.server.attributes.name);
			await fileSystem.refresh(rootUri);
			panelTree?.refresh();
		} catch (error) {
			log("Switch server failed: " + showApiError(error));
			vscode.window.showErrorMessage("Could not switch Code Nexus server: " + showApiError(error));
		}
	};

	const sendPowerSignal = async (signal: PowerSignal, resourceUri?: vscode.Uri): Promise<void> => {
		const scoped = resourceUri ? parseServerUri(resourceUri) : undefined;
		if (scoped) {
			const client = await connection.clientForPanel(scoped.panelId);
			if (!client) {throw new Error("No saved Code Nexus connection for this server's panel.");}
			await client.sendPowerSignal(scoped.serverId, signal);
			log("Sent server power signal: " + signal + " (" + scoped.serverId + ")");
			vscode.window.setStatusBarMessage("Code Nexus: " + signal + " signal sent", 4000);
			return;
		}
		const client = await connection.restore();
		if (!client) {throw new Error("No saved Code Nexus connection. Run Setup/Connect to server first.");}
		await client.sendPowerSignal(connection.serverId, signal);
		log("Sent server power signal: " + signal);
		vscode.window.setStatusBarMessage("Code Nexus: " + signal + " signal sent", 4000);
	};

	const register = (id: string, handler: (...args: never[]) => unknown): void => {
		context.subscriptions.push(vscode.commands.registerCommand(id, handler));
	};

	register("codenexus-vsc.init", async () => {
		output.show(true);
		log("Setup command started");
		await runSetup();
	});
	register("codenexus-vsc.switchServer", async () => {
		output.show(true);
		log("Switch server command started");
		await switchServer();
	});
	register("codenexus-vsc.openPanelServer", async (panelId?: string, serverId?: string, serverName?: string) => {
		if (typeof panelId !== "string" || !panelId.trim() || typeof serverId !== "string" || !serverId.trim()) {
			vscode.window.showErrorMessage("Could not open Code Nexus server: missing panel or server identifier.");
			return;
		}
		const displayName = typeof serverName === "string" && serverName.trim() ? serverName : serverId;
		try {
			await connection.activatePanel(panelId, serverId);
			const rootUri = mountServerFolder(panelId, serverId, displayName);
			await fileSystem.refresh(rootUri);
			panelTree?.refresh();
			log("Opened " + displayName + " from panel " + panelId);
		} catch (error) {
			vscode.window.showErrorMessage("Could not open Code Nexus server: " + showApiError(error));
		}
	});
	register("codenexus-vsc.removePanel", async (node?: { id?: string } | string) => {
		const panelId = typeof node === "string" ? node : node?.id;
		if (!panelId) {return;}
		const panels = await connection.listPanels();
		const panel = panels.find(candidate => candidate.id === panelId);
		if (!panel) {return;}
		const choice = await vscode.window.showWarningMessage("Remove panel '" + panel.name + "' and its saved API key?", "Remove");
		if (choice !== "Remove") {return;}
		await connection.removePanel(panelId);
		panelTree?.refresh();
		removeWorkspaceFolders(folder => {
			if (folder.uri.scheme !== CODENEXUS_SCHEME) {return false;}
			const scope = parseServerUri(folder.uri);
			if (scope) {return scope.panelId === panelId;}
			return !connection.client;
		});
		if (!connection.client) {
			fileSystem.clearCaches();
		}
	});
	register("codenexus-vsc.editConfig", async () => {
		await vscode.commands.executeCommand("workbench.action.openSettingsJson");
	});
	register("codenexus-vsc.refresh", async () => {
		output.show();
		log("Refreshing workspace server files...");
		try {
			await fileSystem.refresh();
			panelTree?.refresh();
			await vscode.commands.executeCommand("workbench.files.action.refreshFilesExplorer");
		} catch (error) {
			log("Refresh failed: " + getErrorMessage(error));
			vscode.window.showErrorMessage("Could not refresh Code Nexus files: " + getErrorMessage(error));
		}
	});
	register("codenexus-vsc.reset", async () => {
		output.show();
		await connection.reset();
		panelTree?.refresh();
		fileSystem.clearCaches();
		removeWorkspaceFolders(folder => folder.uri.scheme === CODENEXUS_SCHEME);
		log("Reset Code Nexus connection and workspace");
	});

	const powerCommands: ReadonlyArray<readonly [string, PowerSignal]> = [
		["codenexus-vsc.powerStart", "start"],
		["codenexus-vsc.powerStop", "stop"],
		["codenexus-vsc.powerRestart", "restart"],
		["codenexus-vsc.powerKill", "kill"]
	];
	for (const [command, signal] of powerCommands) {
		register(command, async (resourceUri?: vscode.Uri) => {
			try {
				await sendPowerSignal(signal, resourceUri);
			} catch (error) {
				log("Power command " + signal + " failed: " + showApiError(error));
				vscode.window.showErrorMessage("Could not " + signal + " Code Nexus server: " + showApiError(error));
			}
		});
	}
};
