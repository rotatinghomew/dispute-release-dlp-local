#!/usr/bin/env node
/**
 * 本机演练：预览 → 范围接受 → 审核 → 建包 → 送件 → 暂存 → 开放 → 签收核对。
 * 只使用合成样本；不联网，不写入样本文件。
 *
 * 用法：npm run demo
 */
import { createStoreFromSeed } from '../src/seed.js';

const store = await createStoreFromSeed(new URL('../samples/', import.meta.url));
let receiptNumber = null;

function line(title) {
  console.log(`\n── ${title} ${'─'.repeat(Math.max(2, 60 - title.length))}`);
}

line('案件当前可送内容');
for (const record of store.cases) {
  const candidate = store.candidateFor(record.id);
  console.log(`${record.id} → ${record.party}／${record.purpose}`);
  console.log(`  完整程度：${candidate.completeness.status}（必需 ${candidate.completeness.deliveredRequired}/${candidate.completeness.requiredTotal} 原样）`);
  for (const item of candidate.requiredChecklist) {
    console.log(`  - ${item.documentId}@v${item.version}#${item.partId}：${item.status}（${item.reason}）`);
  }
  for (const blocker of candidate.blockers) console.log(`  阻止：${blocker.code} ${blocker.message}`);
}

line('调解方接受 FEE-1 的范围缩减');
const acceptance = store.recordAcceptance('FEE-1', {
  actor: 'MED-4',
  note: '同意仅按未暂扣片段核对金额解释',
});
console.log(`接受编号 ${acceptance.id}；缺失项 ${acceptance.omissionKeys.join('、')}`);

line('建立审核并批准');
const review = store.createReview('FEE-1', { actor: 'reviewer-1', note: '演练审核' });
const candidate = store.candidateFor('FEE-1');
console.log(`审核 ${review.id}，哈希 ${candidate.contentHash.slice(0, 16)}…`);
console.log(`提示：${candidate.warnings.map(w => w.code).join('、') || '无'}`);
store.approveReview(review.id, {
  actor: 'reviewer-1',
  acknowledgedWarnings: candidate.warnings.map(w => w.code),
});
console.log(`批准：${review.status}`);

line('建包并送件');
const { packet, envelope } = store.createPacket('FEE-1', { reviewId: review.id, actor: 'reviewer-1' });
store.submitPacket(packet.id, { actor: 'reviewer-1' });
console.log(`包 ${packet.id}／封套 ${envelope.id}`);
console.log(`完整程度：${packet.completeness.status}；收件方范围接受：${packet.scopeReduction.accepted}`);

line('收件台：到件暂存');
store.ingestReceiverNotice({
  id: 'ME-DEMO-1',
  envelope: envelope.id,
  caseId: 'FEE-1',
  party: 'MED-4',
  status: 'tmp-received',
  at: '2026-11-28T10:00:00Z',
});
console.log(`状态 ${store.envelopeById(envelope.id).status}；签收号数量 ${store.envelopeById(envelope.id).receipts.length}`);
console.log('暂存不产生签收，也不是已向调解员开放。');

line('收件台：确认实际向调解员开放');
const opened = store.ingestReceiverNotice({
  id: 'ME-DEMO-2',
  envelope: envelope.id,
  caseId: 'FEE-1',
  party: 'MED-4',
  status: 'opened',
  at: '2026-11-28T10:05:00Z',
});
receiptNumber = opened.receipt.receiptId;
console.log(`签收号 ${receiptNumber}；版本 ${opened.receipt.versions.join('、')}`);

line('收件方按签收号核对');
const receipt = store.receiptView(receiptNumber);
for (const doc of receipt.delivered.body.documents) {
  console.log(`- ${doc.documentId}@v${doc.version} ${doc.title}（原样 ${doc.disclosure.visibleParts}／脱敏 ${doc.disclosure.maskedParts}／暂扣 ${doc.disclosure.withheldParts}）`);
}
console.log(`完整程度：${receipt.completeness.status}；缺失项 ${receipt.completeness.withheldRequired}`);
console.log('正文与附件均不含暂扣原文与联络标识。');

line('暂存之后到达分类更正：已开放包保留实际交付版本');
store.addClassificationNotice({
  notice: 'CL-DEMO',
  document: 'D-2',
  version: 1,
  supersedes: 'CL-3',
  classes: { explanation: 'visible' },
});
const after = store.envelopeById(envelope.id);
console.log(`包状态：${after.status}（不回退）`);
console.log(`实际交付哈希仍为：${after.deliveredSnapshot.contentHash.slice(0, 16)}…`);
console.log(`关联退件/补件：${after.followUps?.map(f => `${f.id}（${f.current.changes.join('、')}）`).join('；') || '无变化'}`);
console.log(`同一签收号核对到的仍是当时版本：${store.receiptView(receiptNumber).contentHash === after.deliveredSnapshot.contentHash}`);

line('完成');
console.log('审计动作：', store.audit.map(entry => entry.action).join(' → '));
