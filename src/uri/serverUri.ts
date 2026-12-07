import * as vscode from "vscode";

export const CODENEXUS_SCHEME = "codenexus";
const AUTHORITY_PREFIX = "sc1";
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface ServerScope {
	readonly panelId: string
	readonly serverId: string
	readonly authority: string
}

export const normalizeRemotePath = (rawPath: string): string => {
	const trimmed = rawPath.replace(/\/+$/, "");
	if (!trimmed) {return "/";}
	return trimmed.startsWith("/") ? trimmed : "/" + trimmed;
};

export const encodeServerAuthority = (panelId: string, serverId: string): string => {
	const trimmedPanelId = panelId.trim();
	const trimmedServerId = serverId.trim();
	if (!trimmedPanelId || !trimmedServerId) {
		throw new Error("Both panelId and serverId are required to build a server-scoped URI.");
	}
	const panelHex = Buffer.from(trimmedPanelId, "utf8").toString("hex");
	const serverHex = Buffer.from(trimmedServerId, "utf8").toString("hex");
	return `${AUTHORITY_PREFIX}.${panelHex}.${serverHex}`;
};

export const decodeServerAuthority = (authority: string): ServerScope | undefined => {
	const normalized = authority.trim().toLowerCase();
	const match = /^sc1\.([0-9a-f]+)\.([0-9a-f]+)$/.exec(normalized);
	if (!match) {return undefined;}
	const [, panelHex, serverHex] = match;
	if (panelHex.length % 2 !== 0 || serverHex.length % 2 !== 0) {return undefined;}

	try {
		const panelId = utf8Decoder.decode(Buffer.from(panelHex, "hex"));
		const serverId = utf8Decoder.decode(Buffer.from(serverHex, "hex"));
		if (!panelId || !serverId) {return undefined;}
		return { panelId, serverId, authority: normalized };
	} catch {
		return undefined;
	}
};

export const buildServerUri = (panelId: string, serverId: string, path = "/"): vscode.Uri => {
	const authority = encodeServerAuthority(panelId, serverId);
	const normalizedPath = normalizeRemotePath(path);
	return vscode.Uri.parse(`${CODENEXUS_SCHEME}://${authority}${normalizedPath}`);
};

export const parseServerUri = (uri: vscode.Uri): ServerScope | undefined => {
	if (uri.scheme !== CODENEXUS_SCHEME || !uri.authority) {return undefined;}
	return decodeServerAuthority(uri.authority);
};
