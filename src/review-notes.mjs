import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fail } from './errors.mjs';
import { safeJoin } from './paths.mjs';
import { ensureOutputStructure } from './publication.mjs';

const EXPLANATIONS = {
  INSTRUCTION_NOT_EXECUTED: '未确认目标缺陷指令已执行，需要人工判断',
  DEFECT_TOO_SUBTLE: '有局部变化但较轻微，需要人工判断缺陷是否成立',
  BORDERLINE: '位置或变化存在，但模型无法可靠判断，需要人工复核',
  UNCERTAIN: '模型无法可靠判断，需要人工复核',
  NOT_VISIBLE: '目标区域无法可靠看清，需要人工复核',
  CATEGORY_MISMATCH: '生成结果与人工指定的缺陷类别明显不符',
  CONFIRMED_NO_DEFECT: '目标区域清晰可辨，确认未生成要求的缺陷',
  VARIANT_MISMATCH: '缺陷程度、范围或形态与该变体明显不符',
  SUBJECT_CHANGED: '主体或非目标结构发生明显改变',
  TEXT_CHANGED: '非目标文字被错误修改',
  ARTIFACTS: '存在明显伪影、乱码或局部损坏',
  EXTRA_OBJECTS: '出现目标之外的多余物体'
};

function inline(value) {
  return String(value).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]).replace(/[\\|`\[\]*]/g, '\\$&');
}

function marker(batchId) {
  return `<!-- image-flow-review-notes:${batchId} -->`;
}

function explanation(candidate) {
  if (candidate.reviewOutcome === 'technical_failure') return `审图技术失败（${candidate.reviewReasonCode ?? 'UNKNOWN'}），未形成有效质量结论，需要人工复核`;
  if (candidate.reviewReasonCode === 'WRONG_TARGET') return '缺陷出现在明显错误的物理部位。要求位置：' + (candidate.targetDescription || '未记录') + '；审图观察位置：' + (candidate.reviewObservedLocation || '未记录');
  return EXPLANATIONS[candidate.reviewReasonCode] ?? EXPLANATIONS.UNCERTAIN;
}

export function renderReviewNotes({ batchId, route, category, candidates, reviewModel }) {
  const title = route === 'ai_fail' ? 'AI 明确不通过' : '人工复核';
  const lines = [
    marker(batchId), '',
    `# ${title}：${inline(category)}`, '',
    `审图模型：${inline(reviewModel)}`, '',
    '本文件由本地结构化审图记录生成。简短说明解释原因码；错位条目中的观察位置来自审图结构化结果，仍需人工核对。', '',
    '| 图片 | target / v | 变化 | 原因码 | 简短说明 |',
    '| --- | --- | --- | --- | --- |'
  ];
  for (const candidate of candidates) {
    lines.push(`| ${inline(candidate.outputName)} | ${inline(candidate.targetId)} / ${inline(candidate.variantId)} | ${inline(candidate.variation)} | ${inline(candidate.reviewReasonCode ?? 'UNKNOWN')} | ${inline(explanation(candidate))} |`);
  }
  return `${lines.join('\n')}\n`;
}

async function writeOwnedNotes({ filePath, batchId, content }) {
  let current = null;
  try { current = await readFile(filePath, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (current === content) return;
  const ownership = marker(batchId);
  if (current !== null && !current.startsWith(ownership)) fail('OUTPUT_NAME_CONFLICT', 'Review notes already exist and are not owned by this batch');
  if (current === null) {
    const handle = await open(filePath, 'wx');
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    return;
  }
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, 'wx');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    if (current !== null && !(await readFile(filePath, 'utf8')).startsWith(ownership)) fail('OUTPUT_NAME_CONFLICT');
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

export async function syncReviewNotes({ state, outputDir, reviewModel }) {
  const batch = state.getBatch();
  const groups = new Map();
  for (const candidate of state.listCandidates()) {
    if (candidate.state !== 'classified' || !candidate.finalRelativePath) continue;
    const normalized = candidate.finalRelativePath.replaceAll('\\', '/');
    const route = normalized.startsWith('ai_fail/') ? 'ai_fail' : normalized.startsWith('human_review/human_pass/') ? 'human_review/human_pass' : null;
    if (!route) continue;
    const key = `${route}\n${candidate.category}`;
    if (!groups.has(key)) groups.set(key, []);
    const reviewObservedLocation = candidate.reviewReasonCode === 'WRONG_TARGET' ? state.getReviewLocation(candidate.candidateId) : null;
    groups.get(key).push({ ...candidate, reviewObservedLocation });
  }
  for (const [key, candidates] of groups) {
    const [route, category] = key.split('\n');
    await ensureOutputStructure(outputDir, [category]);
    const filePath = safeJoin(outputDir, ...route.split('/'), category, '_ai-review.md');
    const content = renderReviewNotes({ batchId: batch.batchId, route, category, candidates, reviewModel });
    await writeOwnedNotes({ filePath, batchId: batch.batchId, content });
  }
}
