import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createImageFlowMcpServer } from '../../src/mcp-server.mjs';
import { FlowError } from '../../src/errors.mjs';

async function connectedClient(t, manager) {
  const server = createImageFlowMcpServer({ manager });
  const client = new Client({ name: 'image-flow-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

test('MCP exposes exactly run, status, resume and stop with structured batch results', async (t) => {
  const calls = [];
  const manager = {
    run: async (input) => { calls.push(['run', input]); return { batch_id: 'batch-test', status: 'running', output_dir: 'F:\\output\\Image_source', provider_mode: 'fake' }; },
    status: async (input) => { calls.push(['status', input]); return { batch_id: input.batch_id ?? null, status: 'running', candidates: { pending: 1 } }; },
    resume: async (input) => { calls.push(['resume', input]); return { batch_id: input.batchId, status: 'running' }; },
    stop: async (input) => { calls.push(['stop', input]); return { batch_id: input.batchId, status: 'stopping' }; }
  };
  const client = await connectedClient(t, manager);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), ['resume', 'run', 'status', 'stop']);
  const run = await client.callTool({ name: 'run', arguments: { source_dir: 'F:\\source', output_parent_dir: 'F:\\output' } });
  assert.equal(run.structuredContent.batch_id, 'batch-test');
  assert.equal(run.structuredContent.provider_mode, 'fake');
  await client.callTool({ name: 'status', arguments: {} });
  await client.callTool({ name: 'resume', arguments: { batch_id: 'batch-test' } });
  await client.callTool({ name: 'stop', arguments: { batch_id: 'batch-test' } });
  assert.deepEqual(calls.map(([name]) => name), ['run', 'status', 'resume', 'stop']);
  assert.equal(calls[0][1].sourceDir, 'F:\\source');
  assert.equal(calls[0][1].outputParentDir, 'F:\\output');
});

test('MCP tool errors are structured and never expose secrets or unknown internal messages', async (t) => {
  const manager = {
    run: async () => { throw new FlowError('API_KEY_REQUIRED', 'Required environment keys are missing'); },
    status: async () => { throw new Error('failed with secret-value'); },
    resume: async () => ({}),
    stop: async () => ({})
  };
  const client = await connectedClient(t, manager);
  const missing = await client.callTool({ name: 'run', arguments: { source_dir: 'F:\\source', output_parent_dir: 'F:\\output' } });
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent.error.code, 'API_KEY_REQUIRED');
  const internal = await client.callTool({ name: 'status', arguments: {} });
  assert.equal(internal.isError, true);
  assert.ok(!JSON.stringify(internal).includes('secret-value'));
  assert.equal(internal.structuredContent.error.code, 'INTERNAL_ERROR');
});
