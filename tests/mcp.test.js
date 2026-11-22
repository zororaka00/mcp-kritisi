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
  assert.match(execFileSync(process.execPath, [SERVER_PATH, '--help'], { encoding: 'utf8' }), /security_audit/);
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
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), ['merge_imports', 'natspec_document', 'security_audit', 'show_config']);
    const result = await client.callTool({ name: 'show_config', arguments: {} });
    const config = toolJson(result);
    assert.equal(config.configPath, configPath);
    assert.equal(config.libraryVersion, require('kritisi/package.json').version);
    assert.match(config.libraryPath, /node_modules[\\/]kritisi[\\/]package\.json$/);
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
      assert.equal(fs.readFileSync(pdfPath).subarray(0, 5).toString(), '%PDF-');

      result = await client.callTool({ name: 'security_audit', arguments: { path: filePath, outputPdf: pdfPath } });
      assert.match(toolError(result), /already exists/);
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
