# Changelog

All notable changes to this project are documented here.

## [1.2.0] - 2026-12-04

### Added

- Local audit history: every audit is stored and returns an `auditId`. New tools `list_audits`, `get_audit` (paginated findings with severity filter), `export_audit` (PDF/Markdown without a new model call), `delete_audit`, and `compare_audits` (fingerprint diff with `sourceChanged`, `analysisChanged`, and `aiVariance`).
- `inspect_target` describes a file, project folder, or deployed contract (files, contracts, imports, unresolved dependencies, source hash, coverage) without calling the AI.
- `decode_approval` decodes approval calldata (`approve`, `increaseAllowance`, `decreaseAllowance`, `setApprovalForAll`, `permit`) and EIP-712 typed data (`Permit`, `PermitSingle`, `PermitBatch`, `PermitTransferFrom`) with plain-language fields and risk signals, using `viem`.
- Finding evidence: each finding carries `origin: "ai"` and `evidence` (`method`, `file`, `line`, `snippet`), and audit responses report `evidence.matched`/`unmatched`.
- Explicit coverage: audit responses include `coverage` with the method, source file count, source size, unresolved imports, and limitations.
- Alternative verified-source providers: Blockscout and Sourcify, tried in the order given by `MCP_KRITISI_SOURCE_PROVIDERS`, with per-provider attempt reporting.
- `explorerUrl` input for `audit_contract` and `inspect_target` (Etherscan-family explorers, Blockscout instances, and `repo.sourcify.dev` links).
- Dependency-completeness diagnostics: unresolved project and file imports are reported with `missing-relative` or `external-package`, and coverage is marked incomplete.
- New environment variables: `MCP_KRITISI_SOURCE_PROVIDERS`, `BLOCKSCOUT_API_KEY`, `BLOCKSCOUT_BASE_URL`, `SOURCIFY_BASE_URL`, `MCP_KRITISI_SOURCE_TIMEOUT_MS`, `MCP_KRITISI_STORE_DIR`, `MCP_KRITISI_MAX_AUDITS`, `MCP_KRITISI_MAX_AUDIT_BYTES`.

### Changed

- Proxy audits now include both the proxy and implementation source in a single audit, with `components` describing each part; an unverified implementation is reported as incomplete coverage instead of silently dropping it.
- `audit_project` resolves paths canonically, skips entries that resolve outside the project root, and validates `KRITISI_ALLOWED_ROOTS` entries.
- `show_config` reports source provider availability and the local audit store, and tools declare `readOnlyHint` annotations.
- Server instructions and `--help` describe all thirteen tools.

### Security

- Stored audits keep source hashes and findings only; source code is never written to the store.
- The audit store is created with owner-only permissions and pruned to `MCP_KRITISI_MAX_AUDITS`.

### Tests

- MCP protocol tests for the audit store, evidence and coverage output, audit comparison, `inspect_target`, explorer links, provider fallback, unresolved imports, canonical path guards, and approval/permit decoding.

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
