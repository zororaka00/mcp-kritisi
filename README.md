# mcp-kritisi

A [Model Context Protocol](https://modelcontextprotocol.io) stdio server that exposes the `kritisi` Solidity security toolkit to MCP-compatible clients. It audits local Solidity files and folders, fetches verified contracts from Etherscan, Blockscout, or Sourcify, stores every audit locally with an `auditId`, produces designed PDF or Markdown reports, adds NatSpec documentation, merges imports, decodes approval and permit payloads, and inspects provider configuration. Everything runs locally over stdio; no hosted backend is required.

`mcp-kritisi` is a thin wrapper around the published `kritisi` package. Provider access, report parsing, PDF/Markdown generation, and file-safety rules all come from that library; this project only adds the MCP transport, source acquisition, local audit history, and tool schemas.

## Features

- `security_audit` returns high/medium/low findings for a Solidity file and can write a PDF or Markdown report.
- `audit_project` scans a folder of Solidity files, resolves entrypoints and imports, reports unresolved dependencies, and audits the project.
- `audit_contract` fetches a verified contract by chain ID and address or from an explorer link, tries Etherscan, Blockscout, and Sourcify in order, and audits a proxy together with its implementation.
- `inspect_target` describes what would be audited (files, contracts, imports, coverage, source hash) without calling the AI.
- `list_audits`, `get_audit`, `export_audit`, `delete_audit`, and `compare_audits` work with stored audits, so reports and diffs never require a new model call.
- `decode_approval` explains token approval calldata and EIP-712 permit payloads with risk signals.
- `natspec_document` generates NatSpec comments and never writes files unless asked.
- `merge_imports` flattens a Solidity file and its imports with `sol-merger`.
- `show_config` reports effective provider settings, source providers, and the audit store with API keys redacted.
- Findings carry source evidence (file and line) and every audit states its coverage limits.
- Supports OpenRouter (default), OpenAI, Claude/Anthropic, and DeepSeek.
- Works over stdio with any MCP client, including Claude Desktop, Cursor, and Qoder.
- Refuses non-`.sol` inputs and protects existing files unless `overwrite` is set.
- API keys are read from environment variables or the user's kritisi config, never from tool arguments.

## Requirements

- Node.js 18 or newer.
- The published `kritisi` package (`^2.5.0`), installed from npm during `npm install`.
- An API key for the provider you intend to use.
- For `audit_contract`, at least one usable source provider: `ETHERSCAN_API_KEY`, `BLOCKSCOUT_API_KEY` (or a self-hosted Blockscout base URL), or Sourcify, which needs no key. Keys stay in the client environment; they are never passed as tool arguments.

## Install

### From npm

Install the server globally:

```bash
npm install --global mcp-kritisi
mcp-kritisi --help
```

Or run it on demand without a global install:

```bash
npx -y mcp-kritisi --help
```

### From source

```bash
git clone https://github.com/zororaka00/mcp-kritisi.git
cd mcp-kritisi
npm ci
npm run build
node dist/index.js --version
```

The build output is written to `dist/`. The package depends on `kritisi` from npm.

## Client configuration

Add the server to your MCP client configuration. The example below uses `npx` so no global install is required:

```json
{
  "mcpServers": {
    "kritisi": {
      "command": "npx",
      "args": ["-y", "mcp-kritisi"],
      "env": {
        "OPENROUTER_API_KEY": "<your-api-key>",
        "ETHERSCAN_API_KEY": "<your-etherscan-key>"
      }
    }
  }
}
```

Optional provider settings can be added to `env`, for example `OPENROUTER_MODEL`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY`.

If the package is installed globally, use `"command": "mcp-kritisi"` with no arguments. When running from a source checkout, use `"command": "node"` and the absolute path to `dist/index.js` in `args`.

## Programmatic usage

The package root also exposes a side-effect-free library entrypoint for embedding the tools in another MCP server:

```js
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { registerKritisiTools, version } = require('mcp-kritisi');

const server = new McpServer({ name: 'my-server', version });
registerKritisiTools(server);
```

`registerKritisiTools` adds all available tools to an existing server; `version` is the installed package version. Importing the package does not start a server or open stdio.

## Configuration

Environment variables take precedence over the user-local kritisi config at `~/.config/kritisi/config.json` (or `$XDG_CONFIG_HOME/kritisi/config.json`). Set `KRITISI_CONFIG_PATH` to use a different file.

| Variable | Purpose | Default |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | OpenRouter API key | none |
| `OPENROUTER_MODEL` | OpenRouter model | `openai/gpt-5.6-sol` |
| `OPENROUTER_BASE_URL` | OpenRouter endpoint override | `https://openrouter.ai/api/v1/chat/completions` |
| `OPENAI_API_KEY` | OpenAI API key | none |
| `OPENAI_MODEL` | OpenAI model | `gpt-5.6-sol` |
| `ANTHROPIC_API_KEY` / `CLAUDE_API_KEY` | Claude API key | none |
| `ANTHROPIC_MODEL` / `CLAUDE_MODEL` | Claude model | `claude-opus-5` |
| `DEEPSEEK_API_KEY` | DeepSeek API key | none |
| `DEEPSEEK_MODEL` | DeepSeek model | `deepseek-v4-pro` |
| `KRITISI_TIMEOUT_MS` | Per-request timeout in milliseconds | `120000` |
| `KRITISI_RETRIES` | Retries for network errors and HTTP 429/5xx | `2` |
| `KRITISI_RETRY_DELAY_MS` | Base backoff delay; doubles per retry | `500` |
| `ANTHROPIC_MAX_TOKENS` / `CLAUDE_MAX_TOKENS` | Claude output token cap | `8192` |
| `ETHERSCAN_API_KEY` | Etherscan V2 API key used by `audit_contract` | none |
| `ETHERSCAN_BASE_URL` | Etherscan API endpoint override (testing or compatible proxies) | `https://api.etherscan.io/v2/api` |
| `ETHERSCAN_TIMEOUT_MS` | Etherscan request timeout | `20000` |
| `MCP_KRITISI_SOURCE_PROVIDERS` | Comma list of verified-source providers to try in order | `etherscan,blockscout,sourcify` |
| `BLOCKSCOUT_API_KEY` | Blockscout API key; required for the public Blockscout API | none |
| `BLOCKSCOUT_BASE_URL` | Blockscout endpoint override | `https://api.blockscout.com/v2/api` |
| `SOURCIFY_BASE_URL` | Sourcify server endpoint | `https://sourcify.dev/server` |
| `MCP_KRITISI_SOURCE_TIMEOUT_MS` | Timeout for any source provider request | `20000` |
| `MCP_KRITISI_STORE_DIR` | Directory for stored audits | `$XDG_CONFIG_HOME/mcp-kritisi/audits` |
| `MCP_KRITISI_MAX_AUDITS` | Maximum stored audits before the oldest are pruned | `50` |
| `MCP_KRITISI_MAX_AUDIT_BYTES` | Maximum size of a single stored audit | `5000000` |
| `KRITISI_ALLOWED_ROOTS` | Optional path-delimited allowlist for project folders | unset |
| `KRITISI_MAX_PROJECT_FILES` | Maximum Solidity files scanned per project | `200` |
| `KRITISI_MAX_PROJECT_BYTES` | Maximum total Solidity source bytes per project | `5000000` |
| `KRITISI_MAX_FILE_BYTES` | Maximum size of a single Solidity file | `1000000` |
| `KRITISI_MAX_SOURCE_CHARS` | Maximum merged source sent to the model | `400000` |

Provider-specific `*_BASE_URL` variables are also supported. `show_config` displays the effective configuration and reports keys only as `set` or `unset`.

## Tools

All tools return JSON text content. Failures are returned as MCP tool errors (`isError: true`); the server stays running.

Audit tools write a report only when `reportPath` (or legacy `outputPdf`) is set. The file extension selects the format: `.pdf` produces the designed PDF report, `.md`/`.markdown` produces a Markdown report. Responses include `reportFile` (`format`, `path`, or `null`); `pdf` is retained for compatibility and is set only for PDF output.

Every audit is stored locally and returns an `auditId`. Audit responses also include `coverage` (method, source file count, source size, unresolved imports, limitations), `evidence` (`matched`/`unmatched` finding counts), and `storageWarning` (`null` unless the record could not be stored).

| Tool | Purpose | Writes files |
| --- | --- | --- |
| `security_audit` | Audit a Solidity file with optional PDF/Markdown report | Only when `reportPath` or `outputPdf` is set |
| `audit_project` | Audit a folder of Solidity files | Only when `reportPath` or `outputPdf` is set |
| `audit_contract` | Audit a verified contract by chain ID and address or explorer link | Only when `reportPath` or `outputPdf` is set |
| `inspect_target` | Describe a file, folder, or contract target without calling the AI | Never |
| `natspec_document` | Add NatSpec documentation | Only with `write: true` or `output` |
| `merge_imports` | Merge imports into one file | Only when `output` is set |
| `list_audits` | List stored audits, newest first | Never |
| `get_audit` | Read a stored audit with paginated findings | Never |
| `export_audit` | Write a PDF/Markdown report from a stored audit | Only to `reportPath` |
| `delete_audit` | Delete a stored audit | Removes the stored record |
| `compare_audits` | Diff two stored audits | Never |
| `decode_approval` | Decode approval calldata or EIP-712 permit payloads | Never |
| `show_config` | Inspect effective provider, source, and store configuration | Never |

### `security_audit`

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `path` | string | required | Path to a `.sol` file |
| `provider` | enum | `openrouter` | `openrouter`, `openai`, `claude`, `anthropic`, or `deepseek` |
| `outputPdf` | string | none | Legacy PDF output path; prefer `reportPath` |
| `reportPath` | string | none | Report path; `.pdf`, `.md`, or `.markdown` selects the format |
| `overwrite` | boolean | `false` | Replace an existing report |
| `includeReport` | boolean | `true` | Include the full findings JSON in the response |

Response: `provider`, `model`, `usage`, `summary` (`high`/`medium`/`low` counts), `auditId`, `storageWarning`, `coverage`, `evidence`, `reportFile` (`format`, `path`, or `null`), `pdf` (PDF path or `null`), and `report`/`findings` unless `includeReport` is false. `findings` adds `origin: "ai"` and `evidence` (`method`, `file`, `line`, `snippet`) to each issue.

```json
{
  "path": "contracts/Vault.sol",
  "reportPath": "reports/Vault.md"
}
```

Relative paths are resolved against the MCP server process working directory; prefer absolute paths in client configuration for predictable results.

### `audit_project`

Scans a local directory recursively for `.sol` files, ignores dependency/build directories (`node_modules`, `lib`, `out`, `cache`, tests, scripts), computes contracts and entrypoints, and audits the project. If one entrypoint is found it is flattened with imports; otherwise a bundle of project files is audited. Set `entry` to select a specific entry file.

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `path` | string | required | Directory containing Solidity files |
| `provider` | enum | `openrouter` | AI provider |
| `entry` | string | auto | Entry `.sol` path relative to the folder |
| `outputPdf` | string | none | Legacy PDF output path; prefer `reportPath` |
| `reportPath` | string | none | Report path; `.pdf`, `.md`, or `.markdown` selects the format |
| `overwrite` | boolean | `false` | Replace an existing report |
| `includeReport` | boolean | `false` | Include the full findings JSON in the response (off by default to keep context small) |

Response: project inventory (`root`, `files`, `totalBytes`, `contractCount`, truncated `contracts`, `entrypointCount`, truncated `entrypoints`, truncated `warnings`, truncated `unresolvedImports`, `auditMode`, `entry`, `sourceCharacters`, `sourceCoverage`, `auditWarning`), provider/model/usage, `auditId`, `coverage`, `evidence`, summary, `reportFile`, and report when `includeReport` is true.

`unresolvedImports` lists imports that are not part of the scanned source, each with `reason` `missing-relative` or `external-package`. When any exist, `sourceCoverage` is `incomplete` and the audit warning says so.

### `audit_contract`

Fetches verified source from the configured providers in order (Etherscan, Blockscout, Sourcify by default), resolves a proxy to its implementation when reported, and audits the proxy and implementation together. Unverified contracts are rejected with an error that lists every provider attempt. API keys are never tool arguments.

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `chainId` | number | none | EVM chain ID, for example `1` or `42161`; required with `address` |
| `address` | string | none | Verified contract address |
| `explorerUrl` | string | none | Explorer or Sourcify link instead of `chainId` + `address` |
| `provider` | enum | `openrouter` | AI provider |
| `outputPdf` | string | none | Legacy PDF output path; prefer `reportPath` |
| `reportPath` | string | none | Report path; `.pdf`, `.md`, or `.markdown` selects the format |
| `overwrite` | boolean | `false` | Replace an existing report |
| `includeReport` | boolean | `false` | Include the full findings JSON in the response (off by default to keep context small) |

Supported `explorerUrl` hosts include Etherscan-family explorers (Ethereum, Sepolia, Arbitrum, Optimism, Polygon, Base, BNB Chain, Fantom, Avalanche, Moonbeam, Gnosis, Linea, Scroll, Sonic), Blockscout instances, and `repo.sourcify.dev/<chainId>/<address>`. Links must use HTTPS.

Response: target metadata (`chainId`, `address`, `contractName`, `proxyContractName`, compiler settings, `proxy`, `implementation`, file count, `sourceProvider`, `attempts`, `components`, warnings), provider/model/usage, `auditId`, `coverage`, `evidence`, summary, `reportFile`, and report when `includeReport` is true.

Etherscan supports many EVM chains through `chainId`; source and ABI endpoints are available on its Free tier, though some chains require a paid Etherscan plan. The public Blockscout API requires `BLOCKSCOUT_API_KEY`; a self-hosted instance can be used through `BLOCKSCOUT_BASE_URL`.

### `inspect_target`

Resolves and describes an audit target without calling the AI: a local `.sol` file, a project folder, or a deployed contract. Use it to confirm scope, coverage, and expected source size before spending tokens.

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `path` | string | none | Local `.sol` file or folder |
| `chainId` | number | none | EVM chain ID for a deployed contract |
| `address` | string | none | Contract address |
| `explorerUrl` | string | none | Explorer or Sourcify link instead of `chainId` + `address` |
| `entry` | string | auto | Entry `.sol` path relative to the folder |

Response: `kind` (`file`, `project`, or `contract`), target metadata, `files`, `sourceCharacters`, `sourceHash`, `unresolvedImports`, `coverage` (`complete` or `incomplete`), `warnings`, and `llmCallPerformed: false`.

### `list_audits`

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `offset` | number | `0` | Number of audits to skip |
| `limit` | number | `10` | Maximum audits to return (max `50`) |

Response: `store` (directory), `total`, `offset`, `limit`, `nextOffset`, `audits` (id, createdAt, kind, target, provider, model, summary, hashes), and `warnings` for unreadable records.

### `get_audit`

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `auditId` | string | required | Audit id returned by an audit tool |
| `severity` | enum | `all` | `all`, `high`, `medium`, or `low` |
| `offset` | number | `0` | Number of findings to skip |
| `limit` | number | `10` | Maximum findings to return (max `50`) |

Response: audit metadata, hashes, summary, `coverage`, `total`, `offset`, `limit`, `nextOffset`, and paginated `findings` with `severity`, `origin`, and `evidence`.

### `export_audit`

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `auditId` | string | required | Stored audit id |
| `reportPath` | string | required | Report path; `.pdf`, `.md`, or `.markdown` selects the format |
| `overwrite` | boolean | `false` | Replace an existing report |

Writes a report from the stored findings without calling the AI again.

### `delete_audit`

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `auditId` | string | required | Stored audit id |

Response: `auditId` and `deleted` (`true` when a record was removed, `false` when it did not exist).

### `compare_audits`

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `baseAuditId` | string | required | Earlier audit id |
| `headAuditId` | string | required | Later audit id |

Findings are matched by a fingerprint of severity and normalized issue text. Response: `base`/`head` metadata, `sourceChanged`, `analysisChanged`, `aiVariance` (differences without a source change), `counts`, and `added`/`resolved`/`changed`/`unchanged` lists capped at 50 items with `truncated`.

### `decode_approval`

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `kind` | enum | required | `calldata` or `typedData` |
| `data` | string | required | `0x` calldata, or EIP-712 typed data as a JSON string |
| `abi` | string | none | Optional JSON ABI array tried before the built-in approval ABI |

Recognizes `approve`, `increaseAllowance`, `decreaseAllowance`, `setApprovalForAll`, and `permit` calldata, and `Permit`, `PermitSingle`, `PermitBatch`, and `PermitTransferFrom` typed data. Response: `recognized`, `functionName`/`primaryType`, `selector`, decoded `fields`, `riskSignals` (`UNLIMITED_AMOUNT`, `ZERO_ALLOWANCE`, `OPERATOR_FULL_ACCESS`, `REVOKES_OPERATOR_ACCESS`, `EXPIRED`, `UNKNOWN_SELECTOR`, `UNRECOGNIZED_TYPED_DATA`), `plainSummary`, `signatureVerified: false`, and a disclaimer. Decoding only: no simulation, signature verification, or on-chain check.

### `natspec_document`

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `path` | string | required | Path to a `.sol` file |
| `provider` | enum | `openrouter` | AI provider |
| `write` | boolean | `false` | Update the source in place and keep a `.sol.bak` backup |
| `output` | string | none | Write the documented source to this path (implies writing) |
| `overwrite` | boolean | `false` | Replace an existing output file |

By default the documented source is returned and no file is touched. Markdown code fences are stripped, and responses that do not look like Solidity are rejected without modifying files.

### `merge_imports`

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `path` | string | required | Path to a `.sol` file |
| `output` | string | none | Write the merged source to this path |
| `overwrite` | boolean | `false` | Replace an existing output file |

Response: `source`, `written` (path or `null`), and `merged` (source text).

### `show_config`

Returns `configPath`, whether the config file exists, the installed `kritisi` `libraryVersion` and `libraryPath`, Etherscan key status/base URL, the configured source providers with availability and reason, the local audit store (directory and limits), and the effective provider configuration with keys redacted.

## Safety

- Inputs must end in `.sol`; other paths are rejected before any provider request.
- `audit_project` resolves paths canonically, refuses folders outside `KRITISI_ALLOWED_ROOTS` when that variable is set, skips symlinks and directories that resolve outside the project root, and enforces file/size limits.
- `audit_contract` requires a verified source; unverified contracts and unverified proxy implementations are reported instead of guessed, and the audit states when only the proxy source was analyzed.
- Stored audits contain source hashes and findings only; source code is not persisted.
- Files are written only when a tool argument requests it. Existing outputs require `overwrite: true`.
- In-place NatSpec updates always create a `<file>.sol.bak` backup first.
- PDF and Markdown reports include target/provider/model metadata and an AI-assistance disclaimer; PDFs add the designed cover, risk badge, finding blocks, code panels, and page numbers.
- API keys are never accepted as tool parameters. They are redacted from provider and source-provider errors and reported only as `set`/`unset`.

## Development

```bash
npm ci
npm run lint
npm run format:check
npm test
npm audit
npm pack --dry-run
```

`npm test` builds the server and runs MCP protocol tests with the official SDK client, a local mock AI provider, and mock Etherscan/Sourcify APIs. The suite is network-free and covers tool discovery, configuration redaction, file guards, folder scanning, canonical path and root restrictions, unresolved imports, evidence and coverage output, the local audit store (list/get/export/delete/prune), audit comparison, explorer links and provider fallback, proxy plus implementation coverage, approval and permit decoding, PDF/Markdown reports, and error handling.

A live provider smoke test is not part of the automated suite. Run one only with credentials supplied intentionally through the environment.

## Publishing

`prepublishOnly` runs lint and tests. Before publishing:

```bash
npm run lint
npm test
npm pack --dry-run
npm publish --access public
```

Review the package contents with `npm pack --dry-run` and never commit API keys or local configuration files.

### Publishing to the MCP Registry

This repository is prepared for the official MCP Registry under the name `io.github.zororaka00/mcp-kritisi`. The registry entry is described by `server.json`, and the `mcpName` field in `package.json` must match the name in that file.

Publish the npm package first, then use the official `mcp-publisher` CLI installed from its releases or Homebrew (do not install it from npm):

```bash
mcp-publisher validate
mcp-publisher login github
mcp-publisher publish
```

The registry is currently in preview, so metadata or API behavior may change. See the official [publishing quickstart](https://modelcontextprotocol.io/registry/quickstart) for platform-specific installation commands and current requirements. Keep `package.json`, `server.json`, and the npm version aligned when releasing updates.

## Limitations

- Audit output is AI-assisted and not a substitute for a professional security review. Verify findings independently.
- `audit_contract` and `audit_project` are source-level reviews. They do not execute transactions, simulate buy/sell behavior, or verify current token tax, liquidity locks, blacklists, or honeypot status on-chain.
- `audit_contract` only supports contracts whose source (or proxy implementation source) is verified on a configured provider. Chains not covered by Etherscan, Blockscout, or Sourcify are not supported.
- `audit_project` ignores common dependency/build directories; projects that rely on Foundry remappings may fall back to a bundled source audit when flattening fails, and imports outside the scanned folder are reported as incomplete coverage.
- `decode_approval` decodes payloads only. It does not verify signatures, simulate transactions, or check on-chain allowances, and unrecognized selectors are reported as unknown.
- Repeated audits of identical source can differ because model output is non-deterministic; `compare_audits` flags such differences as AI variance.
- Contract source is sent to the configured third-party provider.
- Model output is untrusted; instructions embedded in audited code can attempt prompt injection.
- Very large contracts or projects may exceed the configured source limit or the model context window. Split them or raise the documented limits deliberately.

## License

MIT; see [LICENSE](LICENSE).
