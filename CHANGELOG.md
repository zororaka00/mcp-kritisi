# Changelog

All notable changes to this project are documented here.

## [1.0.1] - 2026-11-22

### Added

- MCP Registry metadata (`mcpName` and `server.json`) with a consistency test.

### Changed

- Bumped the package version so the published npm artifact can include the registry ownership marker; 1.0.0 cannot be overwritten.

## [1.0.0] - 2026-11-22

### Added

- Initial stable release of the `mcp-kritisi` MCP stdio server.
- Tools for Solidity security audits, NatSpec documentation, import merging, and configuration inspection.
- Designed PDF audit reports with cover page, risk badge, executive summary, finding blocks, code panels, and page numbering.
- Support for OpenRouter, OpenAI, Claude/Anthropic, and DeepSeek through the `kritisi` package.
- File-safety guards: `.sol`-only inputs, opt-in writes, overwrite protection, and `.sol.bak` backups for in-place NatSpec updates.
- Documentation for client configuration, runtime tuning, development, and publishing.

### Security

- API keys are read only from environment variables or the user-local kritisi config.
- Keys are never accepted as tool arguments and are redacted from provider errors.
- Configuration writes use atomic replacement in the underlying kritisi package.

### Tests

- MCP protocol tests using the official SDK client and a local mock provider, with no external network access required.
