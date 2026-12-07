"use strict";

import * as vscode from "vscode";
import { ConnectionStore } from "./config/connectionStore";
import { ReviactylFileSystemProvider } from "./filesystem/provider";
import { registerCommands } from "./commands/registerCommands";
import { CODENEXUS_SCHEME } from "./uri/serverUri";
import { PanelTreeProvider } from "./views/panelTreeProvider";

export const activate = async (context: vscode.ExtensionContext): Promise<void> => {
	const initialSubscriptions = context.subscriptions.length;

	try {
		const output = vscode.window.createOutputChannel("Code Nexus file system");
		context.subscriptions.push(output);
		const log = (message: string): void => output.appendLine(message);
		log("[codenexus] Extension loading..");

		const connection = new ConnectionStore(context.secrets, log);
		const fileSystem = new ReviactylFileSystemProvider(connection, log);
		const panelTree = new PanelTreeProvider(connection, log);

		context.subscriptions.push(vscode.workspace.registerFileSystemProvider(CODENEXUS_SCHEME, fileSystem, { isCaseSensitive: true }));
		context.subscriptions.push(vscode.window.registerTreeDataProvider("codenexus.panels", panelTree));
		context.subscriptions.push(
			vscode.workspace.onDidChangeConfiguration(event => {
				if (
					event.affectsConfiguration("codenexus-vsc.panels") ||
					event.affectsConfiguration("codenexus-vsc.activePanelId") ||
					event.affectsConfiguration("codenexus-vsc.panelUrl") ||
					event.affectsConfiguration("codenexus-vsc.serverId") ||
					event.affectsConfiguration("codenexus-vsc.apiKey") ||
					event.affectsConfiguration("codenexus-vsc.proxyUrl")
				) {
					log("Connection configuration changed");
					void connection.restore().catch(error => log("Could not restore connection: " + String(error)));
					fileSystem.clearCaches();
					panelTree.refresh();
				}
			})
		);

		await connection.restore().catch(error => log("Could not restore connection: " + String(error)));
		registerCommands(context, connection, fileSystem, output, log, panelTree);
	} catch (error) {
		const added = context.subscriptions.splice(initialSubscriptions);
		for (let i = added.length - 1; i >= 0; i--) {
			try {
				added[i].dispose();
			} catch {
				// Ignore disposal errors during failed activation rollback
			}
		}
		throw error;
	}
};

export const deactivate = (): void => undefined;
