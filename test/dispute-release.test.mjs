import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Store } from '../src/store.js';
import { resolveClassifications } from '../src/classifications.js';
import { maskPartText, createScrubber, extractSensitiveTokens } from '../src/masking.js';
import { buildCandidate, canonicalJson } from '../src/packet.js';

const folder = new URL('../samples/', import.meta.url);
const readJson = async name => JSON.parse(await readFile(new URL(name, folder), 'utf8'));

async function seed() {
  const [documents, cases, classificationNotices, receiverNotices] = await Promise.all([
    readJson('dispute-documents.json'),
    readJson('mediator-cases.json'),
    readJson('classification-notices.json'),
    readJson('receiver-notices.json'),
  ]);
  return { documents, cases, classificationNotices, receiverNotices };
}

let clockValue = 0;
function makeStore(data, { advance = 1 } = {}) {
  clockValue = 0;
  return new Store({
    seed: structuredClone(data),
    clock: () => {
      clockValue += advance;
      return new Date(Date.UTC(2026, 0, 1, 0, 0, clockValue)).toISOString();
    },
  });
}

function expectCode(fn, code) {
  assert.throws(fn, error => {
    assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}: ${error.message}`);
    return true;
  });
}

// ---------- 分类记录 ----------

test('分类通知按替代链生效：CL-3 取代 CL-2，D-2 v1 的 explanation 暂扣', async () => {
  const data = await seed();
  const resolved = resolveClassifications(data.classificationNotices, data.documents);
  const d2 = resolved.get('D-2@1');
  assert.deepEqual(d2.classes, { explanation: 'hold' });
  assert.deepEqual(d2.applied, ['CL-2', 'CL-3']);
  const d1 = resolved.get('D-1@1');
  assert.deepEqual(d1.classes, { fee: 'visible', contact: 'mask', unconfirmed: 'hold' });
});

test('分类记录不能指向不存在的版本，也不能替代另一材料版本的记录', async () => {
  const data = await seed();
  assert.throws(
    () => resolveClassifications([
      ...data.classificationNotices,
      { notice: 'CL-X', document: 'D-9', version: 1, classes: { fee: 'visible' } },
    ], data.documents),
    /不存在的材料/,
  );
  assert.throws(
    () => resolveClassifications([
      ...data.classificationNotices,
      { notice: 'CL-Y', document: 'D-1', version: 1, supersedes: 'CL-2', classes: { fee: 'visible' } },
    ], data.documents),
    /不能替代/,
  );
});

test('同一版本两条互不替代且字段冲突的记录导致确定失败，而不是任选其一', async () => {
  const data = await seed();
  assert.throws(
    () => resolveClassifications([
      ...data.classificationNotices,
      { notice: 'CL-Z', document: 'D-2', version: 1, classes: { explanation: 'visible' } },
    ], data.documents),
    /冲突定级/,
  );
});

// ---------- 遮蔽 ----------

test('脱敏保留可读结构，无可识别结构则整段替换', () => {
  assert.equal(maskPartText('联络副号 SIM-PRIVATE-7').text.includes('SIM-PRIVATE-7'), false);
  assert.equal(maskPartText('SIM-PRIVATE-7').text, '[已按分类记录脱敏]');
  assert.equal(maskPartText('plain words').text, '[已按分类记录脱敏]');
});

test('清洗器同时处理暂扣原文与跨案标识', () => {
  const scrubber = createScrubber({
    protectedTokens: [{ text: '隐藏说明：报价依据', level: 'hold' }],
    otherCaseTokens: ['SIM-OTHER-99'],
  });
  const result = scrubber.scrub('摘要写了 隐藏说明：报价依据，还夹带 SIM-OTHER-99');
  assert.equal(result.text.includes('隐藏说明：报价依据'), false);
  assert.equal(result.text.includes('SIM-OTHER-99'), false);
});

test('敏感标识提取用于跨案内容检查', () => {
  const tokens = extractSensitiveTokens('联系 a.b@example.test 或 SIM-PRIVATE-7');
  assert.ok(tokens.some(token => token.includes('@')));
  assert.ok(tokens.some(token => token.includes('SIM-PRIVATE-7')));
});

// ---------- 候选包 ----------

test('FEE-1 当前范围不完整：D-2 v1 的必需片段被暂扣，且 D-1 摘要中的联络标识被脱敏', async () => {
  const store = makeStore(await seed());
  const candidate = store.candidateFor('FEE-1');
  assert.equal(candidate.completeness.status, 'incomplete');
  assert.equal(candidate.completeness.deliveredRequired, 1);
  assert.equal(candidate.completeness.withheldRequired, 1);
  assert.equal(candidate.canApprove, false);
  assert.equal(candidate.blockers[0].code, 'SCOPE_ACCEPTANCE_REQUIRED');

  const flat = canonicalJson({ content: candidate.content, attachments: candidate.attachments });
  assert.equal(flat.includes('SIM-PRIVATE-7'), false);
  assert.equal(flat.includes('SIM-RESTRICTED-NOTE'), false);
  assert.equal(flat.includes('报价更正，依据工作人员复核'), false);
  assert.ok(flat.includes('二次价格确认'));

  const omission = candidate.omissions.find(o => o.partId === 'v1' && o.documentId === 'D-2');
  assert.equal(omission.reason, 'withheld-by-classification');
  assert.deepEqual(omission.basis.notices, ['CL-2', 'CL-3']);
  assert.equal(omission.required, true);
});

test('标题、摘要、页眉、引用标题中的暂扣原文按同样口径清洗', async () => {
  const data = await seed();
  data.documents[0].name = '东侧费用单（附 SIM-RESTRICTED-NOTE）';
  data.documents[0].summary = '二次价格确认，联络副号 SIM-PRIVATE-7';
  data.documents[0].headers = { 'X-Contact': 'SIM-PRIVATE-7', 'X-Note': 'SIM-RESTRICTED-NOTE' };
  data.documents[0].citations = [
    { title: '依据 SIM-RESTRICTED-NOTE', note: { excerpt: '报价更正，依据工作人员复核' } },
  ];
  const candidate = buildCandidate({
    caseRecord: data.cases[0],
    documents: data.documents,
    classifications: resolveClassifications(data.classificationNotices, data.documents),
    now: '2026-01-01T00:00:00.000Z',
  });
  const flat = canonicalJson(candidate.content);
  for (const secret of ['SIM-PRIVATE-7', 'SIM-RESTRICTED-NOTE', '报价更正，依据工作人员复核']) {
    assert.equal(flat.includes(secret), false, `正文不得包含 ${secret}`);
  }
  assert.ok(candidate.metadataRedactions.length >= 3);
});

test('附件名由材料编号生成，不采用来源标题', async () => {
  const data = await seed();
  data.documents[0].name = 'SIM-PRIVATE-7 明细';
  const store = makeStore(data);
  const candidate = store.candidateFor('FEE-1');
  for (const attachment of candidate.attachments) {
    assert.match(attachment.filename, /^[A-Za-z0-9_-]+-v\d+\.json$/);
  }
});

test('可见片段中若夹带暂扣原文，整段暂扣而不是原样外送', async () => {
  const data = await seed();
  data.documents[0].visible.push({
    partId: 'v3', kind: 'fee', text: '备注 SIM-RESTRICTED-NOTE',
  });
  const candidate = buildCandidate({
    caseRecord: data.cases[0],
    documents: data.documents,
    classifications: resolveClassifications(data.classificationNotices, data.documents),
    now: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(canonicalJson(candidate.content).includes('SIM-RESTRICTED-NOTE'), false);
  const omission = candidate.omissions.find(o => o.partId === 'v3');
  assert.equal(omission.reason, 'contains-withheld-content');
});

test('其他案件内容不会被夹带到本案', async () => {
  const data = await seed();
  data.documents.find(doc => doc.id === 'D-1').summary = '参见另一受理费用单：另一笔合成费用';
  const store = makeStore(data);
  const candidate = store.candidateFor('FEE-1');
  const flat = canonicalJson(candidate.content);
  assert.equal(flat.includes('另一笔合成费用'), false);
});

test('不同案例不能借用不属于其案件的材料', async () => {
  const data = await seed();
  data.cases = [{
    id: 'FEE-1', party: 'MED-4', purpose: '金额解释',
    required: [['D-3', 1, 'v0'], ['D-1', 1, 'v1']],
  }];
  const candidate = buildCandidate({
    caseRecord: data.cases[0],
    documents: data.documents,
    classifications: resolveClassifications(data.classificationNotices, data.documents),
    now: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(candidate.requiredChecklist.find(item => item.documentId === 'D-3').reason, 'other-case-document');
  assert.equal(canonicalJson(candidate.content).includes('另一笔合成费用'), false);
});

test('案件必需版本不存在或未纳入范围时给出缺失缘由且不能建包', async () => {
  const data = await seed();
  data.cases[0].required.push(['D-2', 9, 'v1']);
  const candidate = buildCandidate({
    caseRecord: data.cases[0],
    documents: data.documents,
    classifications: resolveClassifications(data.classificationNotices, data.documents),
    now: '2026-01-01T00:00:00.000Z',
  });
  const item = candidate.requiredChecklist.find(entry => entry.version === 9);
  assert.equal(item.status, 'missing');
  assert.equal(item.reason, 'document-version-not-found');
  assert.equal(candidate.completeness.complete, false);
  assert.equal(candidate.canApprove, false);
  assert.ok(candidate.missingDocuments.some(entry => entry.version === 9));

  expectCode(() => buildCandidate({
    caseRecord: data.cases[0],
    documents: data.documents,
    classifications: resolveClassifications(data.classificationNotices, data.documents),
    selected: [{ documentId: 'D-1', version: 1 }],
    now: '2026-01-01T00:00:00.000Z',
  }), 'REQUIRED_VERSION_NOT_SELECTED');
});

// ---------- 范围缩减 ----------

test('范围缩减必须得到调解方针对同一范围、用途与收件方的明确接受', async () => {
  const store = makeStore(await seed());
  const review = store.createReview('FEE-1');
  expectCode(() => store.approveReview(review.id), 'SCOPE_NOT_APPROVABLE');

  // 针对另一用途或其他收件方的接受不算数。
  const otherPurpose = store.recordAcceptance('FEE-1', { actor: 'MED-OTHER', note: '错用途' });
  assert.ok(otherPurpose.id);

  const acceptance = store.recordAcceptance('FEE-1', { actor: 'MED-4', note: '同意仅按剩余片段核对' });
  assert.deepEqual(acceptance.omissionKeys, ['D-2@1#v1']);
  const refreshed = store.candidateFor('FEE-1');
  assert.equal(refreshed.scopeReduction.accepted, true);
  assert.equal(refreshed.scopeReduction.acceptanceId, acceptance.id);
});

test('接受另一版本的范围不会让当前范围蒙混通过', async () => {
  const store = makeStore(await seed());
  const acceptance = store.recordAcceptance('FEE-1', {
    actor: 'MED-4',
    selected: [{ documentId: 'D-1', version: 1 }, { documentId: 'D-2', version: 1 }],
    note: '接受 D-2 v1 缺失',
  });
  assert.ok(acceptance.id);
  // 改案到 D-2 v2：缺失项仍是 explanation@v1，但 scopeHash 随版本与来源指纹变化，
  // 原有接受不能自动套用到新范围。
  store.changeCase('FEE-1', {
    required: [['D-1', 1, 'v1'], ['D-2', 2, 'v1']],
    selected: [{ documentId: 'D-1', version: 1 }, { documentId: 'D-2', version: 2 }],
  }, { actor: 'court' });
  const candidate = store.candidateFor('FEE-1');
  assert.equal(candidate.scopeReduction.accepted, false);
  assert.equal(candidate.scopeReduction.required, true);
});

test('完整范围不需要也不产生范围缩减接受', async () => {
  const data = await seed();
  data.classificationNotices.push({
    notice: 'CL-T', document: 'D-3', version: 1, classes: { fee: 'visible' },
  });
  const store = makeStore(data);
  const candidate = store.candidateFor('FEE-2');
  assert.equal(candidate.completeness.complete, true);
  assert.equal(candidate.canApprove, true);
  expectCode(() => store.recordAcceptance('FEE-2', { actor: 'MED-4' }), 'SCOPE_NOT_REDUCED');
});

test('没有分类记录的材料默认暂扣，不当作可披露', async () => {
  const store = makeStore(await seed());
  const candidate = store.candidateFor('FEE-2');
  assert.equal(candidate.completeness.complete, false);
  assert.equal(candidate.requiredChecklist[0].status, 'held');
  assert.equal(candidate.requiredChecklist[0].reason, 'unclassified');
});

// ---------- 审核与建包 ----------

test('警告未确认时不能批准；确认后可批准且包标为不完整', async () => {
  const store = makeStore(await seed());
  const acceptance = store.recordAcceptance('FEE-1', { actor: 'MED-4' });
  assert.ok(acceptance.id);
  const review = store.createReview('FEE-1');
  expectCode(() => store.approveReview(review.id), 'WARNINGS_NOT_ACKNOWLEDGED');
  store.approveReview(review.id, { acknowledgedWarnings: ['NEWER_VERSION_AVAILABLE', 'METADATA_REDACTED'] });

  const { packet, envelope } = store.createPacket('FEE-1', { reviewId: review.id });
  assert.equal(packet.completeness.status, 'incomplete');
  assert.ok(packet.content.completeness.declarations[0].includes('不完整'));
  assert.ok(packet.scopeReduction.accepted);
  assert.equal(envelope.status, 'built');
  assert.equal(packet.content.scopeReduction.accepted, true);
});

test('建包后材料变化会让批准失效，不能借旧批准送件', async () => {
  const store = makeStore(await seed());
  store.recordAcceptance('FEE-1', { actor: 'MED-4' });
  const review = store.createReview('FEE-1');
  store.approveReview(review.id, { acknowledgedWarnings: ['NEWER_VERSION_AVAILABLE', 'METADATA_REDACTED'] });

  const doc = store.documents.find(item => item.id === 'D-1');
  doc.visible[0].text = '追加项目结算 130.00 元';
  expectCode(() => store.createPacket('FEE-1', { reviewId: review.id }), 'APPROVAL_STALE');
  assert.equal(store.reviews.get(review.id).status, 'invalidated');
});

test('审核员视图能看到遮蔽依据和缺失缘由', async () => {
  const store = makeStore(await seed());
  const view = store.caseReviewView('FEE-1');
  const document = view.currentCandidate.documents.find(item => item.documentId === 'D-2');
  assert.equal(document.layers.visible[0].disclosure, 'withheld');
  assert.equal(document.layers.visible[0].text, null);
  assert.deepEqual(document.layers.visible[0].basis.notices, ['CL-2', 'CL-3']);
  const checklist = view.currentCandidate.requiredChecklist.find(item => item.partId === 'v1' && item.documentId === 'D-2');
  assert.equal(checklist.status, 'held');
  assert.equal(checklist.reason, 'withheld-by-classification');
});

// ---------- 收件台状态机 ----------

async function packetReady(store, { caseId = 'FEE-1' } = {}) {
  if (caseId === 'FEE-1') store.recordAcceptance(caseId, { actor: 'MED-4' });
  const review = store.createReview(caseId);
  store.approveReview(review.id, {
    acknowledgedWarnings: ['NEWER_VERSION_AVAILABLE', 'METADATA_REDACTED'],
  });
  const { packet, envelope } = store.createPacket(caseId, { reviewId: review.id });
  store.submitPacket(packet.id);
  return { packet, envelope };
}

test('暂存不等于签收；开放后才生成回执', async () => {
  const store = makeStore(await seed());
  const { packet, envelope } = await packetReady(store);
  const tmp = store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'tmp-received', at: '2026-01-02T00:00:00Z',
  });
  assert.equal(tmp.envelope.status, 'tmp_received');
  assert.equal(store.receipts.size, 0);
  assert.equal(tmp.envelope.receipts.length, 0);
  assert.equal(store.packetById(packet.id).envelopeId, envelope.id);

  const opened = store.ingestReceiverNotice({
    id: 'ME-2', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  });
  assert.equal(opened.envelope.status, 'opened');
  const receipt = opened.receipt;
  assert.equal(receipt.status, 'opened');
  assert.equal(receipt.envelopeId, envelope.id);
  assert.equal(receipt.completeness.status, 'incomplete');
  assert.equal(receipt.versions.length, 2);
  const flat = canonicalJson(receipt.delivered);
  assert.equal(flat.includes('SIM-PRIVATE-7'), false);
  assert.equal(flat.includes('报价更正，依据工作人员复核'), false);
});

test('收件台 unknown 状态保留待核对，不能自动重新送出同一包', async () => {
  const store = makeStore(await seed());
  const { packet, envelope } = await packetReady(store);
  store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'tmp-received', at: '2026-01-02T00:00:00Z',
  });
  store.ingestReceiverNotice({
    id: 'ME-2', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'unknown', at: '2026-01-02T02:00:00Z',
  });
  const view = store.presentEnvelope(store.envelopeById(envelope.id));
  assert.equal(view.status, 'unknown');
  assert.equal(view.guard.blocked, true);
  assert.equal(view.guard.needsRecheck, true);
  expectCode(() => store.submitPacket(packet.id), 'ENVELOPE_NOT_DRAFT');
  expectCode(() => store.ingestReceiverNotice({
    id: 'ME-3', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T03:00:00Z',
  }), 'DELIVERY_BLOCKED');
  assert.equal(store.receipts.size, 0);
  assert.equal(store.envelopeById(envelope.id).status, 'unknown');
});

test('暂存之后到达的分类更正使包在开放前被阻止', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'tmp-received', at: '2026-01-02T00:00:00Z',
  });
  // 来源更正：D-1 的 fee 也改为 hold，原批准的包不再可用。
  store.addClassificationNotice({
    notice: 'CL-4', document: 'D-1', version: 1, supersedes: 'CL-1', classes: { fee: 'hold' },
  });
  assert.equal(store.envelopeById(envelope.id).status, 'delivery_blocked');
  expectCode(() => store.ingestReceiverNotice({
    id: 'ME-2', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  }), 'DELIVERY_BLOCKED');
  assert.equal(store.receipts.size, 0);

  const candidate = store.candidateFor('FEE-1');
  assert.equal(candidate.requiredChecklist.every(item => item.status !== 'delivered'), true);
});

test('账单替换在暂存后到达，同样阻止开放', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'tmp-received', at: '2026-01-02T00:00:00Z',
  });
  const replacement = structuredClone(store.documents.find(doc => doc.id === 'D-1'));
  replacement.visible[0].text = '追加项目结算 150.00 元';
  store.replaceDocument(replacement, { actor: 'billing', reason: '账单替换' });
  assert.equal(store.envelopeById(envelope.id).status, 'delivery_blocked');
});

test('案件的收件方改案在开放前阻止原包', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'tmp-received', at: '2026-01-02T00:00:00Z',
  });
  store.changeCase('FEE-1', { party: 'MED-9' }, { actor: 'court' });
  assert.equal(store.envelopeById(envelope.id).status, 'delivery_blocked');
  expectCode(() => store.ingestReceiverNotice({
    id: 'ME-2', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  }), 'DELIVERY_BLOCKED');
});

test('已开放的包保留实际交付版本，新判断只建立退件/补件关联', async () => {
  const store = makeStore(await seed());
  const { packet, envelope } = await packetReady(store);
  store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'tmp-received', at: '2026-01-02T00:00:00Z',
  });
  const opened = store.ingestReceiverNotice({
    id: 'ME-2', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  });
  const receiptId = opened.receipt.receiptId;
  const deliveredHash = opened.envelope.deliveredSnapshot.contentHash;

  const replacement = structuredClone(store.documents.find(doc => doc.id === 'D-1'));
  replacement.visible[0].text = '追加项目结算 150.00 元';
  const result = store.replaceDocument(replacement, { actor: 'billing', reason: '账单替换' });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].action, 'follow-up');

  const after = store.envelopeById(envelope.id);
  assert.equal(after.status, 'opened');
  assert.equal(after.deliveredSnapshot.contentHash, deliveredHash);
  assert.equal(after.followUps.length, 1);
  assert.equal(after.followUps[0].receiptId, receiptId);
  assert.ok(after.followUps[0].current.changes.includes('content-changed'));

  // 收件方按签收号核对到的仍是实际交付版本。
  const receipt = store.receiptView(receiptId);
  assert.equal(receipt.contentHash, deliveredHash);
  assert.equal(receipt.delivered.body.documents[0].title, '东侧费用单');
});

test('开放通知与暂存通知乱序到达时仍按开放处理，暂存不回退状态', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  store.ingestReceiverNotice({
    id: 'ME-2', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  });
  const late = store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'tmp-received', at: '2026-01-02T00:00:00Z',
  });
  assert.equal(late.envelope.status, 'opened');
  assert.equal(store.receipts.size, 1);
});

test('通知的案号或收件方与包不一致时拒绝', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  expectCode(() => store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-2', party: 'MED-4', status: 'tmp-received', at: '2026-01-02T00:00:00Z',
  }), 'NOTICE_CASE_MISMATCH');
  expectCode(() => store.ingestReceiverNotice({
    id: 'ME-2', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-9', status: 'tmp-received', at: '2026-01-02T00:00:00Z',
  }), 'NOTICE_PARTY_MISMATCH');
});

test('收件方查询不暴露暂扣内容；审核员可见遮蔽依据', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  const opened = store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  });
  const receipt = store.receiptView(opened.receipt.receiptId);
  const flat = canonicalJson(receipt);
  assert.equal(flat.includes('报价更正，依据工作人员复核'), false);
  assert.equal(flat.includes('SIM-RESTRICTED-NOTE'), false);
  assert.equal(flat.includes('basis'), false);

  const reviewView = store.caseReviewView('FEE-1');
  const flatReview = canonicalJson(reviewView);
  assert.equal(flatReview.includes('报价更正，依据工作人员复核'), false);
  assert.ok(flatReview.includes('withheld-by-classification'));
});

test('回执编号唯一，且重复通知不会重复签收', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  const notice = {
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  };
  const first = store.ingestReceiverNotice(notice);
  const second = store.ingestReceiverNotice(notice);
  assert.equal(second.duplicate, true);
  assert.equal(store.receipts.size, 1);
  assert.equal(second.receipt?.receiptId ?? first.receipt.receiptId, [...store.receipts.keys()][0]);
});

test('审核批准只适用于当时的收件方与用途', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  store.changeCase('FEE-1', { purpose: '其他用途' }, { actor: 'court' });
  expectCode(() => store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  }), 'DELIVERY_BLOCKED');
});

test('待核对状态必须显式核对，核对后不会自动开放', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'tmp-received', at: '2026-01-02T00:00:00Z',
  });
  store.ingestReceiverNotice({
    id: 'ME-2', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'unknown', at: '2026-01-02T01:00:00Z',
  });
  assert.equal(store.receipts.size, 0);
  assert.equal(store.envelopeById(envelope.id).status, 'unknown');
  expectCode(() => store.recheckEnvelope('ENV-NOT-THERE'), 'ENVELOPE_NOT_FOUND');

  const rechecked = store.recheckEnvelope(envelope.id, { actor: 'reviewer', note: '与收件台电话核对' });
  assert.equal(rechecked.rechecked, true);
  assert.equal(rechecked.envelope.status, 'tmp_received');
  assert.equal(store.receipts.size, 0, '核对本身不生成签收');
  expectCode(() => store.recheckEnvelope(envelope.id), 'ENVELOPE_NOT_UNKNOWN');
});

test('待核对期间发现材料已变化，核对会转为明确阻止', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'unknown', at: '2026-01-02T01:00:00Z',
  });
  const replacement = structuredClone(store.documents.find(doc => doc.id === 'D-1'));
  replacement.visible[0].text = '追加项目结算 160.00 元';
  store.replaceDocument(replacement, { actor: 'billing', reason: '账单替换' });
  assert.equal(store.envelopeById(envelope.id).status, 'delivery_blocked');
  expectCode(() => store.recheckEnvelope(envelope.id), 'ENVELOPE_NOT_UNKNOWN');
});

test('已开放包在无实际变化时不会凭空生成退件关联', async () => {
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  const opened = store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  });
  const result = store.applyNewJudgement(envelope.id, { reason: 'classification-change' });
  assert.equal(result.action, 'no-change');
  assert.equal(store.envelopeById(envelope.id).followUps, undefined);
  assert.equal(store.receiptView(opened.receipt.receiptId).contentHash, opened.receipt.contentHash);
});

test('建包必须绑定属于该案件且已批准的审核', async () => {
  const store = makeStore(await seed());
  expectCode(() => store.createPacket('FEE-1'), 'REVIEW_REQUIRED');
  store.recordAcceptance('FEE-1', { actor: 'MED-4' });
  const review = store.createReview('FEE-1');
  expectCode(() => store.createPacket('FEE-1', { reviewId: review.id }), 'REVIEW_NOT_APPROVED');
  expectCode(() => store.createPacket('FEE-2', { reviewId: review.id }), 'REVIEW_CASE_MISMATCH');
});

test('审核批准时不存在的包版本不会从新版本自动替换', async () => {
  const store = makeStore(await seed());
  store.addClassificationNotice({
    notice: 'CL-N', document: 'D-2', version: 2, classes: { explanation: 'visible' },
  });
  const candidate = store.candidateFor('FEE-1');
  assert.deepEqual(candidate.selected.map(item => `${item.documentId}@${item.version}`), ['D-1@1', 'D-2@1']);
  assert.ok(candidate.warnings.some(warning => warning.code === 'NEWER_VERSION_AVAILABLE'));
});

test('回执与包导出的附件哈希和正文一致', async () => {
  const store = makeStore(await seed());
  const { packet, envelope } = await packetReady(store);
  const exported = store.exportPacket(packet.id);
  const opened = store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  });
  assert.equal(opened.receipt.contentHash, exported.contentHash);
  assert.equal(opened.receipt.scopeHash, exported.scopeHash);
  assert.deepEqual(
    opened.receipt.delivered.attachments.map(item => item.sha256),
    exported.attachments.map(item => item.sha256),
  );
  assert.equal(canonicalJson(store.exportReceipt(opened.receipt.receiptId)),
    canonicalJson(opened.receipt));
});

test('泄漏自检会在序列化结果含受限原文时中止建包', async () => {
  const { assertNoHeldText } = await import('../src/packet.js');
  expectCode(() => assertNoHeldText({ body: { note: '含 SIM-RESTRICTED-NOTE' } }, ['SIM-RESTRICTED-NOTE']), 'LEAK_DETECTED');
  assert.equal(assertNoHeldText({ body: { note: '干净内容' } }, ['SIM-RESTRICTED-NOTE']), true);
});

test('候选包把暂扣原文列为仅供服务端自检的保护词', async () => {
  const store = makeStore(await seed());
  const candidate = store.candidateFor('FEE-1');
  assert.ok(candidate.forbiddenTokens.includes('SIM-RESTRICTED-NOTE'));
  assert.ok(candidate.forbiddenTokens.includes('报价更正，依据工作人员复核'));
  // 审核员视图与收件方预览都不能包含该字段本身。
  const reviewView = store.caseReviewView('FEE-1');
  assert.equal(canonicalJson(reviewView).includes('forbiddenTokens'), false);
  const preview = store.deliveryPreview('FEE-1');
  assert.equal(canonicalJson(preview).includes('forbiddenTokens'), false);
});

test('必需片段按字段脱敏但保留实质内容时，标为完整并声明脱敏', async () => {
  const data = await seed();
  data.classificationNotices.push({
    notice: 'CL-M', document: 'D-2', version: 1, supersedes: 'CL-3', classes: { explanation: 'mask' },
  });
  data.documents.find(doc => doc.id === 'D-2' && doc.version === 1).visible[0].text =
    '报价更正，复核人联络 SIM-REVIEW-3';
  const store = makeStore(data);
  const candidate = store.candidateFor('FEE-1');
  assert.equal(candidate.completeness.complete, true);
  assert.equal(candidate.completeness.maskedRequired, 1);
  assert.ok(candidate.completeness.declarations[0].includes('脱敏'));
  assert.equal(candidate.scopeReduction.required, false);
  assert.equal(candidate.canApprove, true);
});

test('必需片段脱敏后只剩占位符，不能算完整交付', async () => {
  const data = await seed();
  data.classificationNotices.push({
    notice: 'CL-M', document: 'D-2', version: 1, supersedes: 'CL-3', classes: { explanation: 'mask' },
  });
  data.documents.find(doc => doc.id === 'D-2' && doc.version === 1).visible[0].text = 'ABC-XYZ-123';
  const store = makeStore(data);
  const candidate = store.candidateFor('FEE-1');
  assert.equal(candidate.completeness.complete, false);
  assert.deepEqual(candidate.omissionKeys, ['D-2@1#v1']);
  assert.equal(candidate.canApprove, false);
});

test('建包后分类更正会让草稿包（未送件）不再可送', async () => {
  const store = makeStore(await seed());
  store.recordAcceptance('FEE-1', { actor: 'MED-4' });
  const review = store.createReview('FEE-1');
  store.approveReview(review.id, { acknowledgedWarnings: ['NEWER_VERSION_AVAILABLE', 'METADATA_REDACTED'] });
  const { packet, envelope } = store.createPacket('FEE-1', { reviewId: review.id });
  store.addClassificationNotice({
    notice: 'CL-4', document: 'D-2', version: 1, supersedes: 'CL-3', classes: { explanation: 'visible' },
  });
  assert.equal(store.envelopeById(envelope.id).status, 'delivery_blocked');
  expectCode(() => store.submitPacket(packet.id), 'DELIVERY_BLOCKED');
});

test('未选版本的片段不会被从选中版本的标题/摘要夹带', async () => {
  const data = await seed();
  const d2v2 = data.documents.find(doc => doc.id === 'D-2' && doc.version === 2);
  const d2v1 = data.documents.find(doc => doc.id === 'D-2' && doc.version === 1);
  d2v1.summary = `改价说明 ${d2v2.visible[0].text}`;
  const candidate = buildCandidate({
    caseRecord: data.cases[0],
    documents: data.documents,
    classifications: resolveClassifications(data.classificationNotices, data.documents),
    selected: [{ documentId: 'D-1', version: 1 }, { documentId: 'D-2', version: 1 }],
    now: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(canonicalJson(candidate.content).includes('依据二次签收'), false);
});

test('重复的片段编号跨内容层会拒绝构建，避免依据不清', async () => {
  const data = await seed();
  data.documents[0].machine.push({ partId: 'v1', kind: 'fee', text: '重复编号' });
  expectCode(() => buildCandidate({
    caseRecord: data.cases[0],
    documents: data.documents,
    classifications: resolveClassifications(data.classificationNotices, data.documents),
    now: '2026-01-01T00:00:00.000Z',
  }), 'INVALID_DOCUMENT');
});

test('案件 required 格式错误会拒绝', async () => {
  const data = await seed();
  data.cases[0].required = [['D-1', 'x', 'v1']];
  expectCode(() => buildCandidate({
    caseRecord: data.cases[0],
    documents: data.documents,
    classifications: resolveClassifications(data.classificationNotices, data.documents),
    now: '2026-01-01T00:00:00.000Z',
  }), 'INVALID_CASE');
});

test('改案不能清空必需片段，也不能留下不覆盖必需版本的旧范围', async () => {
  const store = makeStore(await seed());
  expectCode(() => store.changeCase('FEE-1', { required: [] }), 'INVALID_CASE');
  store.changeCase('FEE-1', {
    required: [['D-1', 1, 'v1'], ['D-2', 2, 'v1']],
  }, { actor: 'court' });
  const candidate = store.candidateFor('FEE-1');
  assert.deepEqual(candidate.selected.map(item => `${item.documentId}@${item.version}`), ['D-1@1', 'D-2@2']);
  assert.equal(candidate.omissions.some(omission => omission.documentId === 'D-2' && omission.version === 1), false);
});

test('显式审核范围必须覆盖案件必需版本', async () => {
  const store = makeStore(await seed());
  expectCode(() => store.createReview('FEE-1', {
    selected: [{ documentId: 'D-1', version: 1 }],
  }), 'REQUIRED_VERSION_NOT_SELECTED');
  const review = store.createReview('FEE-1', {
    selected: [{ documentId: 'D-1', version: 1 }, { documentId: 'D-2', version: 1 }],
  });
  expectCode(() => store.updateReviewScope(review.id, {
    selected: [{ documentId: 'D-1', version: 1 }],
  }), 'REQUIRED_VERSION_NOT_SELECTED');
});

test('收件方可按签收号重算并核对版本与完整程度', async () => {
  const { verifyReceipt } = await import('../src/packet.js');
  const store = makeStore(await seed());
  const { envelope } = await packetReady(store);
  const opened = store.ingestReceiverNotice({
    id: 'ME-1', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'opened', at: '2026-01-02T01:00:00Z',
  });
  const receipt = store.receiptView(opened.receipt.receiptId);
  assert.equal(receipt.verification.ok, true);
  assert.equal(receipt.verification.attachmentChecks.every(check => check.ok), true);

  const tampered = structuredClone(opened.receipt);
  tampered.delivered.body.documents[0].title = '被改过的标题';
  const check = verifyReceipt(tampered);
  assert.equal(check.ok, false);
  assert.equal(check.contentHashMatches, false);
});

test('包未送件时，收件台暂存通知会被拒绝而不是改变状态', async () => {
  const store = makeStore(await seed());
  store.recordAcceptance('FEE-1', { actor: 'MED-4' });
  const review = store.createReview('FEE-1');
  store.approveReview(review.id, { acknowledgedWarnings: ['NEWER_VERSION_AVAILABLE', 'METADATA_REDACTED'] });
  const { envelope } = store.createPacket('FEE-1', { reviewId: review.id });
  expectCode(() => store.ingestReceiverNotice({
    id: 'ME-X', envelope: envelope.id, caseId: 'FEE-1', party: 'MED-4', status: 'tmp-received',
  }), 'ENVELOPE_NOT_SUBMITTED');
  assert.equal(store.envelopeById(envelope.id).status, 'built');
});

test('页眉、引用标题中含其他项目内容时被移除并记录', async () => {
  const data = await seed();
  data.documents[0].headers = { 'X-Other': '另一笔合成费用' };
  data.documents[0].citations = [{ title: '改价说明', detail: { ref: 'SIM-RESTRICTED-NOTE' } }];
  const candidate = buildCandidate({
    caseRecord: data.cases[0],
    documents: data.documents,
    classifications: resolveClassifications(data.classificationNotices, data.documents),
  });
  const flat = canonicalJson(candidate.content);
  assert.equal(flat.includes('另一笔合成费用'), false);
  assert.equal(flat.includes('SIM-RESTRICTED-NOTE'), false);
  assert.ok(candidate.metadataRedactions.some(entry => entry.field === 'citations'));
});

test('选择范围支持数组与字符串形式，仍必须覆盖必需版本', async () => {
  const data = await seed();
  const candidate = buildCandidate({
    caseRecord: data.cases[0],
    documents: data.documents,
    classifications: resolveClassifications(data.classificationNotices, data.documents),
    selected: [['D-1', 1], 'D-2@1'],
  });
  assert.deepEqual(candidate.selected.map(item => `${item.documentId}@${item.version}`), ['D-1@1', 'D-2@1']);
});

test('局部更正只会让受影响的已批准审核失效', async () => {
  const store = makeStore(await seed());
  store.recordAcceptance('FEE-1', { actor: 'MED-4' });
  const review = store.createReview('FEE-1');
  store.approveReview(review.id, { acknowledgedWarnings: ['NEWER_VERSION_AVAILABLE', 'METADATA_REDACTED'] });

  // 增加 FEE-2 的分类记录，不影响 FEE-1 的审核。
  store.addClassificationNotice({
    notice: 'CL-3B', document: 'D-3', version: 1, classes: { fee: 'visible' },
  });
  assert.equal(store.reviews.get(review.id).status, 'approved');

  // 改动 FEE-1 的材料，审核才失效。
  const replacement = structuredClone(store.documents.find(doc => doc.id === 'D-1'));
  replacement.visible[0].text = '追加项目结算 151.00 元';
  store.replaceDocument(replacement, { actor: 'billing' });
  assert.equal(store.reviews.get(review.id).status, 'invalidated');
});

test('分类更正也会让不再匹配的已批准审核失效', async () => {
  const store = makeStore(await seed());
  store.recordAcceptance('FEE-1', { actor: 'MED-4' });
  const review = store.createReview('FEE-1');
  store.approveReview(review.id, { acknowledgedWarnings: ['NEWER_VERSION_AVAILABLE', 'METADATA_REDACTED'] });
  store.addClassificationNotice({
    notice: 'CL-5', document: 'D-1', version: 1, supersedes: 'CL-1',
    classes: { fee: 'visible', contact: 'mask', unconfirmed: 'hold', extra: 'visible' },
  });
  // 新增一个不影响已交付片段的字段定级，不应作废审核。
  assert.equal(store.reviews.get(review.id).status, 'approved');
  store.addClassificationNotice({
    notice: 'CL-6', document: 'D-1', version: 1, supersedes: 'CL-5',
    classes: { fee: 'hold', contact: 'mask', unconfirmed: 'hold', extra: 'visible' },
  });
  assert.equal(store.reviews.get(review.id).status, 'invalidated');
});
