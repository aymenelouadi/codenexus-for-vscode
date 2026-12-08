# Change Log

All notable changes to the **Code Nexus** (`code-nexus.codenexus-vsc`) extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## v1.0.1

- Skip the panel URL prompt by default during **Add Code Nexus panel** (`codenexus-vsc.init`), connecting to `https://panel.codnex.xyz` or the configured `codenexus-vsc.panelUrl` setting.
- Added `codenexus-vsc.promptForPanelUrl` (`false` by default) so open-source and self-hosted users can enable prompting for a custom panel URL or configure `codenexus-vsc.panelUrl` in VS Code Settings.

## v1.0.0

- Initial public **Code Nexus** release for managing Reviactyl hosting servers in VS Code.
- Remote filesystem provider with server-scoped `codenexus://` URIs for multi-server workspaces and safe cache isolation.
- Multi-panel profiles with `SecretStorage` credential persistence and bounded-concurrency live server status sidebar.
- Server power actions (`start`, `stop`, `restart`, `kill`) in the Command Palette and editor title bar.
