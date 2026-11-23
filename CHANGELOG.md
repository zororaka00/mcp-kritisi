# Changelog

All notable changes to this project are documented here.

## [1.1.0] - 2026-11-23

### Added

- `audit_contract` tool for verified Etherscan V2 contracts using `chainId` and `address`, with proxy implementation resolution.
- `audit_project` tool for recursive Solidity project folders, entrypoint detection, import flattening, and bundle fallback.
- `reportPath` option for all audit tools: `.pdf` writes the designed PDF report, `.md`/`.markdown` writes a Markdown report. `outputPdf` remains as a legacy PDF alias. Both renderers now come from `kritisi` 2.5.0.

### Changed

- Markdown report rendering moved into `kritisi`; `mcp-kritisi` now depends on `kritisi ^2.5.0` and no longer carries a local report generator.
- `reportFile` metadata in audit responses and concise default responses (`includeReport: false` for contract/project audits).
- MCP server instructions and updated `--help` covering all six tools and Etherscan configuration.
- `show_config` now reports whether `ETHERSCAN_API_KEY` is set and the effective Etherscan base URL.
- Project inventory output is capped/truncated to keep AI context compact.
- Project safety limits and optional `KRITISI_ALLOWED_ROOTS` path allowlist.
- Unit and MCP protocol tests with mock Etherscan responses for plain, standard-JSON, proxy, and unverified contracts.

### Security

- Etherscan API keys are read only from the environment and never accepted as tool arguments; Etherscan errors are redacted.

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
