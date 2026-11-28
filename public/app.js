const state = {
  cases: [],
  caseId: null,
  detail: null,
  review: null,
  selectedReceipt: null,
};

const $ = selector => document.querySelector(selector);
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
};

async function api(path, options = {}) {
  const headers = { 'x-actor': options.actor ?? 'reviewer' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(path, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    const message = payload?.error?.message ?? `请求失败（${response.status}）`;
    const suffix = payload?.error?.details ? `\n${JSON.stringify(payload.error.details, null, 2)}` : '';
    const error = new Error(message + suffix);
    error.code = payload?.error?.code;
    throw error;
  }
  return payload;
}

function toast(message, kind = '') {
  const node = $('#toast');
  node.textContent = message;
  node.className = `toast ${kind}`.trim();
  node.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add('hidden'), kind === 'bad' ? 9000 : 4500);
}

function badge(text, kind = '') {
  return el('span', { class: `badge ${kind}`.trim(), text });
}

function kv(key, value) {
  return el('div', { class: 'kv' },
    el('div', { class: 'k', text: key }),
    el('div', { class: 'v', text: value ?? '—' }));
}

function completenessBadge(completeness) {
  if (!completeness) return badge('未知', 'warn');
  if (completeness.complete) return badge('完整', 'good');
  return badge(`不完整：必需片段 ${completeness.deliveredRequired}/${completeness.requiredTotal} 原样交付`, 'bad');
}

// ---------- 案件列表 ----------

async function loadCases() {
  const data = await api('/api/cases');
  state.cases = data.cases;
  const list = $('#case-list');
  list.replaceChildren(...state.cases.map(item =>
    el('li', {},
      el('button', {
        class: item.id === state.caseId ? 'active' : '',
        type: 'button',
        onclick: () => selectCase(item.id),
      },
        el('strong', { text: item.id }),
        el('span', { class: 'meta', text: `${item.party} · ${item.purpose}` }),
        el('span', { class: 'meta', text: `必需 ${item.deliveredRequired}/${item.requiredTotal} · ${item.completeness === 'complete' ? '完整' : '不完整'}` }),
      ))));
  if (!state.caseId && state.cases[0]) await selectCase(state.cases[0].id);
}

async function selectCase(caseId) {
  state.caseId = caseId;
  state.review = null;
  await refreshCase();
  await loadCases();
}

async function refreshCase() {
  if (!state.caseId) return;
  const detail = await api(`/api/cases/${encodeURIComponent(state.caseId)}`);
  state.detail = detail;
  renderCase(detail);
}

// ---------- 案件视图 ----------

function renderCase(detail) {
  $('#case-empty').classList.add('hidden');
  $('#case-detail').classList.remove('hidden');
  const candidate = detail.currentCandidate;
  $('#case-title').textContent = `${detail.case.id} · ${detail.case.party} · ${detail.case.purpose}`;

  $('#case-badges').replaceChildren(
    completenessBadge(candidate.completeness),
    badge(candidate.scopeReduction.accepted ? '调解方已接受范围缩减' : '未接受范围缩减',
      candidate.scopeReduction.accepted ? 'good' : 'warn'),
    badge(candidate.canApprove ? '可批准' : '禁止批准', candidate.canApprove ? 'good' : 'bad'),
  );

  $('#case-summary').replaceChildren(
    kv('本次范围', candidate.selected.map(item => `${item.documentId}@v${item.version}`).join('、') || '—'),
    kv('要求片段', candidate.requiredChecklist.length + ' 个'),
    kv('缺失/暂扣片段', candidate.reductions.length + ' 个'),
    kv('范围哈希', candidate.scopeHash.slice(0, 12)),
    kv('内容哈希', candidate.contentHash.slice(0, 12)),
  );

  const alerts = [];
  if (candidate.blockers.length > 0) {
    for (const blocker of candidate.blockers) {
      alerts.push(el('div', { class: 'notice bad' },
        el('strong', { text: blocker.code }),
        el('div', { text: blocker.message })));
    }
  }
  if (candidate.scopeReduction.accepted) {
    alerts.push(el('div', { class: 'notice good' },
      el('div', { text: `调解方 ${candidate.scopeReduction.acceptedBy} 已接受该范围缩减（${candidate.scopeReduction.acceptanceId}）。` })));
  }
  for (const warning of candidate.warnings) {
    alerts.push(el('div', { class: 'notice warn' }, el('div', { text: warning.message })));
  }
  $('#case-alerts').replaceChildren(...alerts);

  renderChecklist(candidate);
  renderDocuments(candidate);
  renderRecipientPreview(candidate);
  renderPackets(detail);
  renderReviewStatus();
}

function renderChecklist(candidate) {
  const rows = candidate.requiredChecklist.map(item => {
    const cls = item.status === 'delivered' ? 'good' : item.status === 'masked' ? 'warn' : 'bad';
    return el('tr', {},
      el('td', { text: `${item.documentId}@v${item.version}` }),
      el('td', { class: 'mono', text: item.partId }),
      el('td', {}, badge(item.status, cls)),
      el('td', { text: item.reason }),
      el('td', { class: 'mono', text: (item.basis?.notices ?? []).join(', ') || '—' }),
    );
  });
  $('#checklist').replaceChildren(
    el('table', {},
      el('thead', {}, el('tr', {},
        el('th', { text: '材料' }), el('th', { text: '片段' }),
        el('th', { text: '状态' }), el('th', { text: '缘由' }), el('th', { text: '分类依据' }))),
      el('tbody', {}, rows)));
}

function renderDocuments(candidate) {
  const docs = candidate.documents.map(doc => {
    const parts = [];
    for (const [layer, list] of Object.entries(doc.layers)) {
      for (const part of list) {
        const cls = part.disclosure === 'visible' ? 'visible' : part.disclosure === 'masked' ? 'masked' : 'hold';
        const body = part.disclosure === 'withheld'
          ? el('div', { class: 'withheld', text: '已暂扣：此片段不会出现在收件方视图、附件或回执中。' })
          : el('div', { class: part.disclosure === 'masked' ? 'masked-text' : '', text: part.text });
        parts.push(el('div', { class: `part ${cls}` },
          el('div', { class: 'layer', text: `${layer === 'machine' ? '机器读取层' : '可见层'} · ${part.partId} · ${part.kind}${part.required ? ' · 必需' : ''}` }),
          body,
          part.basis
            ? el('div', { class: 'basis', text: `判定 ${part.level}（${part.reason}）；依据 ${(part.basis.notices ?? []).join('、') || '无分类记录（默认暂扣）'}` })
            : null,
        ));
      }
    }
    return el('div', { class: 'doc' },
      el('div', { class: 'doc-head' },
        el('h4', { text: `${doc.documentId} @ v${doc.version} · ${doc.name ?? ''}` }),
        el('div', { class: 'badges' },
          badge(`原样 ${doc.counts.delivered}`, 'good'),
          badge(`脱敏 ${doc.counts.masked}`, 'warn'),
          badge(`暂扣 ${doc.counts.withheld}`, 'bad'))),
      doc.summary ? el('div', { class: 'hint', text: `摘要（清洗后）：${doc.summary}` }) : null,
      doc.newerVersions.length > 0
        ? el('div', { class: 'notice warn', text: `存在较新版本 ${doc.newerVersions.join('、')}；包内仍是 v${doc.version}，换版需重新审核。` })
        : null,
      el('div', { class: 'parts' }, parts));
  });
  $('#document-list').replaceChildren(...docs);
}

function renderRecipientPreview(candidate) {
  const preview = {
    caseId: candidate.caseId,
    recipient: { party: candidate.party, purpose: candidate.purpose },
    completeness: candidate.content.completeness,
    scopeReduction: candidate.content.scopeReduction,
    documents: candidate.content.documents,
    omissions: candidate.content.omissions,
    metadataRedactions: candidate.metadataRedactions,
  };
  $('#recipient-preview').replaceChildren(
    el('pre', { class: 'preview', text: JSON.stringify(preview, null, 2) }),
    el('h3', { text: '附件（仅含可交付片段）' }),
    ...candidate.attachments.map(attachment => el('pre', { class: 'preview', text: JSON.stringify({
      attachmentId: attachment.attachmentId,
      documentId: attachment.documentId,
      version: attachment.version,
      filename: attachment.filename,
      sha256: attachment.sha256,
      layers: attachment.content.layers,
    }, null, 2) })),
  );
}

function renderReceiverHistory(detail) {
  const container = $('#receiver-history');
  if (!container) return;
  const history = detail.receiverHistory ?? [];
  if (history.length === 0) {
    container.replaceChildren(el('p', { class: 'hint', text: '该案件暂无收件台入站记录。' }));
    return;
  }
  container.replaceChildren(
    el('p', { class: 'hint', text: '这些是收件台入站记录。暂存不等于签收；未关联本系统包的记录只作提示。' }),
    el('table', {},
      el('thead', {}, el('tr', {},
        el('th', { text: '收件台编号' }), el('th', { text: '状态' }),
        el('th', { text: '关联' }), el('th', { text: '解释' }))),
      el('tbody', {}, history.map(entry => el('tr', {},
        el('td', { class: 'mono', text: entry.envelope }),
        el('td', { text: entry.status }),
        el('td', { text: entry.linked ? '本系统包' : '外部记录（非本系统签收）' }),
        el('td', { text: entry.interpretation })))))
  );
}

function renderReviewStatus() {
  const container = $('#review-status');
  const latest = state.detail?.reviews?.[0] ?? null;
  if (!state.review && latest) state.review = latest;
  else if (state.review && latest && latest.id === state.review.id) state.review = latest;
  const review = state.review;
  const candidate = state.detail?.currentCandidate;
  if (!review) {
    container.replaceChildren(el('p', { class: 'hint', text: '尚未建立审核草稿。可先建立草稿，再批准并建包。' }));
    return;
  }
  const warnings = review.candidate.warnings.map(warning => warning.code);
  container.replaceChildren(
    el('div', { class: 'grid' },
      kv('审核', review.id),
      kv('状态', review.status),
      kv('范围', review.selected.map(item => `${item.documentId}@v${item.version}`).join('、')),
      kv('批准内容哈希', review.approvedScope?.contentHash?.slice(0, 12) ?? '—')),
    el('div', { class: 'row' },
      el('button', {
        type: 'button',
        disabled: review.status === 'approved' || !candidate?.canApprove,
        onclick: () => approveReview(review.id, warnings),
        text: '确认警告并批准',
      }),
      el('button', {
        type: 'button',
        disabled: review.status !== 'approved',
        onclick: () => buildPacket(review.id),
        text: '按批准建包',
      }),
    ),
  );
}

function renderPackets(detail) {
  const container = $('#packets');
  if (detail.envelopes.length === 0) {
    container.replaceChildren(el('p', { class: 'hint', text: '尚无包。批准后建包。' }));
    return;
  }
  const cards = detail.envelopes.map(envelope => {
    const packet = detail.packets.find(item => item.id === envelope.packetId);
    const timeline = [];
    if (envelope.createdAt) timeline.push(`建包 ${envelope.createdAt}`);
    if (envelope.submittedAt) timeline.push(`送件 ${envelope.submittedAt}`);
    if (envelope.tmpReceivedAt) timeline.push(`收件台暂存 ${envelope.tmpReceivedAt}`);
    if (envelope.unknownAt) timeline.push(`待核对 ${envelope.unknownAt}`);
    if (envelope.blockedAt) timeline.push(`已阻止 ${envelope.blockedAt}`);
    if (envelope.openedAt) timeline.push(`向调解员开放 ${envelope.openedAt}`);

    const actions = [];
    if (envelope.status === 'built') {
      actions.push(el('button', { type: 'button', onclick: () => submitPacket(envelope.packetId), text: '送件' }));
    }
    if (envelope.status === 'tmp_received') {
      actions.push(
        el('button', { type: 'button', onclick: () => notice(envelope.id, 'opened'), text: '收件台确认开放' }),
        el('button', { type: 'button', onclick: () => notice(envelope.id, 'unknown'), text: '报告待核对' }),
      );
    }
    if (envelope.status === 'unknown') {
      actions.push(
        el('button', { type: 'button', onclick: () => recheck(envelope.id), text: '人工核对（不送件）' }),
        el('button', { type: 'button', onclick: () => notice(envelope.id, 'tmp-received'), text: '补记暂存' }),
      );
    }
    if (envelope.status === 'tmp_received' && envelope.rechecks?.length) {
      // 已人工核对，可接收件台再次确认开放。
    }
    if (envelope.status === 'submitted') {
      actions.push(el('button', { type: 'button', onclick: () => notice(envelope.id, 'tmp-received'), text: '模拟收件台暂存' }));
    }

    return el('div', { class: 'packet' },
      el('div', { class: 'doc-head' },
        el('strong', { text: `${envelope.id} · 包 ${envelope.packetId}` }),
        el('div', { class: 'badges' },
          badge(envelope.status, envelope.status === 'opened' ? 'good' : envelope.status === 'delivery_blocked' ? 'bad' : 'warn'),
          packet ? completenessBadge(packet.completeness) : null)),
      el('ul', { class: 'timeline' }, timeline.map(text => el('li', { text }))),
      envelope.blockReason
        ? el('div', { class: 'notice bad', text: `阻止缘由：${JSON.stringify(envelope.blockReason)}` })
        : null,
      envelope.guard?.blocked
        ? el('div', { class: 'notice warn', text: `开放前核对未通过：${envelope.guard.reasons.map(r => r.code).join('、')}` })
        : null,
      envelope.followUps?.length
        ? el('div', { class: 'notice warn', text: `已关联退件/补件：${envelope.followUps.map(f => f.id).join('、')}` })
        : null,
      envelope.receipts?.length
        ? el('div', { class: 'row' }, envelope.receipts.map(id => el('button', {
            type: 'button', onclick: () => showReceipt(id), text: `查看签收 ${id}`,
          })))
        : el('div', { class: 'hint', text: '暂存不产生签收号；只有确认向调解员开放后才生成。' }),
      el('div', { class: 'actions' }, actions.filter(Boolean)),
    );
  });
  container.replaceChildren(...cards);
}

// ---------- 操作 ----------

async function newReview() {
  try {
    const { review } = await api(`/api/cases/${encodeURIComponent(state.caseId)}/reviews`, {
      method: 'POST',
      body: { note: '演练审核' },
    });
    state.review = review;
    renderReviewStatus();
    toast(`已建立审核 ${review.id}`, 'good');
    await refreshCase();
  } catch (error) { toast(error.message, 'bad'); }
}

async function approveReview(reviewId, warnings) {
  try {
    const { review } = await api(`/api/reviews/${reviewId}/approve`, {
      method: 'POST',
      body: { acknowledgedWarnings: warnings },
    });
    state.review = review;
    toast('审核已批准', 'good');
    await refreshCase();
  } catch (error) { toast(error.message, 'bad'); }
}

async function buildPacket(reviewId) {
  try {
    await api('/api/packets', { method: 'POST', body: { caseId: state.caseId, reviewId } });
    toast('已建包，待送件', 'good');
    await refreshCase();
  } catch (error) { toast(error.message, 'bad'); }
}

async function submitPacket(packetId) {
  try {
    await api(`/api/packets/${packetId}/submit`, { method: 'POST', body: {} });
    toast('已送件；等待收件台暂存/开放回执', 'good');
    await refreshCase();
  } catch (error) { toast(error.message, 'bad'); }
}

async function notice(envelopeId, status) {
  try {
    const body = { status, at: new Date().toISOString() };
    if (status === 'unknown') body.note = '收件台未说明是否开放';
    const result = await api(`/api/envelopes/${envelopeId}/notices`, { method: 'POST', body });
    if (result.receipt) {
      state.selectedReceipt = result.receipt.receiptId;
      toast(`已开放，签收号 ${result.receipt.receiptId}`, 'good');
    } else if (result.duplicate) {
      toast('重复通知，未重复签收');
    } else if (status === 'unknown') {
      toast('已记录待核对；不得自动重送同一包', 'bad');
    } else {
      toast('已记录收件台通知');
    }
    await refreshCase();
  } catch (error) { toast(error.message, 'bad'); }
}

async function recheck(envelopeId) {
  try {
    const note = prompt('核对说明（与谁、以何种方式核对）', '与收件台核对到件与开放情况');
    if (note === null) return;
    const result = await api(`/api/envelopes/${envelopeId}/recheck`, {
      method: 'POST', body: { note },
    });
    if (!result.rechecked) {
      toast(`核对未通过：${result.reasons.map(item => item.code).join('、')}`, 'bad');
    } else {
      toast('已核对，状态回到暂存；仍需收件台确认开放后才产生签收', 'good');
    }
    await refreshCase();
  } catch (error) { toast(error.message, 'bad'); }
}

async function acceptScope() {
  try {
    const note = prompt('调解方接受范围缩减的说明', '同意在现有范围内核对');
    if (note === null) return;
    const { acceptance } = await api(`/api/cases/${encodeURIComponent(state.caseId)}/acceptance`, {
      method: 'POST',
      body: { note },
    });
    toast(`已登记接受 ${acceptance.id}`, 'good');
    await refreshCase();
  } catch (error) { toast(error.message, 'bad'); }
}

async function showReceipt(receiptId) {
  try {
    const { receipt } = await api(`/api/receipts/${receiptId}`);
    state.selectedReceipt = receiptId;
    switchTab('recipient');
    $('#receipt-form').elements.id.value = receiptId;
    renderReceipt(receipt);
  } catch (error) { toast(error.message, 'bad'); }
}

function renderReceipt(receipt) {
  const container = $('#receipt-result');
  container.replaceChildren(
    el('div', { class: 'grid' },
      kv('签收号', receipt.receiptId),
      kv('案件', receipt.caseId),
      kv('收件方', `${receipt.party} · ${receipt.purpose}`),
      kv('开放时间', receipt.openedAt),
      kv('完整程度', receipt.completeness.complete ? '完整' : '不完整'),
      kv('版本', receipt.versions.join('、'))),
    receipt.completeness.complete
      ? null
      : el('div', { class: 'notice bad', text: '该签收号对应版本为不完整材料；缺失与暂扣原因见下。' }),
    el('h3', { text: '实际交付正文' }),
    el('pre', { class: 'preview', text: JSON.stringify(receipt.delivered.body, null, 2) }),
    el('h3', { text: '实际交付附件' }),
    ...receipt.delivered.attachments.map(attachment =>
      el('pre', { class: 'preview', text: JSON.stringify(attachment, null, 2) })),
    receipt.verification
      ? el('div', { class: `notice ${receipt.verification.ok ? 'good' : 'bad'}`,
          text: receipt.verification.ok
            ? '已按签收号重算正文与附件指纹：与记录一致。'
            : '指纹核对未通过：内容与记录不一致，请勿按记录版本使用。' })
      : null,
    el('div', { class: 'notice', text: receipt.notice }),
  );
}

async function queryReceipt(event) {
  event.preventDefault();
  const id = new FormData(event.target).get('id').toString().trim();
  try {
    const { receipt } = await api(`/api/receipts/${encodeURIComponent(id)}`);
    renderReceipt(receipt);
  } catch (error) { toast(error.message, 'bad'); }
}

async function submitClassification(event) {
  event.preventDefault();
  const data = new FormData(event.target);
  const classes = {};
  for (const line of String(data.get('classes') ?? '').split('\n')) {
    const [kind, level] = line.split(',').map(value => value.trim());
    if (kind && level) classes[kind] = level;
  }
  const notice = {
    notice: String(data.get('notice')).trim(),
    document: String(data.get('document')).trim(),
    version: Number(data.get('version')),
    classes,
  };
  const supersedes = String(data.get('supersedes') ?? '').trim();
  if (supersedes) notice.supersedes = supersedes;
  try {
    const result = await api('/api/classifications', { method: 'POST', body: { notice } });
    const actions = result.result.results.map(item => `${item.envelope ?? ''}:${item.action}`).join('、');
    toast(`分类更正已提交；${actions || '无受影响包'}`, result.result.results.some(item => item.action === 'blocked') ? 'bad' : 'good');
    event.target.reset();
    await refreshCase();
  } catch (error) { toast(error.message, 'bad'); }
}

async function submitDocument(event) {
  event.preventDefault();
  const data = new FormData(event.target);
  try {
    const doc = JSON.parse(String(data.get('json')));
    const id = String(data.get('id')).trim();
    const version = Number(data.get('version'));
    const result = await api(`/api/documents/${encodeURIComponent(id)}/${version}`, {
      method: 'PUT',
      body: doc,
    });
    const actions = result.result.results.map(item => `${item.envelope ?? ''}:${item.action}`).join('、');
    toast(`材料已替换；${actions || '无受影响包'}`, result.result.results.some(item => item.action === 'blocked') ? 'bad' : 'good');
    await refreshCase();
  } catch (error) { toast(error.message, 'bad'); }
}

async function submitCaseChange(event) {
  event.preventDefault();
  const data = new FormData(event.target);
  const required = String(data.get('required') ?? '').split('\n').map(line => line.trim()).filter(Boolean)
    .map(line => line.split(',').map(value => value.trim()))
    .map(([id, version, partId]) => [id, Number(version), partId]);
  try {
    await api(`/api/cases/${encodeURIComponent(state.caseId)}`, {
      method: 'PATCH',
      body: { party: String(data.get('party')), purpose: String(data.get('purpose')), required },
    });
    toast('改案已生效；受影响的包已重新核对', 'good');
    await refreshCase();
  } catch (error) { toast(error.message, 'bad'); }
}

async function loadAudit() {
  const [{ audit }, { events }] = await Promise.all([api('/api/audit'), api('/api/events')]);
  const container = $('#audit-list');
  const rows = audit.slice().reverse().map(entry =>
    el('tr', {},
      el('td', { class: 'mono', text: entry.at }),
      el('td', { text: entry.actor }),
      el('td', { text: entry.action }),
      el('td', { class: 'mono', text: entry.target ?? '' }),
      el('td', { text: entry.summary })));
  const eventRows = events.slice().reverse().slice(0, 40).map(event =>
    el('li', { text: `${event.at} · ${event.type} · ${JSON.stringify(event.detail)}` }));
  container.replaceChildren(
    el('table', {},
      el('thead', {}, el('tr', {},
        el('th', { text: '时间' }), el('th', { text: '操作人' }),
        el('th', { text: '动作' }), el('th', { text: '对象' }), el('th', { text: '摘要' }))),
      el('tbody', {}, rows)),
    el('h3', { text: '状态事件' }),
    el('ul', { class: 'timeline' }, eventRows),
  );
}

// ---------- 标签页 ----------

function switchTab(name) {
  document.querySelectorAll('#tabs button').forEach(button =>
    button.classList.toggle('active', button.dataset.tab === name));
  document.querySelectorAll('.view').forEach(view =>
    view.classList.toggle('hidden', view.id !== `view-${name}`));
  if (name === 'audit') loadAudit().catch(error => toast(error.message, 'bad'));
}

// ---------- 初始化 ----------

document.querySelectorAll('#tabs button').forEach(button =>
  button.addEventListener('click', () => switchTab(button.dataset.tab)));
$('#btn-new-review').addEventListener('click', newReview);
$('#btn-accept').addEventListener('click', acceptScope);
$('#btn-toggle-case-change').addEventListener('click', () => {
  const form = $('#case-change-form');
  form.classList.toggle('hidden');
  if (!form.classList.contains('hidden') && state.detail) {
    form.elements.party.value = state.detail.case.party;
    form.elements.purpose.value = state.detail.case.purpose;
    form.elements.required.value = state.detail.case.required
      .map(entry => entry.join(',')).join('\n');
  }
});
$('#case-change-form').addEventListener('submit', submitCaseChange);
$('#receipt-form').addEventListener('submit', queryReceipt);
$('#classification-form').addEventListener('submit', submitClassification);
$('#document-form').addEventListener('submit', submitDocument);
$('#btn-refresh-audit').addEventListener('click', () => loadAudit().catch(error => toast(error.message, 'bad')));

loadCases().catch(error => toast(error.message, 'bad'));
