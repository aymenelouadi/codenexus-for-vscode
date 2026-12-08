# Code Nexus

Manage Reviactyl hosting servers, files, and power actions directly from Visual Studio Code.

## Features

- **Remote File Management:** Browse, open, edit, create, rename, copy, and delete server files directly from VS Code Explorer using server-scoped `codenexus://` URIs.
- **Multi-Server Workspaces:** Mount and edit multiple servers across multiple panels simultaneously without open tabs writing to the wrong server when switching active servers.
- **Multi-Panel Sidebar:** View configured panels and live server states (`running`, `offline`, `suspended`) in the **Code Nexus** Activity Bar view.
- **Power Controls:** Start, stop, restart, and kill servers from the Command Palette or the editor title bar (`codenexus` files).
- **Secure Credential Storage:** Stores client API keys in VS Code `SecretStorage` rather than plaintext settings.
- **CORS Proxy Support:** Optional proxy URL configuration (`codenexus-vsc.proxyUrl`) for panels behind restricted origins.

## Requirements

- Visual Studio Code `1.140.0` or newer.
- A Reviactyl hosting panel (`v26` or higher) and a valid client API key (`rtlc_...`).

## Installation

Install from the Visual Studio Code Marketplace (`code-nexus.codenexus-vsc`) or via the VS Code CLI:

```bash
code --install-extension code-nexus.codenexus-vsc
```

## Authentication & Getting Started

1. Open the **Code Nexus** view in the Activity Bar (or run **Code Nexus: Add Code Nexus panel** from the Command Palette).
2. Enter a friendly name for the panel (for example, `Production`).
3. By default, setup connects to `https://panel.codnex.xyz` (or your custom `codenexus-vsc.panelUrl` setting) without prompting. To prompt for a custom URL during setup, set `codenexus-vsc.promptForPanelUrl` to `true` in VS Code Settings.
4. Paste your panel client API key (`rtlc_...`, 48 characters). The key is stored in VS Code `SecretStorage`.
5. Select a server from the quick pick to mount it into your workspace.

## Commands

| Command | Title | Description |
|---|---|---|
| `codenexus-vsc.init` | Add Code Nexus panel | Add a panel profile, save its API key, and mount a server. |
| `codenexus-vsc.openPanelServer` | Open Code Nexus Server | Activate a server from the sidebar and mount it in the workspace. |
| `codenexus-vsc.switchServer` | Switch server | Switch the active server on the current panel. |
| `codenexus-vsc.removePanel` | Remove Panel | Remove a saved panel profile and delete its stored API key. |
| `codenexus-vsc.refresh` | Refresh server files | Clear cached listings and refresh mounted server files and status. |
| `codenexus-vsc.editConfig` | Edit Extension Config File | Open VS Code `settings.json` to inspect or edit configuration. |
| `codenexus-vsc.reset` | Reset workspace config | Remove all saved panels, keys, and mounted `codenexus` folders. |
| `codenexus-vsc.powerStart` | Start server | Send a `start` power signal to the active or focused server. |
| `codenexus-vsc.powerStop` | Stop server | Send a `stop` power signal to the active or focused server. |
| `codenexus-vsc.powerRestart` | Restart server | Send a `restart` power signal to the active or focused server. |
| `codenexus-vsc.powerKill` | Kill server | Send a `kill` power signal to the active or focused server. |

## Configuration

| Setting | Type | Default | Description |
|---|---|---|---|
| `codenexus-vsc.panels` | `array` | `[]` | Saved panel profiles (`id`, `name`, `panelUrl`). API keys are stored in `SecretStorage`. |
| `codenexus-vsc.activePanelId` | `string` | `""` | ID of the currently active panel profile. |
| `codenexus-vsc.panelUrl` | `string` | `""` | Custom panel URL. Defaults to `https://panel.codnex.xyz` when empty. |
| `codenexus-vsc.promptForPanelUrl` | `boolean` | `false` | Prompt for a custom panel URL during panel setup instead of using `codenexus-vsc.panelUrl` or `https://panel.codnex.xyz`. |
| `codenexus-vsc.serverId` | `string` | `""` | Short 8-character server identifier (`[a-z0-9]{8}`). |
| `codenexus-vsc.proxyUrl` | `string` | `""` | Optional HTTP/HTTPS CORS proxy prefix. Leave empty to disable. |
| `codenexus-vsc.apiKey` | `string` *(deprecated)* | `""` | Legacy API key setting; migrated automatically to `SecretStorage`. |

## Support & Source

- Repository: [aymenelouadi/codenexus-for-vscode](https://github.com/aymenelouadi/codenexus-for-vscode)
- Issues: [GitHub Issues](https://github.com/aymenelouadi/codenexus-for-vscode/issues)

## Development

```bash
pnpm install --frozen-lockfile
pnpm run check-types
pnpm run lint
pnpm test
pnpm run package:vsix
```

## License

Copyright (c) 2026 Code Nexus. Licensed under [AGPL-3.0-only](LICENSE).
