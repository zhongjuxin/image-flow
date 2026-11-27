import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fail } from './errors.mjs';
import { collectPlanningWarnings } from './planning-warnings.mjs';

function inline(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/[\r\n]+/g, ' ').replace(/([#*`[\]])/g, '\\$1');
}

function fenceFor(text) {
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

function marker(batchId) {
  return `<!-- image-flow-batch:${batchId} -->`;
}

export function renderPromptsMarkdown({ batchName, batchId, candidates, noTargetSources = [], planningLimits = {} }) {
  const lines = [marker(batchId), '', `# ${inline(batchName)}`, ''];
  const planningWarnings = collectPlanningWarnings(candidates, planningLimits);
  const sourceWarnings = new Map(planningWarnings.sources.map((warning) => [warning.sourceKey, warning]));
  const targetWarnings = new Map(planningWarnings.targets.map((warning) => [`${warning.sourceKey}\n${warning.targetId}`, warning]));
  const sources = new Map();
  const sorted = [...candidates].sort((left, right) => left.sourceGroup.localeCompare(right.sourceGroup) || left.category.localeCompare(right.category) || left.targetSeq - right.targetSeq || left.variantSeq - right.variantSeq);
  for (const candidate of sorted) {
    const sourceKey = `${candidate.sourceGroup}\n${candidate.category}`;
    if (!sources.has(sourceKey)) sources.set(sourceKey, new Map());
    const targets = sources.get(sourceKey);
    const targetKey = `${candidate.targetId}\n${candidate.targetDescription}`;
    if (!targets.has(targetKey)) targets.set(targetKey, []);
    targets.get(targetKey).push(candidate);
  }
  for (const [sourceKey, targets] of sources) {
    const [sourceGroup, category] = sourceKey.split('\n');
    lines.push(`## ${inline(sourceGroup)} / ${inline(category)}`, '');
    const firstCandidate = [...targets.values()][0][0];
    const sourceWarning = sourceWarnings.get(firstCandidate.sourceKey);
    if (sourceWarning) lines.push(`> **规划超限提醒**：实际 ${sourceWarning.targetCount} 个 target，配置上限 ${sourceWarning.maxTargetsPerSource} 个；全部候选仍保留并执行。`, '');
    for (const [targetKey, variants] of targets) {
      const [targetId, description] = targetKey.split('\n');
      lines.push(`### ${inline(targetId)}：${inline(description)}`, '');
      const targetWarning = targetWarnings.get(`${firstCandidate.sourceKey}\n${targetId}`);
      if (targetWarning) lines.push(`> **规划超限提醒**：实际 ${targetWarning.variantCount} 个 v，配置上限 ${targetWarning.maxVariantsPerTarget} 个；全部候选仍保留并执行。`, '');
      for (const candidate of variants) {
        const fence = fenceFor(candidate.instruction);
        lines.push(`#### ${inline(candidate.variantId)}：${inline(candidate.variation)}`, '', `${fence}text`, candidate.instruction, fence, '');
      }
    }
  }
  if (noTargetSources.length) {
    lines.push('## 未生成：没有可辨的方孔锁目标', '');
    for (const source of noTargetSources) lines.push('- ' + inline(source.sourceGroup) + ' / ' + inline(source.category));
    lines.push('');
  }
  return `${lines.join('\n').replace(/\n{4,}/g, '\n\n\n')}\n`;
}

async function writeTemporaryFile(directory, prefix, content) {
  const temporaryPath = path.join(directory, `.${prefix}.${randomUUID()}.tmp`);
  const handle = await open(temporaryPath, 'wx');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  return temporaryPath;
}

export async function writePromptsMarkdown({ outputDir, batchName, batchId, candidates, noTargetSources = [], planningLimits = {} }) {
  const finalPath = path.join(outputDir, 'prompts.md');
  const ownership = marker(batchId);
  const content = renderPromptsMarkdown({ batchName, batchId, candidates, noTargetSources, planningLimits });
  let current = null;
  try { current = await readFile(finalPath, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    let handle;
    try { handle = await open(finalPath, 'wx'); }
    catch (createError) {
      if (createError.code === 'EEXIST') fail('OUTPUT_NAME_CONFLICT', 'prompts.md was created by another batch');
      throw createError;
    }
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    return;
  }
  if (!current.startsWith(ownership)) fail('OUTPUT_NAME_CONFLICT', 'prompts.md already exists and is not owned by this batch');
  const temporaryPath = await writeTemporaryFile(outputDir, 'prompts.md', content);
  try {
    if (!(await readFile(finalPath, 'utf8')).startsWith(ownership)) fail('OUTPUT_NAME_CONFLICT');
    await rename(temporaryPath, finalPath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

export async function syncPlanningArtifacts({ state, runtimeDir, outputDir, batchName, planningLimits = {} }) {
  const batch = state.getBatch();
  const candidates = state.listCandidates();
  const sources = new Map(state.listSources().map((source) => [source.sourceKey, source]));
  const contexts = new Map([...sources.keys()].map((sourceKey) => [sourceKey, state.getPlanContext(sourceKey)]));
  const rows = candidates.map((candidate) => ({
    batch_id: batch.batchId,
    source_group: candidate.sourceGroup,
    category: candidate.category,
    source_sha256: sources.get(candidate.sourceKey)?.sourceSha256,
    subject: contexts.get(candidate.sourceKey)?.subject ?? null,
    preserves: contexts.get(candidate.sourceKey)?.preserves ?? [],
    target_id: candidate.targetId,
    target_description: candidate.targetDescription,
    variant_id: candidate.variantId,
    variation: candidate.variation,
    instruction: candidate.instruction,
    output_name: candidate.outputName
  }));
  const content = rows.length ? `${rows.map((row) => JSON.stringify(row)).join('\n')}\n` : '';
  const temporaryPath = await writeTemporaryFile(runtimeDir, 'plan.jsonl', content);
  await rename(temporaryPath, path.join(runtimeDir, 'plan.jsonl'));
  await writePromptsMarkdown({ outputDir, batchName, batchId: batch.batchId, candidates, noTargetSources: [...sources.values()].filter((source) => source.planStatus === 'planning_no_target'), planningLimits });
}
