import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as z from 'zod/v4';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.mjs';
import { createProcessManager } from './process-manager.mjs';
import { safeError } from './errors.mjs';

function toolResult(result) {
  const structuredContent = result ?? {};
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
}

function toolError(error) {
  const safe = safeError(error);
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: safe }) }],
    structuredContent: { error: safe }
  };
}

async function execute(callback) {
  try { return toolResult(await callback()); } catch (error) { return toolError(error); }
}

export function createImageFlowMcpServer({ manager }) {
  const server = new McpServer({ name: 'image-flow', version: '0.1.0' }, { maxToolInputElements: 20 });
  const batchIdSchema = { batch_id: z.string().min(1).max(120) };
  server.registerTool('run', {
    title: '启动完整原图集批次',
    description: '校验本地输入和输出，启动独立后台 Worker，并立即返回 batch_id。真实配置会调用外部模型；只有操作者明确启动真实批次时才使用。',
    inputSchema: { source_dir: z.string().min(1), output_parent_dir: z.string().min(1) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, async ({ source_dir, output_parent_dir }) => execute(() => manager.run({ sourceDir: source_dir, outputParentDir: output_parent_dir })));

  server.registerTool('status', {
    title: '查询批次技术状态',
    description: '查询指定批次，或不传 batch_id 列出当前活动批次。只读取本地状态，不调用模型，不统计人工通过率或分歧。',
    inputSchema: { batch_id: z.string().min(1).max(120).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }, async ({ batch_id }) => execute(() => manager.status({ batchId: batch_id })));

  server.registerTool('resume', {
    title: '恢复未完成批次',
    description: '根据持久化状态恢复停止、崩溃或电脑重启后的批次，不重复已完成分类，不重置技术重试次数。',
    inputSchema: batchIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, async ({ batch_id }) => execute(() => manager.resume({ batchId: batch_id })));

  server.registerTool('stop', {
    title: '优雅停止批次',
    description: '停止发起新的规划、生图和审查请求；在途请求完成必要收尾后退出。不删除图片或状态，不强制终止在途请求。',
    inputSchema: batchIdSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  }, async ({ batch_id }) => execute(() => manager.stop({ batchId: batch_id })));
  return server;
}

export async function startMcpServer() {
  const config = await loadConfig();
  const manager = createProcessManager({ config, env: process.env });
  const server = createImageFlowMcpServer({ manager });
  await server.connect(new StdioServerTransport());
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  startMcpServer().catch((error) => {
    console.error(JSON.stringify({ error: safeError(error) }));
    process.exitCode = 1;
  });
}
