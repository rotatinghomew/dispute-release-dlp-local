import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { startServer } from '../src/server.js';

const folder = new URL('../samples/', import.meta.url);
const readJson = async name => JSON.parse(await readFile(new URL(name, folder), 'utf8'));

async function withServer(fn) {
  const documents = await readJson('dispute-documents.json');
  const cases = await readJson('mediator-cases.json');
  const classificationNotices = await readJson('classification-notices.json');
  const receiverNotices = await readJson('receiver-notices.json');
  const { server, store } = await startServer({
    port: 0,
    store: new (await import('../src/store.js')).Store({
      seed: { documents, cases, classificationNotices, receiverNotices },
    }),
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function call(base, path, options = {}) {
  const response = await fetch(base + path, {
    method: options.method ?? 'GET',
    headers: {
      'x-actor': options.actor ?? 'reviewer',
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

test('HTTP 演练：预览、审核、建包、暂存、开放、签收查询', async () => {
  await withServer(async ({ base }) => {
    const list = await call(base, '/api/cases');
    assert.equal(list.status, 200);
    assert.equal(list.payload.cases.length, 2);

    const detail = await call(base, '/api/cases/FEE-1');
    assert.equal(detail.status, 200);
    assert.ok(detail.payload.currentCandidate.omissions.length > 0);

    const acceptance = await call(base, '/api/cases/FEE-1/acceptance', {
      method: 'POST', body: { note: '同意范围缩减', actor: 'MED-4' },
    });
    assert.equal(acceptance.status, 201);

    const review = await call(base, '/api/cases/FEE-1/reviews', { method: 'POST', body: {} });
    assert.equal(review.status, 201);

    const early = await call(base, `/api/reviews/${review.payload.review.id}/approve`, {
      method: 'POST', body: { acknowledgedWarnings: [] },
    });
    assert.equal(early.status, 409);

    const approved = await call(base, `/api/reviews/${review.payload.review.id}/approve`, {
      method: 'POST',
      body: { acknowledgedWarnings: ['NEWER_VERSION_AVAILABLE', 'METADATA_REDACTED'] },
    });
    assert.equal(approved.status, 200);

    const built = await call(base, '/api/packets', {
      method: 'POST', body: { caseId: 'FEE-1', reviewId: review.payload.review.id },
    });
    assert.equal(built.status, 201);
    const packetId = built.payload.packet.id;
    const envelopeId = built.payload.envelope.id;

    const submitted = await call(base, `/api/packets/${packetId}/submit`, { method: 'POST', body: {} });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.payload.envelope.status, 'submitted');

    const tmp = await call(base, `/api/envelopes/${envelopeId}/notices`, {
      method: 'POST', body: { status: 'tmp-received', at: '2026-01-02T00:00:00Z' },
    });
    assert.equal(tmp.status, 200);
    assert.equal(tmp.payload.receipt, null);
    assert.equal(tmp.payload.envelope.status, 'tmp_received');

    const opened = await call(base, `/api/envelopes/${envelopeId}/notices`, {
      method: 'POST', body: { status: 'opened', at: '2026-01-02T01:00:00Z' },
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.payload.receipt.status, 'opened');
    const receiptId = opened.payload.receipt.receiptId;

    const receipt = await call(base, `/api/receipts/${receiptId}`);
    assert.equal(receipt.status, 200);
    const serialized = JSON.stringify(receipt.payload.receipt);
    assert.equal(serialized.includes('SIM-PRIVATE-7'), false);
    assert.equal(serialized.includes('报价更正，依据工作人员复核'), false);
    assert.equal(receipt.payload.receipt.completeness.complete, false);

    const unknown = await call(base, '/api/receipts/RCPT-9999');
    assert.equal(unknown.status, 404);
  });
});

test('HTTP 演练：暂存后分类更正阻止开放，且需核对状态不能自动开放', async () => {
  await withServer(async ({ base }) => {
    await call(base, '/api/cases/FEE-1/acceptance', { method: 'POST', body: { actor: 'MED-4' } });
    const review = await call(base, '/api/cases/FEE-1/reviews', { method: 'POST', body: {} });
    await call(base, `/api/reviews/${review.payload.review.id}/approve`, {
      method: 'POST',
      body: { acknowledgedWarnings: ['NEWER_VERSION_AVAILABLE', 'METADATA_REDACTED'] },
    });
    const built = await call(base, '/api/packets', {
      method: 'POST', body: { caseId: 'FEE-1', reviewId: review.payload.review.id },
    });
    const packetId = built.payload.packet.id;
    const envelopeId = built.payload.envelope.id;
    await call(base, `/api/packets/${packetId}/submit`, { method: 'POST', body: {} });
    await call(base, `/api/envelopes/${envelopeId}/notices`, {
      method: 'POST', body: { status: 'tmp-received' },
    });

    const unknown = await call(base, `/api/envelopes/${envelopeId}/notices`, {
      method: 'POST', body: { status: 'unknown', note: '说不清' },
    });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.payload.envelope.guard.needsRecheck, true);

    const openWhileUnknown = await call(base, `/api/envelopes/${envelopeId}/notices`, {
      method: 'POST', body: { status: 'opened' },
    });
    assert.equal(openWhileUnknown.status, 409);
    assert.equal(openWhileUnknown.payload.error.code, 'DELIVERY_BLOCKED');

    const fix = await call(base, '/api/classifications', {
      method: 'POST',
      body: { notice: { notice: 'CL-4', document: 'D-1', version: 1, supersedes: 'CL-1', classes: { fee: 'hold' } } },
    });
    assert.equal(fix.status, 201);
    const envelope = await call(base, `/api/envelopes/${envelopeId}`);
    assert.equal(envelope.payload.envelope.status, 'delivery_blocked');

    const reopened = await call(base, `/api/envelopes/${envelopeId}/notices`, {
      method: 'POST', body: { status: 'opened' },
    });
    assert.equal(reopened.status, 409);
  });
});

test('HTTP 静态资源只提供 public 目录内容', async () => {
  await withServer(async ({ base }) => {
    const index = await fetch(base + '/');
    assert.equal(index.status, 200);
    assert.match(await index.text(), /争议材料外送演练台/);
    const traversal = await fetch(base + '/..%2Fsrc%2Fserver.js');
    assert.notEqual(traversal.status, 200);
  });
});

test('HTTP 拒绝非 JSON 请求体与未知状态', async () => {
  await withServer(async ({ base }) => {
    const text = await fetch(base + '/api/cases/FEE-1/acceptance', {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x',
    });
    assert.equal(text.status, 415);
    const badStatus = await call(base, '/api/envelopes/ENV-404/notices', {
      method: 'POST', body: { status: 'opened' },
    });
    assert.equal(badStatus.status, 404);
  });
});

test('HTTP 收件方预览与审核员视角分离，预览不含暂扣原文', async () => {
  await withServer(async ({ base }) => {
    const preview = await call(base, '/api/cases/FEE-1/preview');
    assert.equal(preview.status, 200);
    const serialized = JSON.stringify(preview.payload.preview);
    assert.equal(serialized.includes('报价更正，依据工作人员复核'), false);
    assert.equal(serialized.includes('SIM-PRIVATE-7'), false);
    assert.equal(preview.payload.preview.completeness.complete, false);

    const detail = await call(base, '/api/cases/FEE-1');
    assert.ok(detail.payload.receiverHistory.length > 0);
    // 来源中的 ENV-11/ME-1 是收件台暂存，ME-2 说不清是否开放；两者都不是签收。
    assert.equal(detail.payload.receiverHistory[0].status, 'unknown');
    assert.equal(detail.payload.receiverHistory[0].external, true);
    assert.match(detail.payload.receiverHistory[0].interpretation, /需核对/);
    assert.equal(
      detail.payload.receiverHistory[0].notices.some(notice => notice.status === 'opened'),
      false,
    );
  });
});

test('HTTP 待核对包可人工核对，但核对不产生签收', async () => {
  await withServer(async ({ base }) => {
    await call(base, '/api/cases/FEE-1/acceptance', { method: 'POST', body: { actor: 'MED-4' } });
    const review = await call(base, '/api/cases/FEE-1/reviews', { method: 'POST', body: {} });
    await call(base, `/api/reviews/${review.payload.review.id}/approve`, {
      method: 'POST', body: { acknowledgedWarnings: ['NEWER_VERSION_AVAILABLE', 'METADATA_REDACTED'] },
    });
    const built = await call(base, '/api/packets', {
      method: 'POST', body: { caseId: 'FEE-1', reviewId: review.payload.review.id },
    });
    const envelopeId = built.payload.envelope.id;
    await call(base, `/api/packets/${built.payload.packet.id}/submit`, { method: 'POST', body: {} });
    await call(base, `/api/envelopes/${envelopeId}/notices`, {
      method: 'POST', body: { status: 'unknown', note: '凭条模糊' },
    });
    const recheck = await call(base, `/api/envelopes/${envelopeId}/recheck`, {
      method: 'POST', body: { note: '与收件台核对' },
    });
    assert.equal(recheck.status, 200);
    assert.equal(recheck.payload.rechecked, true);
    assert.equal(recheck.payload.envelope.status, 'tmp_received');
    assert.equal(recheck.payload.envelope.receipts.length, 0);
  });
});
