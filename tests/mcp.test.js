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
const REPORT = {
  high: [{ issue: 'Reentrancy', suggestion: 'Use checks-effects-interactions.', code_highlight: 'target.call{value: amount}("")' }],
  medium: [],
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
      response.end(chatReply(reply()));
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

async function startMockEtherscan(handler) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const params = Object.fromEntries(url.searchParams.entries());
    requests.push(params);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(handler(params, requests.length)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v2/api`,
    requests,
    close: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(resolve);
      })
  };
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

function baseEnv(configPath) {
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
    KRITISI_ALLOWED_ROOTS: '',
    KRITISI_CONFIG_PATH: configPath,
    KRITISI_RETRY_DELAY_MS: '0'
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

test('prints its version and help without starting the server', () => {
  const { version } = require('../package.json');
  assert.equal(execFileSync(process.execPath, [SERVER_PATH, '--version'], { encoding: 'utf8' }).trim(), version);
  const help = execFileSync(process.execPath, [SERVER_PATH, '--help'], { encoding: 'utf8' });
  assert.match(help, /audit_contract/);
  assert.match(help, /audit_project/);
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
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
      'audit_contract',
      'audit_project',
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
  const env = {
    ...baseEnv(path.join(directory, 'config.json')),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url
  };
  try {
    await withClient(env, async (client) => {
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
  const env = {
    ...baseEnv(path.join(directory, 'config.json')),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url
  };
  try {
    await withClient(env, async (client) => {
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
  const env = {
    ...baseEnv(path.join(directory, 'config.json')),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url
  };
  try {
    await withClient(env, async (client) => {
      let result = await client.callTool({ name: 'security_audit', arguments: { path: filePath } });
      let data = toolJson(result);
      assert.deepEqual(data.summary, { high: 1, medium: 0, low: 0 });
      assert.equal(data.report.high[0].issue, 'Reentrancy');
      assert.equal(data.pdf, null);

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
  const env = {
    ...baseEnv(path.join(directory, 'config.json')),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url
  };
  try {
    await withClient(env, async (client) => {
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

test('audits a verified Etherscan contract without exposing API keys', async () => {
  const address = '0x1111111111111111111111111111111111111111';
  const source = 'pragma solidity ^0.8.0;\ncontract MockToken { uint256 public value; }';
  const etherscan = await startMockEtherscan(() => etherscanPayload(source));
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = {
    ...baseEnv(path.join(tempDir(), 'config.json')),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url,
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  };
  try {
    await withClient(env, async (client) => {
      const result = await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address } });
      const data = toolJson(result);
      assert.equal(data.target.chainId, 1);
      assert.equal(data.target.address, address);
      assert.equal(data.target.contractName, 'MockToken');
      assert.equal(data.target.files, 1);
      assert.equal(data.target.proxy, false);
      assert.deepEqual(data.summary, { high: 1, medium: 0, low: 0 });
      assert.equal(data.report, undefined);
      assert.equal(data.pdf, null);
      assert.equal(etherscan.requests[0].chainid, '1');
      assert.equal(etherscan.requests[0].address, address);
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
  const env = {
    ...baseEnv(path.join(tempDir(), 'config.json')),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url,
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  };
  try {
    await withClient(env, async (client) => {
      const result = await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address } });
      const data = toolJson(result);
      assert.equal(data.target.files, 2);
      assert.match(provider.requests[0].body, /\/\/ File: contracts\/A\.sol/);
      assert.match(provider.requests[0].body, /\/\/ File: contracts\/B\.sol/);
    });
  } finally {
    await provider.close();
    await etherscan.close();
  }
});

test('resolves Etherscan proxy implementations', async () => {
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
  const env = {
    ...baseEnv(path.join(tempDir(), 'config.json')),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url,
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  };
  try {
    await withClient(env, async (client) => {
      const result = await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address: proxyAddress } });
      const data = toolJson(result);
      assert.equal(data.target.proxy, true);
      assert.equal(data.target.implementation, implementationAddress);
      assert.equal(data.target.contractName, 'Implementation');
      assert.equal(etherscan.requests.length, 2);
      assert.match(provider.requests[0].body, /contract Implementation/);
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
  const configPath = path.join(tempDir(), 'config.json');
  const env = {
    ...baseEnv(configPath),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url,
    ETHERSCAN_API_KEY: 'test-etherscan-key',
    ETHERSCAN_BASE_URL: etherscan.url
  };
  try {
    await withClient(env, async (client) => {
      const result = await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address } });
      assert.match(toolError(result), /not verified/);
      assert.equal(provider.requests.length, 0);
    });

    const missingKeyEnv = {
      ...env,
      ETHERSCAN_API_KEY: ''
    };
    await withClient(missingKeyEnv, async (client) => {
      const result = await client.callTool({ name: 'audit_contract', arguments: { chainId: 1, address } });
      assert.match(toolError(result), /ETHERSCAN_API_KEY/);
    });
    assert.equal(etherscan.requests.length, 1);
  } finally {
    await provider.close();
    await etherscan.close();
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
  const env = {
    ...baseEnv(path.join(directory, 'config.json')),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url
  };
  try {
    await withClient(env, async (client) => {
      let result = await client.callTool({ name: 'audit_project', arguments: { path: directory } });
      const data = toolJson(result);
      assert.equal(data.project.files, 2);
      assert.equal(data.project.contractCount, 2);
      assert.ok(data.project.contracts.includes('ProjectToken'));
      assert.ok(data.project.contracts.includes('ProjectBase'));
      assert.ok(!data.project.contracts.includes('Ignored'));
      assert.ok(['flattened', 'bundle'].includes(data.project.auditMode));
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

test('enforces configured project roots without calling the provider', async () => {
  const directory = tempDir();
  writeFile(directory, 'contracts/A.sol', 'pragma solidity ^0.8.0;\ncontract RootTest {}');
  const provider = await startMockProvider(() => JSON.stringify(REPORT));
  const env = {
    ...baseEnv(path.join(directory, 'config.json')),
    OPENROUTER_API_KEY: 'test-only-key',
    OPENROUTER_MODEL: 'test/model',
    OPENROUTER_BASE_URL: provider.url,
    KRITISI_ALLOWED_ROOTS: path.join(os.tmpdir(), 'another-root')
  };
  try {
    await withClient(env, async (client) => {
      const result = await client.callTool({ name: 'audit_project', arguments: { path: directory } });
      assert.match(toolError(result), /outside KRITISI_ALLOWED_ROOTS/);
      assert.equal(provider.requests.length, 0);
    });
  } finally {
    await provider.close();
  }
});
