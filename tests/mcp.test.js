/** MCP protocol tests: spawn dist/index.js and talk to it with the official SDK client. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const SERVER_PATH = path.join(__dirname, '..', 'dist', 'index.js');
const SAMPLE_SOL = '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0;\ncontract Sample { uint256 public value; }\n';
const LIB_SOL =
  '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0;\nlibrary Lib { function v() internal pure returns (uint256) { return 42; } }\n';
const MAIN_SOL =
  '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0;\nimport "./Lib.sol";\ncontract Uses { function f() public pure returns (uint256) { return Lib.v(); } }\n';
const EVIDENCE_SOL = [
  '// SPDX-License-Identifier: MIT',
  'pragma solidity ^0.8.0;',
  '',
  'contract Sample {',
  '    uint256 public value;',
  '',
  '    function setValue(uint256 v) public {',
  '        value = v;',
  '    }',
  '}',
  ''
].join('\n');
const IMPORT_SOL =
  '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0;\nimport "@openzeppelin/contracts/token/ERC20/ERC20.sol";\ncontract Sample is ERC20 {}\n';
const REPORT = {
  high: [{ issue: 'Reentrancy', suggestion: 'Use checks-effects-interactions.', code_highlight: 'target.call{value: amount}("")' }],
  medium: [],
  low: []
};
const EVIDENCE_REPORT = {
  high: [{ issue: 'Missing access control', suggestion: 'Add onlyOwner.', code_highlight: 'function setValue(uint256 v) public {' }],
  medium: [{ issue: 'Unchecked call', suggestion: 'Check the return value.', code_highlight: 'target.call{value: amount}("")' }],
  low: []
};
const REPORT_B = {
  high: [{ issue: 'Integer overflow', suggestion: 'Use Solidity 0.8 checked math.', code_highlight: 'value = v;' }],
  medium: [{ issue: 'Missing event', suggestion: 'Emit an event.', code_highlight: 'value = v;' }],
  low: []
};

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-kritisi-test-'));
}

function writeFile(directory, name, content) {
  const filePath = path.join(directory, name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function chatReply(content) {
  return JSON.stringify({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }
  });
}

async function startMockProvider(reply) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push({ url: request.url, body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(chatReply(reply(requests.length)));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    requests,
    close: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      })
  };
}

async function startMockJson(handler) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const params = Object.fromEntries(url.searchParams.entries());
    requests.push({ path: url.pathname, params });
    const result = handler({ path: url.pathname, params }, requests.length);
    response.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(result.payload ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      })
  };
}

async function startMockEtherscan(handler) {
  const mock = await startMockJson((request, count) => ({ payload: handler(request.params, count) }));
  return { url: `${mock.origin}/v2/api`, requests: mock.requests, close: mock.close };
}

function etherscanPayload(source, overrides = {}) {
  return {
    status: '1',
    message: 'OK',
    result: [
      {
        SourceCode: source,
        ABI: '[]',
        ContractName: 'MockToken',
        CompilerVersion: 'v0.8.24+commit.e11b9ed9',
        OptimizationUsed: '1',
        EVMVersion: 'cancun',
        Proxy: '0',
        Implementation: '',
        ...overrides
      }
    ]
  };
}

function sourcifyPayload(overrides = {}) {
  return {
    match: 'exact_match',
    sources: {
      'contracts/Token.sol': { content: 'pragma solidity ^0.8.0;\ncontract Token { uint256 public value; }' },
      'contracts/Base.sol': { content: 'pragma solidity ^0.8.0;\ncontract Base { uint256 public base; }' }
    },
    compilation: {
      name: 'Token',
      compilerVersion: '0.8.24+commit.e11b9ed9',
      compilerSettings: { optimizer: { enabled: true }, evmVersion: 'cancun' }
    },
    abi: [],
    proxyResolution: { isProxy: false, implementations: [] },
    ...overrides
  };
}

function baseEnv(configPath, overrides = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string'));
  return {
    ...env,
    OPENROUTER_API_KEY: '',
    OPENROUTER_MODEL: '',
    OPENROUTER_BASE_URL: '',
    OPENAI_API_KEY: '',
    ANTHROPIC_API_KEY: '',
    CLAUDE_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    ETHERSCAN_API_KEY: '',
    ETHERSCAN_BASE_URL: '',
    ETHERSCAN_TIMEOUT_MS: '',
    BLOCKSCOUT_API_KEY: '',
    BLOCKSCOUT_BASE_URL: '',
    SOURCIFY_BASE_URL: '',
    MCP_KRITISI_SOURCE_PROVIDERS: 'etherscan',
    MCP_KRITISI_SOURCE_TIMEOUT_MS: '5000',
    MCP_KRITISI_STORE_DIR: path.join(path.dirname(configPath), 'audits'),
    MCP_KRITISI_MAX_AUDITS: '',
    MCP_KRITISI_MAX_AUDIT_BYTES: '',
    KRITISI_ALLOWED_ROOTS: '',
    KRITISI_CONFIG_PATH: configPath,
    KRITISI_RETRY_DELAY_MS: '0',
    ...overrides
  };
}

async function withClient(env, run) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH],
    env,
    stderr: 'pipe'
  });
  const client = new Client({ name: 'mcp-kritisi-tests', version: '0.0.0' }, { capabilities: {} });
  await client.connect(transport);
  try {
    await run(client);
  } finally {
    await client.close();
  }
}

function toolJson(result) {
  assert.notEqual(result.isError, true, `unexpected tool error: ${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
}

function toolError(result) {
  assert.equal(result.isError, true, 'expected an MCP tool error');
  return result.content[0].text;
}

function providerEnv(directory, provider, overrides = {}) {
  return {
    ...baseEnv(path.join(directory, 'config.json')),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url,
    ...overrides
  };
}

test('prints its version and help without starting the server', () => {
  const { version } = require('../package.json');
  assert.equal(execFileSync(process.execPath, [SERVER_PATH, '--version'], { encoding: 'utf8' }).trim(), version);
  const help = execFileSync(process.execPath, [SERVER_PATH, '--help'], { encoding: 'utf8' });
  assert.match(help, /audit_contract/);
  assert.match(help, /audit_project/);
  assert.match(help, /inspect_target/);
  assert.match(help, /decode_approval/);
  assert.match(help, /ETHERSCAN_API_KEY/);
});

test('exposes a side-effect-free library entrypoint', () => {
  const library = require('..');
  assert.equal(library.version, require('../package.json').version);
  assert.equal(typeof library.registerKritisiTools, 'function');
});

test('keeps MCP Registry metadata consistent with the package', () => {
  const pkg = require('../package.json');
  const server = require('../server.json');
  assert.equal(pkg.mcpName, server.name);
  assert.equal(server.version, pkg.version);
  assert.equal(server.repository.url, 'https://github.com/zororaka00/mcp-kritisi');
  assert.ok(server.description.length <= 100);
  const npmPackage = server.packages.find((entry) => entry.registryType === 'npm');
  assert.ok(npmPackage);
  assert.equal(npmPackage.identifier, pkg.name);
  assert.equal(npmPackage.version, pkg.version);
  assert.equal(npmPackage.transport.type, 'stdio');
});

test('exposes the kritisi tools and redacts configuration', async () => {
  const configPath = path.join(tempDir(), 'config.json');
  await withClient(baseEnv(configPath), async (client) => {
    assert.match(client.getInstructions() ?? '', /audit_project/);
    assert.match(client.getInstructions() ?? '', /inspect_target/);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
      'audit_contract',
      'audit_project',
      'compare_audits',
      'decode_approval',
      'delete_audit',
      'export_audit',
      'get_audit',
      'inspect_target',
      'list_audits',
      'merge_imports',
      'natspec_document',
      'security_audit',
      'show_config'
    ]);
    const result = await client.callTool({ name: 'show_config', arguments: {} });
    const config = toolJson(result);
    assert.equal(config.configPath, configPath);
    assert.equal(config.libraryVersion, require('kritisi/package.json').version);
    assert.match(config.libraryPath, /kritisi[\\/]package\.json$/);
    assert.equal(config.etherscan.apiKey, 'unset');
    assert.equal(config.providers.openrouter.apiKey, 'unset');
    assert.equal(config.providers.openrouter.model, 'openai/gpt-5.6-sol');
    assert.deepEqual(config.sourceProviders, [{ name: 'etherscan', available: false, reason: 'ETHERSCAN_API_KEY is not set.' }]);
    assert.equal(config.store.directory, path.join(path.dirname(configPath), 'audits'));
    assert.equal(config.store.maxAudits, 50);
    assert.equal(config.store.maxAuditBytes, 5_000_000);
  });
});

test('marks read-only tools and reports configured source providers', async () => {
  const directory = tempDir();
  const env = baseEnv(path.join(directory, 'config.json'), {
    MCP_KRITISI_SOURCE_PROVIDERS: 'etherscan,blockscout,sourcify',
    ETHERSCAN_API_KEY: 'test-etherscan-key'
  });
  await withClient(env, async (client) => {
    const tools = await client.listTools();
    const byName = Object.fromEntries(tools.tools.map((tool) => [tool.name, tool]));
    assert.equal(byName.inspect_target.annotations.readOnlyHint, true);
    assert.equal(byName.get_audit.annotations.readOnlyHint, true);
    assert.equal(byName.decode_approval.annotations.readOnlyHint, true);
    assert.equal(byName.security_audit.annotations.readOnlyHint, false);

    const config = toolJson(await client.callTool({ name: 'show_config', arguments: {} }));
    assert.deepEqual(
      config.sourceProviders.map((entry) => [entry.name, entry.available]),
      [
        ['etherscan', true],
        ['blockscout', false],
        ['sourcify', true]
      ]
    );
    assert.match(config.sourceProviders[1].reason, /BLOCKSCOUT_API_KEY/);
    assert.equal(config.etherscan.apiKey, 'set');
    assert.doesNotMatch(JSON.stringify(config), /test-etherscan-key/);
  });
});

test('reports corrupted configuration with a recovery hint', async () => {
  const configPath = writeFile(tempDir(), 'config.json', '{invalid');
  await withClient(baseEnv(configPath), async (client) => {
    const result = await client.callTool({ name: 'show_config', arguments: {} });
    assert.match(toolError(result), /config --reset/);
  });
});

test('merges imports and only writes when output is requested', async () => {
  const directory = tempDir();
  writeFile(directory, 'Lib.sol', LIB_SOL);
  const mainPath = writeFile(directory, 'Main.sol', MAIN_SOL);
  const configPath = path.join(directory, 'config.json');

  await withClient(baseEnv(configPath), async (client) => {
    let result = await client.callTool({ name: 'merge_imports', arguments: { path: mainPath } });
    let data = toolJson(result);
    assert.match(data.merged, /library Lib/);
    assert.doesNotMatch(data.merged, /import "\.\/Lib\.sol"/);
    assert.equal(data.written, null);
    assert.equal(fs.readFileSync(mainPath, 'utf8'), MAIN_SOL);

    const outputPath = path.join(directory, 'combined.sol');
    result = await client.callTool({ name: 'merge_imports', arguments: { path: mainPath, output: outputPath } });
    data = toolJson(result);
    assert.equal(data.written, outputPath);
    assert.match(fs.readFileSync(outputPath, 'utf8'), /library Lib/);

    result = await client.callTool({ name: 'merge_imports', arguments: { path: mainPath, output: outputPath } });
    assert.match(toolError(result), /already exists/);

    result = await client.callTool({ name: 'merge_imports', arguments: { path: mainPath, output: outputPath, overwrite: true } });
    assert.ok(fs.existsSync(outputPath));
  });
});

test('returns NatSpec without writing, then updates in place with a backup', async () => {
  const provider = await startMockProvider(() => '```solidity\ncontract Documented { uint256 public x; }\n```');
  const directory = tempDir();
  const filePath = writeFile(directory, 'Sample.sol', SAMPLE_SOL);
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      let result = await client.callTool({ name: 'natspec_document', arguments: { path: filePath } });
      let data = toolJson(result);
      assert.equal(data.written, null);
      assert.equal(data.code, 'contract Documented { uint256 public x; }');
      assert.equal(fs.readFileSync(filePath, 'utf8'), SAMPLE_SOL);
      assert.equal(fs.existsSync(`${filePath}.bak`), false);

      result = await client.callTool({ name: 'natspec_document', arguments: { path: filePath, write: true } });
      data = toolJson(result);
      assert.equal(data.backup, `${filePath}.bak`);
      assert.equal(fs.readFileSync(`${filePath}.bak`, 'utf8'), SAMPLE_SOL);
      assert.match(fs.readFileSync(filePath, 'utf8'), /contract Documented/);
    });
  } finally {
    await provider.close();
  }
});

test('rejects non-Solidity NatSpec output without touching the file', async () => {
  const provider = await startMockProvider(() => 'I cannot help with that request.');
  const directory = tempDir();
  const filePath = writeFile(directory, 'Sample.sol', SAMPLE_SOL);
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      const result = await client.callTool({ name: 'natspec_document', arguments: { path: filePath, write: true } });
      assert.match(toolError(result), /does not look like Solidity/);
      assert.equal(fs.readFileSync(filePath, 'utf8'), SAMPLE_SOL);
      assert.equal(fs.existsSync(`${filePath}.bak`), false);
    });
  } finally {
    await provider.close();
  }
});

test('returns audit findings and writes a PDF only when asked', async () => {
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const directory = tempDir();
  const filePath = writeFile(directory, 'Sample.sol', SAMPLE_SOL);
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      let result = await client.callTool({ name: 'security_audit', arguments: { path: filePath } });
      let data = toolJson(result);
      assert.deepEqual(data.summary, { high: 1, medium: 0, low: 0 });
      assert.equal(data.report.high[0].issue, 'Reentrancy');
      assert.equal(data.pdf, null);
      assert.match(data.auditId, /^aud-/);

      const pdfPath = path.join(directory, 'report.pdf');
      result = await client.callTool({ name: 'security_audit', arguments: { path: filePath, outputPdf: pdfPath } });
      data = toolJson(result);
      assert.equal(data.pdf, pdfPath);
      assert.deepEqual(data.reportFile, { format: 'pdf', path: pdfPath });
      assert.equal(fs.readFileSync(pdfPath).subarray(0, 5).toString(), '%PDF-');

      result = await client.callTool({ name: 'security_audit', arguments: { path: filePath, outputPdf: pdfPath } });
      assert.match(toolError(result), /already exists/);
    });
  } finally {
    await provider.close();
  }
});

test('writes Markdown reports selected by reportPath extension', async () => {
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const directory = tempDir();
  const filePath = writeFile(directory, 'Sample.sol', SAMPLE_SOL);
  const reportPath = path.join(directory, 'report.md');
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      let result = await client.callTool({
        name: 'security_audit',
        arguments: { path: filePath, reportPath, includeReport: false }
      });
      const data = toolJson(result);
      assert.deepEqual(data.reportFile, { format: 'markdown', path: reportPath });
      assert.equal(data.pdf, null);
      assert.equal(data.report, undefined);
      const markdown = fs.readFileSync(reportPath, 'utf8');
      assert.match(markdown, /^# Solidity Security Audit Report/);
      assert.match(markdown, /## High severity \(1\)/);
      assert.match(markdown, /Reentrancy/);
      assert.match(markdown, /```solidity/);
      assert.doesNotMatch(markdown, /%PDF/);

      result = await client.callTool({
        name: 'security_audit',
        arguments: { path: filePath, reportPath: path.join(directory, 'report.txt') }
      });
      assert.match(toolError(result), /\.pdf, \.md, or \.markdown/);
      assert.equal(provider.requests.length, 1);
    });
  } finally {
    await provider.close();
  }
});

test('annotates findings with source evidence and states coverage limits', async () => {
  const provider = await startMockProvider(() => JSON.stringify(EVIDENCE_REPORT));
  const directory = tempDir();
  const filePath = writeFile(directory, 'Sample.sol', EVIDENCE_SOL);
  const expectedLine = EVIDENCE_SOL.split('\n').findIndex((line) => line.includes('function setValue')) + 1;
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      const data = toolJson(await client.callTool({ name: 'security_audit', arguments: { path: filePath } }));
      assert.deepEqual(data.evidence, { matched: 1, unmatched: 1 });
      assert.equal(data.findings.high[0].origin, 'ai');
      assert.deepEqual(data.findings.high[0].evidence, {
        method: 'exact',
        file: 'Sample.sol',
        line: expectedLine,
        snippet: 'function setValue(uint256 v) public {'
      });
      assert.deepEqual(data.findings.medium[0].evidence, { method: 'none', file: null, line: null, snippet: null });
      assert.equal(data.coverage.method, 'ai-source-review');
      assert.equal(data.coverage.sourceFiles, 1);
      assert.equal(data.coverage.sourceCharacters, EVIDENCE_SOL.length);
      assert.deepEqual(data.coverage.unresolvedImports, []);
      assert.ok(data.coverage.limitations.some((entry) => entry.includes('AI-assisted source review')));
      assert.ok(data.coverage.limitations.some((entry) => entry.includes('No on-chain state')));
    });
  } finally {
    await provider.close();
  }
});

test('flags external dependencies of a single file as incomplete coverage', async () => {
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const directory = tempDir();
  const filePath = writeFile(directory, 'Sample.sol', IMPORT_SOL);
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      const data = toolJson(await client.callTool({ name: 'security_audit', arguments: { path: filePath } }));
      assert.deepEqual(data.coverage.unresolvedImports, [
        { file: 'Sample.sol', importPath: '@openzeppelin/contracts/token/ERC20/ERC20.sol', reason: 'external-package' }
      ]);
      assert.ok(data.coverage.limitations.some((entry) => entry.includes('Dependencies outside the analyzed source')));
    });
  } finally {
    await provider.close();
  }
});

test('rejects non-.sol paths and missing API keys before calling the provider', async () => {
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const directory = tempDir();
  const textPath = writeFile(directory, 'notes.txt', 'not solidity');
  const solPath = writeFile(directory, 'Sample.sol', SAMPLE_SOL);
  const env = {
    ...baseEnv(path.join(directory, 'config.json')),
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url
  };
  try {
    await withClient(env, async (client) => {
      let result = await client.callTool({ name: 'security_audit', arguments: { path: textPath } });
      assert.match(toolError(result), /must be a Solidity file/);

      result = await client.callTool({ name: 'security_audit', arguments: { path: solPath } });
      assert.match(toolError(result), /No openrouter API key found/);

      assert.equal(provider.requests.length, 0);
    });
  } finally {
    await provider.close();
  }
});

test('stores audits and serves them through list, get, export, and delete', async () => {
  const provider = await startMockProvider(() => JSON.stringify(EVIDENCE_REPORT));
  const directory = tempDir();
  const filePath = writeFile(directory, 'Sample.sol', EVIDENCE_SOL);
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      const audit = toolJson(await client.callTool({ name: 'security_audit', arguments: { path: filePath } }));
      assert.equal(audit.storageWarning, null);

      const listed = toolJson(await client.callTool({ name: 'list_audits', arguments: {} }));
      assert.equal(listed.total, 1);
      assert.equal(listed.audits[0].id, audit.auditId);
      assert.deepEqual(listed.audits[0].summary, { high: 1, medium: 1, low: 0 });
      assert.equal(listed.nextOffset, null);
      assert.deepEqual(listed.warnings, []);

      const stored = toolJson(await client.callTool({ name: 'get_audit', arguments: { auditId: audit.auditId } }));
      assert.equal(stored.kind, 'file');
      assert.equal(stored.total, 2);
      assert.equal(stored.findings.length, 2);
      assert.equal(stored.findings[0].severity, 'high');
      assert.equal(stored.findings[0].evidence.file, 'Sample.sol');
      assert.equal(stored.coverage.method, 'ai-source-review');

      const highOnly = toolJson(await client.callTool({ name: 'get_audit', arguments: { auditId: audit.auditId, severity: 'high' } }));
      assert.equal(highOnly.total, 1);
      assert.equal(highOnly.findings[0].issue, 'Missing access control');

      const paged = toolJson(await client.callTool({ name: 'get_audit', arguments: { auditId: audit.auditId, offset: 1, limit: 1 } }));
      assert.equal(paged.findings.length, 1);
      assert.equal(paged.nextOffset, null);

      const reportPath = path.join(directory, 'stored.md');
      const exported = toolJson(await client.callTool({ name: 'export_audit', arguments: { auditId: audit.auditId, reportPath } }));
      assert.deepEqual(exported.reportFile, { format: 'markdown', path: reportPath });
      assert.match(fs.readFileSync(reportPath, 'utf8'), /Missing access control/);
      assert.equal(provider.requests.length, 1);

      const pdfPath = path.join(directory, 'stored.pdf');
      const exportedPdf = toolJson(
        await client.callTool({ name: 'export_audit', arguments: { auditId: audit.auditId, reportPath: pdfPath } })
      );
      assert.equal(exportedPdf.pdf, pdfPath);
      assert.equal(fs.readFileSync(pdfPath).subarray(0, 5).toString(), '%PDF-');

      const conflicting = await client.callTool({
        name: 'export_audit',
        arguments: { auditId: audit.auditId, reportPath }
      });
      assert.match(toolError(conflicting), /already exists/);

      const deleted = toolJson(await client.callTool({ name: 'delete_audit', arguments: { auditId: audit.auditId } }));
      assert.deepEqual(deleted, { auditId: audit.auditId, deleted: true });
      const missing = await client.callTool({ name: 'get_audit', arguments: { auditId: audit.auditId } });
      assert.match(toolError(missing), /Audit not found/);
      const again = toolJson(await client.callTool({ name: 'delete_audit', arguments: { auditId: audit.auditId } }));
      assert.equal(again.deleted, false);
    });
  } finally {
    await provider.close();
  }
});

test('rejects malformed audit ids and prunes the store to its limit', async () => {
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const directory = tempDir();
  const first = writeFile(directory, 'First.sol', SAMPLE_SOL);
  const second = writeFile(directory, 'Second.sol', SAMPLE_SOL);
  try {
    await withClient(providerEnv(directory, provider, { MCP_KRITISI_MAX_AUDITS: '1' }), async (client) => {
      const invalid = await client.callTool({ name: 'get_audit', arguments: { auditId: '../escape' } });
      assert.match(toolError(invalid), /Invalid auditId/);

      const one = toolJson(await client.callTool({ name: 'security_audit', arguments: { path: first } }));
      const two = toolJson(await client.callTool({ name: 'security_audit', arguments: { path: second } }));
      const listed = toolJson(await client.callTool({ name: 'list_audits', arguments: {} }));
      assert.equal(listed.total, 1);
      assert.ok([one.auditId, two.auditId].includes(listed.audits[0].id));
    });
  } finally {
    await provider.close();
  }
});

test('compares two audits of the same source and flags AI variance', async () => {
  const provider = await startMockProvider((index) => JSON.stringify(index === 1 ? REPORT : REPORT_B));
  const directory = tempDir();
  const filePath = writeFile(directory, 'Sample.sol', EVIDENCE_SOL);
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      const base = toolJson(await client.callTool({ name: 'security_audit', arguments: { path: filePath } }));
      const head = toolJson(await client.callTool({ name: 'security_audit', arguments: { path: filePath } }));
      const comparison = toolJson(
        await client.callTool({ name: 'compare_audits', arguments: { baseAuditId: base.auditId, headAuditId: head.auditId } })
      );
      assert.equal(comparison.sourceChanged, false);
      assert.equal(comparison.analysisChanged, true);
      assert.equal(comparison.aiVariance, true);
      assert.deepEqual(comparison.counts, { added: 2, resolved: 1, changed: 0, unchanged: 0 });
      assert.equal(comparison.added[0].issue, 'Integer overflow');
      assert.equal(comparison.resolved[0].issue, 'Reentrancy');
      assert.equal(comparison.truncated, false);

      const missing = await client.callTool({
        name: 'compare_audits',
        arguments: { baseAuditId: 'aud-missing', headAuditId: head.auditId }
      });
      assert.match(toolError(missing), /Audit not found/);
    });
  } finally {
    await provider.close();
  }
});

test('detects a real source change between audits', async () => {
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const directory = tempDir();
  const first = writeFile(directory, 'First.sol', SAMPLE_SOL);
  const second = writeFile(directory, 'Second.sol', `${SAMPLE_SOL}contract Extra { uint256 public extra; }\n`);
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      const base = toolJson(await client.callTool({ name: 'security_audit', arguments: { path: first } }));
      const head = toolJson(await client.callTool({ name: 'security_audit', arguments: { path: second } }));
      const comparison = toolJson(
        await client.callTool({ name: 'compare_audits', arguments: { baseAuditId: base.auditId, headAuditId: head.auditId } })
      );
      assert.equal(comparison.sourceChanged, true);
      assert.equal(comparison.aiVariance, false);
      assert.deepEqual(comparison.counts, { added: 0, resolved: 0, changed: 0, unchanged: 1 });
    });
  } finally {
    await provider.close();
  }
});

test('audits a verified Etherscan contract without exposing API keys', async () => {
  const address = '0x1111111111111111111111111111111111111111';
  const source = 'pragma solidity ^0.8.0;\ncontract MockToken { uint256 public value; }';
  const etherscan = await startMockEtherscan(() => etherscanPayload(source));
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(tempDir(), provider, {
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  });
  try {
    await withClient(env, async (client) => {
      const result = await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address } });
      const data = toolJson(result);
      assert.equal(data.target.chainId, 1);
      assert.equal(data.target.address, address);
      assert.equal(data.target.contractName, 'MockToken');
      assert.equal(data.target.files, 1);
      assert.equal(data.target.proxy, false);
      assert.equal(data.target.sourceProvider, 'etherscan');
      assert.deepEqual(data.target.components, [{ role: 'primary', address, contractName: 'MockToken', files: 1 }]);
      assert.deepEqual(data.summary, { high: 1, medium: 0, low: 0 });
      assert.equal(data.report, undefined);
      assert.equal(data.pdf, null);
      assert.equal(etherscan.requests[0].params.chainid, '1');
      assert.equal(etherscan.requests[0].params.address, address);
      assert.match(provider.requests[0].body, /contract MockToken/);
      assert.doesNotMatch(result.content[0].text, /test-etherscan-key/);
    });
  } finally {
    await provider.close();
    await etherscan.close();
  }
});

test('decodes multi-file Etherscan standard JSON source', async () => {
  const address = '0x2222222222222222222222222222222222222222';
  const standardJson = JSON.stringify({
    language: 'Solidity',
    sources: {
      'contracts/A.sol': { content: 'pragma solidity ^0.8.0;\nimport "./B.sol";\ncontract A is B {}' },
      'contracts/B.sol': { content: 'pragma solidity ^0.8.0;\ncontract B { uint256 public b; }' }
    }
  });
  const etherscan = await startMockEtherscan(() => etherscanPayload(`{${standardJson}}`));
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(tempDir(), provider, {
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  });
  try {
    await withClient(env, async (client) => {
      const data = toolJson(await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address } }));
      assert.equal(data.target.files, 2);
      assert.match(provider.requests[0].body, /\/\/ File: contracts\/A\.sol/);
      assert.match(provider.requests[0].body, /\/\/ File: contracts\/B\.sol/);
    });
  } finally {
    await provider.close();
    await etherscan.close();
  }
});

test('audits a proxy together with its implementation', async () => {
  const proxyAddress = '0x3333333333333333333333333333333333333333';
  const implementationAddress = '0x4444444444444444444444444444444444444444';
  const implementationSource = 'pragma solidity ^0.8.0;\ncontract Implementation { uint256 public implementationValue; }';
  const etherscan = await startMockEtherscan((params) =>
    params.address === proxyAddress
      ? etherscanPayload('pragma solidity ^0.8.0;\ncontract Proxy {}', {
          Proxy: '1',
          Implementation: implementationAddress,
          ContractName: 'Proxy'
        })
      : etherscanPayload(implementationSource, { ContractName: 'Implementation' })
  );
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(tempDir(), provider, {
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  });
  try {
    await withClient(env, async (client) => {
      const data = toolJson(await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address: proxyAddress } }));
      assert.equal(data.target.proxy, true);
      assert.equal(data.target.proxyContractName, 'Proxy');
      assert.equal(data.target.implementation, implementationAddress);
      assert.equal(data.target.contractName, 'Implementation');
      assert.equal(data.target.files, 2);
      assert.deepEqual(
        data.target.components.map((component) => component.role),
        ['proxy', 'implementation']
      );
      assert.equal(etherscan.requests.length, 2);
      assert.match(provider.requests[0].body, /contract Proxy/);
      assert.match(provider.requests[0].body, /contract Implementation/);
      assert.ok(data.coverage.limitations.some((entry) => entry.includes('both included in the audit source')));
    });
  } finally {
    await provider.close();
    await etherscan.close();
  }
});

test('reports incomplete coverage when a proxy implementation is unverified', async () => {
  const proxyAddress = '0x6666666666666666666666666666666666666666';
  const implementationAddress = '0x7777777777777777777777777777777777777777';
  const etherscan = await startMockEtherscan((params) =>
    params.address === proxyAddress
      ? etherscanPayload('pragma solidity ^0.8.0;\ncontract Proxy {}', {
          Proxy: '1',
          Implementation: implementationAddress,
          ContractName: 'Proxy'
        })
      : etherscanPayload('', { ABI: 'Contract source code not verified', ContractName: '' })
  );
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(tempDir(), provider, {
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  });
  try {
    await withClient(env, async (client) => {
      const data = toolJson(await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address: proxyAddress } }));
      assert.equal(data.target.files, 1);
      assert.ok(data.target.warnings.some((entry) => entry.includes('is not verified')));
      assert.ok(data.coverage.limitations.some((entry) => entry.includes('only the proxy source is analyzed')));

      const inspected = toolJson(await client.callTool({ name: 'inspect_target', arguments: { chainId: 1, address: proxyAddress } }));
      assert.equal(inspected.coverage, 'incomplete');
      assert.equal(inspected.llmCallPerformed, false);
      assert.equal(provider.requests.length, 1);
    });
  } finally {
    await provider.close();
    await etherscan.close();
  }
});

test('rejects unverified contracts and missing Etherscan keys without calling the provider', async () => {
  const address = '0x5555555555555555555555555555555555555555';
  const etherscan = await startMockEtherscan(() => etherscanPayload('', { ABI: 'Contract source code not verified', ContractName: '' }));
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(tempDir(), provider, {
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  });
  try {
    await withClient(env, async (client) => {
      const result = await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address } });
      assert.match(toolError(result), /not available as verified source/);
      assert.match(toolError(result), /etherscan: unverified/);
      assert.equal(provider.requests.length, 0);
    });

    await withClient({ ...env, ETHERSCAN_API_KEY: '' }, async (client) => {
      const result = await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address } });
      assert.match(toolError(result), /ETHERSCAN_API_KEY/);
    });
    assert.equal(etherscan.requests.length, 1);
  } finally {
    await provider.close();
    await etherscan.close();
  }
});

test('falls back to Sourcify when Etherscan has no verified source', async () => {
  const address = '0x8888888888888888888888888888888888888888';
  const etherscan = await startMockEtherscan(() => etherscanPayload('', { ABI: 'Contract source code not verified', ContractName: '' }));
  const sourcify = await startMockJson(() => ({ payload: sourcifyPayload() }));
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(tempDir(), provider, {
    MCP_KRITISI_SOURCE_PROVIDERS: 'etherscan,sourcify',
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url,
    SOURCIFY_BASE_URL: sourcify.origin
  });
  try {
    await withClient(env, async (client) => {
      const data = toolJson(await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address } }));
      assert.equal(data.target.sourceProvider, 'sourcify');
      assert.equal(data.target.contractName, 'Token');
      assert.equal(data.target.files, 2);
      assert.deepEqual(data.target.attempts, ['etherscan: unverified']);
      assert.equal(sourcify.requests[0].path, `/v2/contract/1/${address}`);
      assert.equal(sourcify.requests[0].params.fields, 'all');
      assert.match(provider.requests[0].body, /contract Base/);
    });
  } finally {
    await provider.close();
    await etherscan.close();
    await sourcify.close();
  }
});

test('reports every source provider attempt when nothing is verified', async () => {
  const address = '0x9999999999999999999999999999999999999999';
  const etherscan = await startMockEtherscan(() => etherscanPayload('', { ABI: 'Contract source code not verified', ContractName: '' }));
  const sourcify = await startMockJson(() => ({ status: 404, payload: { message: 'Not found' } }));
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(tempDir(), provider, {
    MCP_KRITISI_SOURCE_PROVIDERS: 'etherscan,blockscout,sourcify',
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url,
    SOURCIFY_BASE_URL: sourcify.origin
  });
  try {
    await withClient(env, async (client) => {
      const message = toolError(await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address } }));
      assert.match(message, /etherscan: unverified/);
      assert.match(message, /blockscout: skipped \(BLOCKSCOUT_API_KEY/);
      assert.match(message, /sourcify: unverified/);
      assert.equal(provider.requests.length, 0);
    });
  } finally {
    await provider.close();
    await etherscan.close();
    await sourcify.close();
  }
});

test('accepts explorer links and rejects unsupported ones', async () => {
  const address = '0x1111111111111111111111111111111111111111';
  const etherscan = await startMockEtherscan(() => etherscanPayload('pragma solidity ^0.8.0;\ncontract MockToken {}'));
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(tempDir(), provider, {
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  });
  try {
    await withClient(env, async (client) => {
      const data = toolJson(
        await client.callTool({ name: 'audit_contract', arguments: { explorerUrl: `https://etherscan.io/address/${address}` } })
      );
      assert.equal(data.target.chainId, 1);
      assert.equal(data.target.address, address);

      let result = await client.callTool({
        name: 'audit_contract',
        arguments: { explorerUrl: `https://etherscan.io/address/${address}`, chainId: 1 }
      });
      assert.match(toolError(result), /not both/);

      result = await client.callTool({ name: 'audit_contract', arguments: { explorerUrl: `http://etherscan.io/address/${address}` } });
      assert.match(toolError(result), /HTTPS/);

      result = await client.callTool({ name: 'audit_contract', arguments: { explorerUrl: `https://example.com/address/${address}` } });
      assert.match(toolError(result), /Unsupported explorer host/);

      result = await client.callTool({ name: 'audit_contract', arguments: { explorerUrl: 'https://etherscan.io/txs' } });
      assert.match(toolError(result), /must contain \/address/);

      result = await client.callTool({ name: 'audit_contract', arguments: {} });
      assert.match(toolError(result), /Provide chainId and address, or explorerUrl/);

      assert.equal(etherscan.requests.length, 1);
    });
  } finally {
    await provider.close();
    await etherscan.close();
  }
});

test('routes Sourcify links to the Sourcify provider', async () => {
  const address = '0xaaaa111111111111111111111111111111111111';
  const sourcify = await startMockJson(() => ({ payload: sourcifyPayload() }));
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(tempDir(), provider, {
    MCP_KRITISI_SOURCE_PROVIDERS: 'sourcify,etherscan',
    SOURCIFY_BASE_URL: sourcify.origin
  });
  try {
    await withClient(env, async (client) => {
      const data = toolJson(
        await client.callTool({
          name: 'audit_contract',
          arguments: { explorerUrl: `https://repo.sourcify.dev/1/${address}` }
        })
      );
      assert.equal(data.target.sourceProvider, 'sourcify');
      assert.equal(sourcify.requests.length, 1);
    });
  } finally {
    await provider.close();
    await sourcify.close();
  }
});

test('scans a project folder, ignores dependencies, and writes an optional PDF', async () => {
  const directory = tempDir();
  writeFile(
    directory,
    'contracts/A.sol',
    'pragma solidity ^0.8.0;\nimport "./B.sol";\ncontract ProjectToken is ProjectBase { uint256 public x; }'
  );
  writeFile(directory, 'contracts/B.sol', 'pragma solidity ^0.8.0;\ncontract ProjectBase { uint256 public y; }');
  writeFile(directory, 'node_modules/Ignored.sol', 'pragma solidity ^0.8.0;\ncontract Ignored { uint256 public z; }');
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      let result = await client.callTool({ name: 'audit_project', arguments: { path: directory } });
      const data = toolJson(result);
      assert.equal(data.project.files, 2);
      assert.equal(data.project.contractCount, 2);
      assert.ok(data.project.contracts.includes('ProjectToken'));
      assert.ok(data.project.contracts.includes('ProjectBase'));
      assert.ok(!data.project.contracts.includes('Ignored'));
      assert.ok(['flattened', 'bundle'].includes(data.project.auditMode));
      assert.deepEqual(data.project.unresolvedImports, []);
      assert.equal(data.project.sourceCoverage, 'complete');
      assert.match(provider.requests[0].body, /ProjectToken/);
      assert.equal(data.report, undefined);
      assert.equal(data.pdf, null);

      const pdfPath = path.join(directory, 'project-report.pdf');
      result = await client.callTool({ name: 'audit_project', arguments: { path: directory, outputPdf: pdfPath } });
      const withPdf = toolJson(result);
      assert.equal(withPdf.pdf, pdfPath);
      assert.equal(fs.readFileSync(pdfPath).subarray(0, 5).toString(), '%PDF-');
    });
  } finally {
    await provider.close();
  }
});

test('reports unresolved project imports as incomplete coverage', async () => {
  const directory = tempDir();
  writeFile(
    directory,
    'contracts/A.sol',
    'pragma solidity ^0.8.0;\nimport "./Missing.sol";\nimport "@openzeppelin/contracts/access/Ownable.sol";\ncontract ProjectToken {}'
  );
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      const data = toolJson(await client.callTool({ name: 'audit_project', arguments: { path: directory } }));
      assert.equal(data.project.sourceCoverage, 'incomplete');
      assert.deepEqual(data.project.unresolvedImports, [
        { file: 'contracts/A.sol', importPath: './Missing.sol', reason: 'missing-relative' },
        { file: 'contracts/A.sol', importPath: '@openzeppelin/contracts/access/Ownable.sol', reason: 'external-package' }
      ]);
      assert.equal(data.coverage.unresolvedImports.length, 2);
      assert.ok(data.project.auditWarning.includes('coverage is incomplete'));
    });
  } finally {
    await provider.close();
  }
});

test('skips project files that resolve outside the project root', async () => {
  const directory = tempDir();
  const outside = tempDir();
  writeFile(directory, 'contracts/A.sol', 'pragma solidity ^0.8.0;\ncontract Inside {}');
  writeFile(outside, 'Outside.sol', 'pragma solidity ^0.8.0;\ncontract Outside {}');
  fs.symlinkSync(outside, path.join(directory, 'linked'), 'junction');
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  try {
    await withClient(providerEnv(directory, provider), async (client) => {
      const data = toolJson(await client.callTool({ name: 'audit_project', arguments: { path: directory } }));
      assert.equal(data.project.files, 1);
      assert.deepEqual(data.project.contracts, ['Inside']);
    });
  } finally {
    await provider.close();
  }
});

test('enforces configured project roots without calling the provider', async () => {
  const directory = tempDir();
  writeFile(directory, 'contracts/A.sol', 'pragma solidity ^0.8.0;\ncontract RootTest {}');
  const allowedRoot = tempDir();
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(directory, provider, { KRITISI_ALLOWED_ROOTS: allowedRoot });
  try {
    await withClient(env, async (client) => {
      const result = await client.callTool({ name: 'audit_project', arguments: { path: directory } });
      assert.match(toolError(result), /outside KRITISI_ALLOWED_ROOTS/);
      assert.equal(provider.requests.length, 0);
    });

    await withClient({ ...env, KRITISI_ALLOWED_ROOTS: path.join(os.tmpdir(), 'missing-kritisi-root') }, async (client) => {
      const result = await client.callTool({ name: 'audit_project', arguments: { path: directory } });
      assert.match(toolError(result), /KRITISI_ALLOWED_ROOTS entry not found/);
    });
  } finally {
    await provider.close();
  }
});

test('inspects files, projects, and contracts without calling the AI', async () => {
  const directory = tempDir();
  const filePath = writeFile(directory, 'Sample.sol', IMPORT_SOL);
  writeFile(directory, 'contracts/A.sol', 'pragma solidity ^0.8.0;\ncontract ProjectToken {}');
  const address = '0x1111111111111111111111111111111111111111';
  const etherscan = await startMockEtherscan(() => etherscanPayload('pragma solidity ^0.8.0;\ncontract MockToken {}'));
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = providerEnv(directory, provider, {
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  });
  try {
    await withClient(env, async (client) => {
      const file = toolJson(await client.callTool({ name: 'inspect_target', arguments: { path: filePath } }));
      assert.equal(file.kind, 'file');
      assert.deepEqual(file.contracts, ['Sample']);
      assert.equal(file.unresolvedImports.length, 1);
      assert.equal(file.coverage, 'incomplete');
      assert.equal(file.llmCallPerformed, false);
      assert.match(file.sourceHash, /^[0-9a-f]{64}$/);

      const project = toolJson(await client.callTool({ name: 'inspect_target', arguments: { path: directory } }));
      assert.equal(project.kind, 'project');
      assert.equal(project.files, 2);
      assert.deepEqual(project.unresolvedImports, [
        { file: 'Sample.sol', importPath: '@openzeppelin/contracts/token/ERC20/ERC20.sol', reason: 'external-package' }
      ]);
      assert.equal(project.coverage, 'incomplete');

      const contract = toolJson(await client.callTool({ name: 'inspect_target', arguments: { chainId: 1, address } }));
      assert.equal(contract.kind, 'contract');
      assert.equal(contract.target.sourceProvider, 'etherscan');
      assert.equal(contract.coverage, 'complete');
      assert.equal(contract.llmCallPerformed, false);

      const conflicting = await client.callTool({
        name: 'inspect_target',
        arguments: { path: filePath, chainId: 1, address }
      });
      assert.match(toolError(conflicting), /not both/);

      const empty = await client.callTool({ name: 'inspect_target', arguments: {} });
      assert.match(toolError(empty), /Provide path, or chainId \+ address, or explorerUrl/);

      assert.equal(provider.requests.length, 0);
    });
  } finally {
    await provider.close();
    await etherscan.close();
  }
});

test('decodes approval calldata with risk signals', async () => {
  const configPath = path.join(tempDir(), 'config.json');
  await withClient(baseEnv(configPath), async (client) => {
    const unlimited = toolJson(
      await client.callTool({
        name: 'decode_approval',
        arguments: {
          kind: 'calldata',
          data: `0x095ea7b3${'0'.repeat(24)}1111111111111111111111111111111111111111${'f'.repeat(64)}`
        }
      })
    );
    assert.equal(unlimited.recognized, true);
    assert.equal(unlimited.functionName, 'approve');
    assert.equal(unlimited.selector, '0x095ea7b3');
    assert.equal(unlimited.fields.amount, (2n ** 256n - 1n).toString());
    assert.deepEqual(unlimited.riskSignals, ['UNLIMITED_AMOUNT']);
    assert.equal(unlimited.signatureVerified, false);
    assert.match(unlimited.disclaimer, /No transaction simulation/);

    const revoke = toolJson(
      await client.callTool({
        name: 'decode_approval',
        arguments: { kind: 'calldata', data: `0x095ea7b3${'0'.repeat(24)}1111111111111111111111111111111111111111${'0'.repeat(64)}` }
      })
    );
    assert.deepEqual(revoke.riskSignals, ['ZERO_ALLOWANCE']);

    const operator = toolJson(
      await client.callTool({
        name: 'decode_approval',
        arguments: {
          kind: 'calldata',
          data: `0xa22cb465${'0'.repeat(24)}2222222222222222222222222222222222222222${'0'.repeat(63)}1`
        }
      })
    );
    assert.equal(operator.functionName, 'setApprovalForAll');
    assert.deepEqual(operator.riskSignals, ['OPERATOR_FULL_ACCESS']);

    const unknown = toolJson(
      await client.callTool({
        name: 'decode_approval',
        arguments: { kind: 'calldata', data: `0xdeadbeef${'0'.repeat(64)}` }
      })
    );
    assert.equal(unknown.recognized, false);
    assert.deepEqual(unknown.riskSignals, ['UNKNOWN_SELECTOR']);

    let result = await client.callTool({ name: 'decode_approval', arguments: { kind: 'calldata', data: 'not-hex' } });
    assert.match(toolError(result), /0x-prefixed hex/);

    result = await client.callTool({ name: 'decode_approval', arguments: { kind: 'calldata', data: '0x1234' } });
    assert.match(toolError(result), /4-byte function selector/);

    result = await client.callTool({
      name: 'decode_approval',
      arguments: { kind: 'calldata', data: `0x095ea7b3${'0'.repeat(128)}`, abi: '{invalid' }
    });
    assert.match(toolError(result), /JSON array of ABI entries/);
  });
});

test('decodes permit typed data and rejects malformed payloads', async () => {
  const configPath = path.join(tempDir(), 'config.json');
  const unlimited = (2n ** 256n - 1n).toString();
  await withClient(baseEnv(configPath), async (client) => {
    const permit = toolJson(
      await client.callTool({
        name: 'decode_approval',
        arguments: {
          kind: 'typedData',
          data: JSON.stringify({
            primaryType: 'Permit',
            domain: { name: 'Token', verifyingContract: '0x1111111111111111111111111111111111111111' },
            message: {
              owner: '0x2222222222222222222222222222222222222222',
              spender: '0x3333333333333333333333333333333333333333',
              value: unlimited,
              deadline: '1'
            }
          })
        }
      })
    );
    assert.equal(permit.recognized, true);
    assert.equal(permit.primaryType, 'Permit');
    assert.deepEqual(permit.riskSignals, ['UNLIMITED_AMOUNT', 'EXPIRED']);
    assert.match(permit.plainSummary, /Permits/);

    const unknown = toolJson(
      await client.callTool({
        name: 'decode_approval',
        arguments: { kind: 'typedData', data: JSON.stringify({ primaryType: 'Order', message: { id: '1' } }) }
      })
    );
    assert.equal(unknown.recognized, false);
    assert.deepEqual(unknown.riskSignals, ['UNRECOGNIZED_TYPED_DATA']);

    let result = await client.callTool({ name: 'decode_approval', arguments: { kind: 'typedData', data: 'not json' } });
    assert.match(toolError(result), /valid JSON/);

    result = await client.callTool({ name: 'decode_approval', arguments: { kind: 'typedData', data: '{"primaryType":"Permit"}' } });
    assert.match(toolError(result), /primaryType string and a message object/);
  });
});
