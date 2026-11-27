import test from 'node:test';
import assert from 'node:assert/strict';
import { assignCandidateNames, makeCandidateId } from '../../src/naming.mjs';

function plan() {
  return {
    sourceGroup: 'group_000207',
    category: '漏油',
    targets: [
      {
        targetId: 'model-target-b', targetDescription: '中央观察窗',
        variants: [
          { variantId: 'model-v9', variation: '少量渗油', instruction: '编辑中央观察窗，少量渗油' },
          { variantId: 'model-v1', variation: '向下流淌', instruction: '编辑中央观察窗，油污向下流淌' }
        ]
      },
      { targetId: 'model-target-a', targetDescription: '左侧接头', variants: [{ variantId: 'x', variation: '接头渗油', instruction: '编辑左侧接头，轻微渗油' }] }
    ]
  };
}

test('assignCandidateNames ignores model numbering and assigns deterministic target/v IDs', () => {
  const first = assignCandidateNames(plan());
  const second = assignCandidateNames(plan());
  assert.deepEqual(first, second);
  assert.deepEqual(first.map((candidate) => candidate.outputName), [
    'group_000207_漏油_target01_v01.png',
    'group_000207_漏油_target01_v02.png',
    'group_000207_漏油_target02_v01.png'
  ]);
  assert.equal(first[0].targetDescription, '中央观察窗');
  assert.equal(first[2].targetDescription, '左侧接头');
  assert.equal(new Set(first.map((candidate) => candidate.candidateId)).size, 3);
});

test('makeCandidateId is stable and scoped by source, target and variant', () => {
  const first = makeCandidateId('source-a', 'target01', 'v01');
  assert.equal(first, makeCandidateId('source-a', 'target01', 'v01'));
  assert.notEqual(first, makeCandidateId('source-a', 'target01', 'v02'));
});

test('assignCandidateNames rejects identities that cannot form safe unique names', () => {
  const invalid = plan();
  invalid.category = '..';
  assert.throws(() => assignCandidateNames(invalid), (error) => error.code === 'INVALID_PATH_SEGMENT');
  const tooMany = plan();
  tooMany.targets = Array.from({ length: 100 }, (_, index) => ({ targetDescription: `位置${index}`, variants: [{ variation: '变化', instruction: `指令${index}` }] }));
  assert.throws(() => assignCandidateNames(tooMany), (error) => error.code === 'INVALID_TARGET_NUMBER');
});
