import { randomUUID } from 'node:crypto';
import { DomainError, fail } from './errors.js';
import { resolveClassifications } from './classifications.js';
import {
  buildCandidate,
  buildReceipt,
  buildRecipientView,
  assertNoHeldText,
  canonicalJson,
  sha256,
  verifyReceipt,
} from './packet.js';

export const ENVELOPE_STATUSES = Object.freeze([
  'built', 'submitted', 'tmp_received', 'unknown', 'opened', 'delivery_blocked',
]);
export const APPROVAL_STATUSES = Object.freeze(['draft', 'approved', 'invalidated']);
const TERMINAL_ENVELOPE = new Set(['opened']);

function nowIso(clock) {
  const value = clock();
  return value instanceof Date ? value.toISOString() : String(value);
}

function sequenceValue(value, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? String(value) : parsed;
}

export class Store {
  constructor({ clock = () => new Date().toISOString(), seed = null } = {}) {
    this.clock = clock;
    this.documents = [];
    this.cases = [];
    this.classificationNotices = [];
    this.receiverNotices = [];
    this.acceptances = [];
    this.packets = new Map();
    this.envelopes = new Map();
    this.receipts = new Map();
    this.events = [];
    this.audit = [];
    this.reviews = new Map();
    this.sequences = { receipt: 0 };
    if (seed) this.load(seed);
  }

  load(seed) {
    this.documents = structuredClone(seed.documents ?? []);
    this.cases = structuredClone(seed.cases ?? []);
    this.classificationNotices = structuredClone(seed.classificationNotices ?? []);
    this.receiverNotices = structuredClone(seed.receiverNotices ?? []);
    this.acceptances = structuredClone(seed.acceptances ?? []);
    this.packets.clear();
    this.envelopes.clear();
    this.receipts.clear();
    this.reviews = new Map();
    this.events = [];
    this.audit = [];
  }

  // ---------- 日志与审计 ----------
  logEvent(type, detail, actor = 'system') {
    const event = { id: randomUUID(), at: nowIso(this.clock), actor, type, detail };
    this.events.push(event);
    return event;
  }

  logAudit(entry) {
    const record = {
      id: randomUUID(),
      at: nowIso(this.clock),
      actor: entry.actor ?? 'system',
      action: entry.action,
      target: entry.target ?? null,
      summary: entry.summary ?? '',
      detail: entry.detail ?? null,
    };
    this.audit.push(record);
    return record;
  }

  // ---------- 查询 ----------
  caseById(caseId) {
    const record = this.cases.find(item => item.id === caseId);
    if (!record) fail('CASE_NOT_FOUND', `案件 ${caseId} 不存在`, undefined, 404);
    return record;
  }

  packetById(packetId) {
    const packet = this.packets.get(packetId);
    if (!packet) fail('PACKET_NOT_FOUND', `包 ${packetId} 不存在`, undefined, 404);
    return packet;
  }

  envelopeById(envelopeId) {
    const envelope = this.envelopes.get(envelopeId);
    if (!envelope) fail('ENVELOPE_NOT_FOUND', `包 ${envelopeId} 不存在`, undefined, 404);
    return envelope;
  }

  receiptByNumber(receiptNumber) {
    const receipt = this.receipts.get(receiptNumber);
    return receipt ?? null;
  }

  classifications() {
    return resolveClassifications(this.classificationNotices, this.documents);
  }

  classifyFor(documentId, version) {
    return this.classifications().get(`${documentId}@${version}`) ?? null;
  }

  // ---------- 候选包 ----------
  candidateFor(caseId, options = {}) {
    const caseRecord = this.caseById(caseId);
    // 默认范围：案件指定的版本（可选 case.selected 覆盖），绝不因为出现新版本就
    // 悄悄换用；版本切换必须显式改案并经重新审核。
    let selected = options.selected ?? caseRecord.selected ?? null;
    if (!selected) {
      selected = [...new Map(caseRecord.required.map(([id, version]) => [`${id}@${version}`, { documentId: id, version }])).values()];
    }
    return buildCandidate({
      caseRecord,
      documents: this.documents,
      classifications: this.classifications(),
      selected,
      acceptances: this.acceptances,
    });
  }

  latestPacketForCase(caseId) {
    const list = [...this.packets.values()]
      .filter(packet => packet.caseId === caseId)
      .sort((a, b) => sequenceValue(b.createdAt) - sequenceValue(a.createdAt));
    return list[0] ?? null;
  }

  /**
   * 当前这份材料一旦送件，实际会呈现给收件方的状态。
   * 这是审核员在批准前应该看到的“最终结果”，与暂存/开放无关。
   */
  deliveryPreview(caseId, options = {}) {
    const candidate = this.candidateFor(caseId, options);
    return {
      caseId,
      party: candidate.party,
      purpose: candidate.purpose,
      completeness: candidate.completeness,
      scopeReduction: candidate.scopeReduction,
      blockers: candidate.blockers,
      warnings: candidate.warnings,
      canApprove: candidate.canApprove,
      body: candidate.content,
      attachments: candidate.attachments,
      omissions: candidate.omissions.map(({ basis, ...rest }) => rest),
      requiredChecklist: candidate.requiredChecklist,
      contentHash: candidate.contentHash,
      scopeHash: candidate.scopeHash,
    };
  }

  // ---------- 审查 ----------
  createReview(caseId, { selected = null, actor = 'reviewer', note = '' } = {}) {
    if (selected !== null) {
      // 审核范围必须覆盖案件要求用于说明结论的全部版本。
      const labels = new Set(selected.map(item => `${item.documentId ?? item.id}@${Number(item.version)}`));
      const missing = this.caseById(caseId).required
        .filter(entry => !labels.has(`${entry[0]}@${Number(entry[1])}`));
      if (missing.length > 0) {
        fail('REQUIRED_VERSION_NOT_SELECTED', '审核范围未包含案件必需的版本', {
          missing: missing.map(entry => `${entry[0]}@${entry[1]}`),
        });
      }
    }
    const candidate = this.candidateFor(caseId, { selected });
    const reviewId = `RV-${randomUUID().slice(0, 8)}`;
    const review = {
      id: reviewId,
      caseId,
      status: 'draft',
      selected: candidate.selected,
      actor,
      note,
      createdAt: nowIso(this.clock),
      updatedAt: nowIso(this.clock),
      candidate,
      approvedScope: null,
      supersededBy: null,
    };
    this.reviews ??= new Map();
    this.reviews.set(reviewId, review);
    this.logAudit({
      actor,
      action: 'review.created',
      target: reviewId,
      summary: `为案件 ${caseId} 建立审核草稿（${candidate.completeness.status}）`,
    });
    return review;
  }

  reviewById(reviewId) {
    const review = this.reviews?.get(reviewId);
    if (!review) fail('REVIEW_NOT_FOUND', `审核 ${reviewId} 不存在`, undefined, 404);
    return review;
  }

  updateReviewScope(reviewId, { selected, actor = 'reviewer', note }) {
    const review = this.reviewById(reviewId);
    if (review.status === 'approved') {
      fail('REVIEW_IMMUTABLE', '已批准的审核记录不能改写；请新建审核', undefined, 409);
    }
    if (selected !== undefined) {
      const labels = new Set((selected ?? []).map(item => `${item.documentId ?? item.id}@${Number(item.version)}`));
      const missing = review.candidate.required.filter(entry =>
        !labels.has(`${entry.documentId}@${Number(entry.version)}`));
      if (missing.length > 0) {
        fail('REQUIRED_VERSION_NOT_SELECTED', '审核范围未包含案件必需的版本', {
          missing: missing.map(entry => `${entry.documentId}@${entry.version}`),
        });
      }
    }
    const candidate = this.candidateFor(review.caseId, { selected });
    review.selected = candidate.selected;
    review.candidate = candidate;
    review.updatedAt = nowIso(this.clock);
    if (note !== undefined) review.note = note;
    this.logAudit({
      actor,
      action: 'review.scope_changed',
      target: reviewId,
      summary: `范围调整为 ${candidate.selected.map(item => `${item.documentId}@${item.version}`).join('、') || '空'}`,
    });
    return review;
  }

  /**
   * 只让不再匹配当前材料的已批准审核失效；仍与当前内容/范围一致的审核保留，
   * 避免一次局部更正把所有无关审核一并作废。
   */
  invalidateReviews(caseId, reason, actor = 'system') {
    const affected = [];
    for (const review of this.reviews?.values() ?? []) {
      if (review.caseId !== caseId || review.status !== 'approved') continue;
      let usable = false;
      try {
        usable = this.evaluateApproval(review).usable;
      } catch {
        usable = false;
      }
      if (usable) continue;
      review.status = 'invalidated';
      review.invalidationReason = reason;
      review.updatedAt = nowIso(this.clock);
      affected.push(review.id);
    }
    return affected;
  }

  approveReview(reviewId, { actor = 'reviewer', acknowledgedWarnings = [] } = {}) {
    const review = this.reviewById(reviewId);
    if (review.status === 'approved') fail('REVIEW_ALREADY_APPROVED', '审核已批准', undefined, 409);

    // 批准时重新构建一次，确保批准的是“此刻核过的内容”。
    const candidate = this.candidateFor(review.caseId, { selected: review.selected ?? review.candidate.selected });
    review.candidate = candidate;
    if (!candidate.canApprove) {
      fail('SCOPE_NOT_APPROVABLE', '当前范围不能批准', { blockers: candidate.blockers }, 409);
    }
    if (candidate.warnings.length > 0) {
      const acknowledged = new Set(acknowledgedWarnings);
      const unacknowledged = candidate.warnings.filter(warning => !acknowledged.has(warning.code));
      if (unacknowledged.length > 0) {
        fail('WARNINGS_NOT_ACKNOWLEDGED', '存在需要审核员确认的提示', { warnings: unacknowledged }, 409);
      }
    }

    const approvedAt = nowIso(this.clock);
    const approval = {
      reviewId,
      approvedAt,
      actor,
      caseId: review.caseId,
      party: candidate.party,
      purpose: candidate.purpose,
      scopeHash: candidate.scopeHash,
      contentHash: candidate.contentHash,
      selected: candidate.selected,
      omissions: candidate.omissionKeys,
      completeness: candidate.completeness,
      scopeReduction: candidate.scopeReduction,
      warnings: candidate.warnings,
      snapshot: {
        content: candidate.content,
        attachments: candidate.attachments,
        contentHash: candidate.contentHash,
        scopeHash: candidate.scopeHash,
        selected: candidate.selected,
        completeness: candidate.completeness,
        scopeReduction: {
          required: candidate.scopeReduction.required,
          accepted: candidate.scopeReduction.accepted,
          acceptanceId: candidate.scopeReduction.acceptanceId,
          acceptedBy: candidate.scopeReduction.acceptedBy,
          acceptedAt: candidate.scopeReduction.acceptedAt,
          note: candidate.scopeReduction.note,
        },
      },
    };
    review.status = 'approved';
    review.approvedScope = approval;
    review.updatedAt = approvedAt;
    this.logAudit({
      actor,
      action: 'review.approved',
      target: reviewId,
      summary: `批准案件 ${review.caseId} 的 ${candidate.completeness.status} 包`,
      detail: { contentHash: candidate.contentHash, scopeHash: candidate.scopeHash, omissions: candidate.omissionKeys },
    });
    return review;
  }

  /**
   * 判断某次批准是否仍适用于当前材料与分类。
   * 返回 { usable, reasons[] }；只针对“暂存后到达的新判断”。
   */
  evaluateApproval(review) {
    if (!review?.approvedScope) {
      return { usable: false, reasons: [{ code: 'NOT_APPROVED', message: '审核尚未批准' }] };
    }
    if (review.status !== 'approved') {
      return { usable: false, reasons: [{ code: 'APPROVAL_INVALID', message: `审核状态为 ${review.status}`, reason: review.invalidationReason ?? null }] };
    }
    const current = this.candidateFor(review.caseId, { selected: review.selected });
    const reasons = [];
    if (review.approvedScope.party && current.party !== review.approvedScope.party) {
      reasons.push({ code: 'RECIPIENT_CHANGED', message: '收件方已不同于批准时的收件方' });
    }
    if (review.approvedScope.purpose && current.purpose !== review.approvedScope.purpose) {
      reasons.push({ code: 'PURPOSE_CHANGED', message: '用途已不同于批准时的用途' });
    }
    if (current.contentHash !== review.approvedScope.contentHash) {
      reasons.push({ code: 'CONTENT_CHANGED', message: '材料内容或脱敏结果与批准时不一致' });
    }
    if (current.scopeHash !== review.approvedScope.scopeHash) {
      reasons.push({ code: 'SCOPE_CHANGED', message: '交付范围或缺失清单与批准时不一致' });
    }
    if (!current.canApprove) {
      reasons.push({ code: 'PACKET_CURRENTLY_BLOCKED', message: '当前材料已不能按该范围批准', blockers: current.blockers });
    }
    return { usable: reasons.length === 0, reasons, current };
  }

  // ---------- 建包与提交 ----------
  createPacket(caseId, { reviewId, envelopeId = null, actor = 'reviewer' } = {}) {
    if (!reviewId) {
      fail('REVIEW_REQUIRED', '建包必须绑定已批准的审核', undefined, 409);
    }
    const review = this.reviewById(reviewId);
    if (review.caseId !== caseId) {
      fail('REVIEW_CASE_MISMATCH', '审核不属于该案件', { reviewCaseId: review.caseId, caseId }, 409);
    }
    if (review.status !== 'approved') fail('REVIEW_NOT_APPROVED', '审核尚未批准，不能建包', undefined, 409);
    const evaluation = this.evaluateApproval(review);
    if (!evaluation.usable) {
      // 建包时若批准已失效，拒绝把新批准算到旧包上。
      review.status = 'invalidated';
      review.invalidationReason = evaluation.reasons.map(r => r.code).join(',');
      this.invalidateReviews(caseId, review.invalidationReason);
      fail('APPROVAL_STALE', '审核批准已不再匹配当前材料，不能建包', { reasons: evaluation.reasons }, 409);
    }

    const candidate = buildCandidate({
      caseRecord: this.caseById(caseId),
      documents: this.documents,
      classifications: this.classifications(),
      selected: review.selected,
      acceptances: this.acceptances,
    });

    if (!candidate.canApprove) {
      fail('PACKET_BLOCKED', '当前材料不能建包', { blockers: candidate.blockers }, 409);
    }

    const createdAt = nowIso(this.clock);
    const packetId = `PKT-${createdAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`;
    const externalNumber = `MSG-${sha256({ packetId, caseId, createdAt }).slice(0, 12).toUpperCase()}`;
    const recipientView = buildRecipientView(candidate);
    recipientView.packetId = packetId;

    // 最后一道防线：收件方视图、附件与清单中都不得出现任何受限原文。
    assertNoHeldText(
      { body: recipientView.body, attachments: recipientView.attachments, manifest: recipientView.manifest },
      candidate.forbiddenTokens,
    );

    const envelope = {
      id: envelopeId ?? `ENV-${randomUUID().slice(0, 8).toUpperCase()}`,
      packetId,
      reviewId: review?.id ?? null,
      caseId,
      party: candidate.party,
      purpose: candidate.purpose,
      status: 'built',
      createdAt,
      submittedAt: null,
      tmpReceivedAt: null,
      unknownAt: null,
      openedAt: null,
      blockedAt: null,
      externalNumber,
      approvedSnapshot: review?.approvedScope
        ? structuredClone(review.approvedScope.snapshot)
        : {
            content: candidate.content,
            attachments: candidate.attachments,
            contentHash: candidate.contentHash,
            scopeHash: candidate.scopeHash,
            selected: candidate.selected,
            party: candidate.party,
            purpose: candidate.purpose,
            completeness: candidate.completeness,
            scopeReduction: {
              required: candidate.scopeReduction.required,
              accepted: candidate.scopeReduction.accepted,
              acceptanceId: candidate.scopeReduction.acceptanceId,
              acceptedBy: candidate.scopeReduction.acceptedBy,
              acceptedAt: candidate.scopeReduction.acceptedAt,
              note: candidate.scopeReduction.note,
            },
          },
      approvedScopeHash: review?.approvedScope?.scopeHash ?? candidate.scopeHash,
      approvedContentHash: review?.approvedScope?.contentHash ?? candidate.contentHash,
      approvedReviewId: review?.id ?? null,
      deliveredSnapshot: null,
      issueHistory: [],
      receipts: [],
      blockReason: null,
    };

    const packet = {
      id: packetId,
      externalNumber,
      caseId,
      party: candidate.party,
      purpose: candidate.purpose,
      createdAt,
      createdBy: actor,
      reviewId: review?.id ?? null,
      selected: candidate.selected,
      required: candidate.required,
      omissions: candidate.omissions.map(({ basis, contaminatingSources, ...rest }) => rest),
      omissionKeys: candidate.omissionKeys,
      scopeHash: candidate.scopeHash,
      contentHash: candidate.contentHash,
      completeness: candidate.completeness,
      scopeReduction: {
        required: candidate.scopeReduction.required,
        accepted: candidate.scopeReduction.accepted,
        acceptanceId: candidate.scopeReduction.acceptanceId,
        acceptedBy: candidate.scopeReduction.acceptedBy,
      },
      content: recipientView.body,
      attachments: recipientView.attachments,
      envelopeId: envelope.id,
      warnings: candidate.warnings,
    };

    this.packets.set(packetId, packet);
    this.envelopes.set(envelope.id, envelope);
    this.logEvent('packet.built', {
      packetId,
      envelopeId: envelope.id,
      contentHash: packet.contentHash,
      scopeHash: packet.scopeHash,
      completeness: packet.completeness.status,
    }, actor);
    this.logAudit({
      actor,
      action: 'packet.built',
      target: packetId,
      summary: `案件 ${caseId} 建包并绑定${review ? '审核' : '当前范围'}`,
    });
    return { packet, envelope };
  }

  submitPacket(packetId, { actor = 'reviewer', note = '' } = {}) {
    const packet = this.packetById(packetId);
    const envelope = this.envelopeById(packet.envelopeId);
    if (envelope.status === 'delivery_blocked') {
      fail('DELIVERY_BLOCKED', '该包已被新判断阻止，不能领取或送件', {
        blockReason: envelope.blockReason,
      }, 409);
    }
    if (envelope.status !== 'built') {
      fail('ENVELOPE_NOT_DRAFT', '只有尚未提交的包才能送件', { status: envelope.status }, 409);
    }
    if (packet.reviewId) {
      const review = this.reviewById(packet.reviewId);
      if (review.status !== 'approved') {
        fail('APPROVAL_INVALID', '审核批准已失效，不能送件', { status: review.status }, 409);
      }
      const evaluation = this.evaluateApproval(review);
      if (!evaluation.usable) {
        fail('APPROVAL_STALE', '材料已变化，原批准不能用于送件', { reasons: evaluation.reasons }, 409);
      }
    }
    envelope.status = 'submitted';
    envelope.submittedAt = nowIso(this.clock);
    envelope.issueHistory.push({
      at: envelope.submittedAt,
      actor,
      action: 'submitted',
      contentHash: envelope.approvedContentHash,
      scopeHash: envelope.approvedScopeHash,
      reviewId: envelope.approvedReviewId,
      note,
    });
    this.logEvent('packet.submitted', { packetId, envelopeId: envelope.id, note }, actor);
    this.logAudit({
      actor,
      action: 'packet.submitted',
      target: packetId,
      summary: `包 ${packetId} 送件，收件方 ${packet.party}`,
    });
    return { packet, envelope };
  }

  // ---------- 收件台通知 ----------
  ingestReceiverNotice(notice, { actor = 'receiver-feed' } = {}) {
    if (!notice || !notice.status) fail('INVALID_RECEIVER_NOTICE', '收件台通知缺少 status');
    const envelope = [...this.envelopes.values()].find(item =>
      item.id === notice.envelope || item.externalNumber === notice.envelope || item.id === notice.envelopeId);
    if (!envelope) fail('ENVELOPE_NOT_FOUND', '收件台通知引用的包不存在', undefined, 404);

    // 去重只依据收件台给出的通知编号。没有编号的通知不能被当作重复，
    // 否则不同批次的暂存/待核对通知会被静默吞掉。
    const dedupe = notice.id
      ? this.receiverNotices.find(item =>
          item.envelope === envelope.id &&
          (item.id === notice.id || item.noticeId === notice.id))
      : null;
    if (dedupe) return { notice: dedupe, envelope, duplicate: true, duplicateOpen: envelope.status === 'opened' };

    const record = {
      ...structuredClone(notice),
      noticeId: notice.id ?? randomUUID(),
      envelope: envelope.id,
      envelopeId: envelope.id,
      packetId: envelope.packetId,
      caseId: notice.caseId ?? envelope.caseId,
      party: notice.party ?? envelope.party,
      receivedAt: nowIso(this.clock),
    };
    if (record.caseId !== envelope.caseId) {
      fail('NOTICE_CASE_MISMATCH', '通知案号与包不一致', {
        noticeCaseId: record.caseId,
        envelopeCaseId: envelope.caseId,
      }, 409);
    }
    if (record.party !== envelope.party) {
      fail('NOTICE_PARTY_MISMATCH', '通知接收方与批准范围不一致', {
        noticeParty: record.party,
        envelopeParty: envelope.party,
      }, 409);
    }

    switch (record.status) {
      case 'tmp-received': {
        if (envelope.status === 'built') {
          this.receiverNotices.push(record);
          fail('ENVELOPE_NOT_SUBMITTED', '包尚未送件，收件台不可能已到件暂存', { envelopeId: envelope.id }, 409);
        }
        if (TERMINAL_ENVELOPE.has(envelope.status)) {
          this.receiverNotices.push(record);
          this.logEvent('receiver.notice_recorded', { envelopeId: envelope.id, status: record.status, note: '已签收后的暂存报告不合逻辑，仅留档' }, actor);
          return { notice: record, envelope, ignored: true, reason: 'ENVELOPE_ALREADY_OPENED' };
        }
        // 暂存通知可能晚于开放通知到达；只推进至 tmp_received。
        if (!['tmp_received', 'unknown', 'delivery_blocked'].includes(envelope.status)) {
          envelope.status = 'tmp_received';
          envelope.tmpReceivedAt = record.at ?? nowIso(this.clock);
        }
        break;
      }
      case 'opened': {
        if (envelope.status === 'opened') {
          this.receiverNotices.push(record);
          return { notice: record, envelope, duplicateOpen: true };
        }
        if (envelope.status === 'delivery_blocked') {
          this.receiverNotices.push(record);
          this.logEvent('receiver.open_conflicts_with_block', { envelopeId: envelope.id }, actor);
          fail('DELIVERY_BLOCKED', '该包在开放前已被新判断阻止，需核对后处理', {
            envelopeId: envelope.id,
            blockReason: envelope.blockReason,
          }, 409);
        }
        const guarded = this.guardBeforeOpen(envelope, { actor, source: 'receiver-claim' });
        if (guarded.blocked) {
          this.receiverNotices.push(record);
          fail('DELIVERY_BLOCKED', '新判断使该包不再可用，开放前已阻止', {
            envelopeId: envelope.id,
            reasons: guarded.reasons,
          }, 409);
        }
        const openedAt = record.at ?? nowIso(this.clock);
        envelope.deliveredSnapshot = structuredClone(envelope.approvedSnapshot);
        envelope.status = 'opened';
        envelope.openedAt = openedAt;
        envelope.unknownAt = null;
        const receiptId = `RCPT-${String(++this.sequences.receipt).padStart(4, '0')}`;
        const receipt = buildReceipt({
          envelope,
          packet: this.packetById(envelope.packetId),
          receiptId,
          openedAt: nowIso(this.clock),
          externalNoticeId: record.noticeId,
        });
        receipt.envelopeStatusAtSigning = envelope.status;
        this.receipts.set(receiptId, receipt);
        envelope.receipts.push(receiptId);
        this.logEvent('envelope.opened', {
          envelopeId: envelope.id,
          receiptId,
          contentHash: receipt.contentHash,
          scopeHash: receipt.scopeHash,
          externalNoticeId: record.noticeId,
        }, actor);
        this.logAudit({
          actor,
          action: 'envelope.opened',
          target: envelope.id,
          summary: `收件台确认向 ${envelope.party} 开放；签收号 ${receiptId}`,
        });
        this.receiverNotices.push(record);
        return { notice: record, envelope, receipt };
      }
      case 'unknown': {
        if (TERMINAL_ENVELOPE.has(envelope.status)) {
          this.receiverNotices.push(record);
          return { notice: record, envelope, ignored: true, reason: 'ENVELOPE_ALREADY_OPENED' };
        }
        envelope.status = 'unknown';
        envelope.unknownAt = record.at ?? nowIso(this.clock);
        this.logEvent('receiver.unknown', { envelopeId: envelope.id, note: record.note ?? '' }, actor);
        break;
      }
      case 'blocked':
      case 'rejected': {
        if (TERMINAL_ENVELOPE.has(envelope.status)) {
          this.receiverNotices.push(record);
          fail('ENVELOPE_ALREADY_OPENED', '已开放的包不能回退；请按退件/补件关联原签收记录', { envelopeId: envelope.id }, 409);
        }
        envelope.status = 'delivery_blocked';
        envelope.blockedAt = record.at ?? nowIso(this.clock);
        envelope.blockReason = { source: 'receiver-notice', noticeId: record.noticeId, reason: record.reason ?? record.status };
        if (envelope.reviewId) this.invalidateReviews(envelope.caseId, 'receiver-blocked', actor);
        this.logEvent('envelope.blocked', { envelopeId: envelope.id, reason: envelope.blockReason }, actor);
        break;
      }
      default:
        fail('UNKNOWN_NOTICE_STATUS', `未知的收件台状态 ${record.status}`);
    }

    this.receiverNotices.push(record);
    this.logEvent('receiver.notice', { envelopeId: envelope.id, status: record.status, noticeId: record.noticeId }, actor);
    return { notice: record, envelope };
  }

  /**
   * 对“收件台说不清是否开放”的包做人工核对。
   * 核对不会重新送件，也不会自动开放；只是把状态从 unknown 退回可接收通知的
   * tmp_received，并记录核对人。若核对时发现包已不可用，则转为明确阻止。
   */
  recheckEnvelope(envelopeId, { actor = 'reviewer', note = '' } = {}) {
    const envelope = this.envelopeById(envelopeId);
    if (envelope.status !== 'unknown') {
      fail('ENVELOPE_NOT_UNKNOWN', '只有待核对状态的包需要核对', { status: envelope.status }, 409);
    }
    const guarded = this.guardBeforeOpen(envelope, { actor, source: 'manual-recheck', skipUnknown: true });
    if (guarded.blocked) {
      envelope.status = 'delivery_blocked';
      envelope.blockedAt = nowIso(this.clock);
      envelope.blockReason = { source: 'manual-recheck', reasons: guarded.reasons, notedAt: envelope.blockedAt };
      if (envelope.reviewId) this.invalidateReviews(envelope.caseId, 'recheck-failed', actor);
      this.logEvent('envelope.blocked', { envelopeId: envelope.id, reasons: guarded.reasons, source: 'manual-recheck' }, actor);
      return { envelope, rechecked: false, reasons: guarded.reasons };
    }
    envelope.status = 'tmp_received';
    envelope.rechecks ??= [];
    envelope.rechecks.push({
      at: nowIso(this.clock),
      actor,
      note,
      contentHash: envelope.approvedContentHash,
      scopeHash: envelope.approvedScopeHash,
    });
    this.logEvent('envelope.rechecked', { envelopeId: envelope.id, actor, note }, actor);
    this.logAudit({
      actor,
      action: 'envelope.rechecked',
      target: envelope.id,
      summary: '人工核对后撤回待核对状态；未重新送件',
    });
    return { envelope, rechecked: true };
  }

  /**
   * 开放前的守门：重新核对材料、分类、范围与批准是否仍然成立。
   * 如果新判断让包不再可用，返回 blocked，且不触碰任何已交付版本。
   */
  guardBeforeOpen(envelope, { actor = 'system', source = 'system', skipUnknown = false } = {}) {
    if (envelope.status === 'opened') {
      return { blocked: false, alreadyOpened: true };
    }
    if (envelope.status === 'delivery_blocked') {
      return { blocked: true, reasons: [{ code: 'ENVELOPE_BLOCKED', message: '包已被阻止', blockReason: envelope.blockReason }] };
    }
    if (!envelope.reviewId) {
      // 无审核绑定的历史包：无法确认批准内容，开放前必须人工核对。
      if (envelope.status === 'unknown') {
        return { blocked: true, reasons: [{ code: 'UNKNOWN_NEEDS_RECHECK', message: '收件台状态待核对，不能直接开放' }] };
      }
      return { blocked: false, reasons: [] };
    }
    const review = this.reviewById(envelope.reviewId);
    const evaluation = this.evaluateApproval(review);
    const reasons = [];
    if (!evaluation.usable) reasons.push(...evaluation.reasons);

    // 包内容本身是否与提交时一致（防止建包后被改写）。
    const current = evaluation.current ?? this.candidateFor(envelope.caseId, { selected: envelope.approvedSnapshot?.selected });
    if (current.contentHash !== envelope.approvedContentHash) {
      reasons.push({ code: 'PACKET_CONTENT_DRIFT', message: '当前材料已不同于包内批准的内容' });
    }
    if (current.scopeHash !== envelope.approvedScopeHash) {
      reasons.push({ code: 'PACKET_SCOPE_DRIFT', message: '当前范围已不同于包内批准的范围' });
    }
    if (envelope.status === 'unknown' && !skipUnknown) {
      // 待核对状态要求人工核对后才能再送；自动开放一律拒绝。
      return {
        blocked: true,
        reasons: [{ code: 'UNKNOWN_NEEDS_RECHECK', message: '收件台未说明是否开放，须人工核对；不得自动重新送出同一包' }, ...reasons],
        needsRecheck: true,
      };
    }
    if (reasons.length > 0) {
      return { blocked: true, reasons };
    }
    return { blocked: false, reasons: [] };
  }

  applyNewJudgement(envelopeId, { actor = 'system', reason = 'new-judgement' } = {}) {
    const envelope = this.envelopeById(envelopeId);
    if (envelope.status === 'opened') {
      // 已开放：保留实际交付版本与收件范围；确有变化才建立退件/补件关联。
      const followUp = this.createFollowUp(envelope, { actor, reason });
      if (!followUp) return { envelope, followUp: null, action: 'no-change' };
      return { envelope, followUp, action: 'follow-up' };
    }
    const guarded = this.guardBeforeOpen(envelope, { actor, source: reason });
    if (!guarded.blocked) {
      return { envelope, action: 'no-change' };
    }
    if (envelope.status === 'unknown') {
      // 待核对状态本身要保留；但如果新判断已确定让包不可用（内容/范围/批准失效），
      // 就升级为明确的阻止，避免之后被误当作可领取。
      const concrete = (guarded.reasons ?? []).filter(reason => reason.code !== 'UNKNOWN_NEEDS_RECHECK');
      if (concrete.length === 0) {
        this.logEvent('envelope.recheck_required', { envelopeId: envelope.id, reasons: guarded.reasons }, actor);
        return { envelope, action: 'recheck', reasons: guarded.reasons };
      }
      envelope.status = 'delivery_blocked';
      envelope.blockedAt = nowIso(this.clock);
      envelope.blockReason = { source: reason, reasons: concrete, notedAt: envelope.blockedAt };
      if (envelope.reviewId) {
        envelope.invalidatedReviews = this.invalidateReviews(envelope.caseId, reason, actor);
      }
      this.logEvent('envelope.blocked', { envelopeId: envelope.id, reasons: concrete, reason, previousStatus: 'unknown' }, actor);
      return { envelope, action: 'blocked', reasons: concrete };
    }
    envelope.status = 'delivery_blocked';
    envelope.blockedAt = nowIso(this.clock);
    envelope.blockReason = { source: reason, reasons: guarded.reasons, notedAt: envelope.blockedAt };
    if (envelope.reviewId) {
      const affected = this.invalidateReviews(envelope.caseId, reason, actor);
      envelope.invalidatedReviews = affected;
    }
    this.logEvent('envelope.blocked', { envelopeId: envelope.id, reasons: guarded.reasons, reason }, actor);
    this.logAudit({
      actor,
      action: 'envelope.blocked',
      target: envelope.id,
      summary: `新判断（${reason}）使包在开放前不可用`,
      detail: { reasons: guarded.reasons },
    });
    return { envelope, action: 'blocked', reasons: guarded.reasons };
  }

  createFollowUp(envelope, { actor = 'system', reason = 'new-judgement' } = {}) {
    const delivered = envelope.deliveredSnapshot;
    const current = this.candidateFor(envelope.caseId, { selected: delivered?.selected });
    const changes = diffSnapshots(delivered, current);
    if (changes.length === 0) return null;
    const followUp = {
      id: `FU-${randomUUID().slice(0, 8)}`,
      envelopeId: envelope.id,
      packetId: envelope.packetId,
      receiptId: envelope.receipts.at(-1) ?? null,
      caseId: envelope.caseId,
      party: envelope.party,
      purpose: envelope.purpose,
      createdAt: nowIso(this.clock),
      reason,
      action: 'return-or-supplement',
      delivered: {
        contentHash: delivered?.contentHash ?? null,
        scopeHash: delivered?.scopeHash ?? null,
        selected: delivered?.selected ?? [],
        completeness: delivered?.completeness ?? null,
        openedAt: envelope.openedAt,
      },
      current: {
        contentHash: current.contentHash,
        scopeHash: current.scopeHash,
        selected: current.selected,
        completeness: current.completeness,
        changes,
      },
      status: 'open',
    };
    envelope.followUps ??= [];
    envelope.followUps.push(followUp);
    // 已开放的包与新判断解耦：保留实际交付快照，新批准不会回写旧包。
    this.logEvent('envelope.follow_up', { envelopeId: envelope.id, followUpId: followUp.id, reason }, actor);
    this.logAudit({
      actor,
      action: 'envelope.follow_up',
      target: envelope.id,
      summary: `已开放包关联退件/补件 ${followUp.id}`,
    });
    return followUp;
  }

  // ---------- 分类更正 / 账单替换 / 改案 ----------

  addClassificationNotice(notice, { actor = 'source-staff', source = 'classification' } = {}) {
    const copy = structuredClone(notice);
    // 先做一次解析验证；无效记录不入库。
    const testNotices = [...this.classificationNotices, copy];
    resolveClassifications(testNotices, this.documents);
    if (this.classificationNotices.some(item => item.notice === copy.notice)) {
      fail('NOTICE_DUPLICATE', `分类记录 ${copy.notice} 已存在`, undefined, 409);
    }
    this.classificationNotices.push(copy);
    this.logAudit({ actor, action: 'classification.added', target: copy.notice, summary: `来源 ${source} 提交分类记录` });
    // 分类更正后，旧的已批准审核可能不再匹配当前可送内容。
    for (const entry of this.reviews?.values() ?? []) {
      if (entry.status !== 'approved') continue;
      let usable = false;
      try {
        usable = this.evaluateApproval(entry).usable;
      } catch {
        usable = false;
      }
      if (usable) continue;
      entry.status = 'invalidated';
      entry.invalidationReason = 'classification-change';
      entry.updatedAt = nowIso(this.clock);
    }
    return this.applyJudgementToEnvelopes({
      actor,
      reason: 'classification-change',
      notice: copy,
    });
  }

  replaceDocument(nextDocument, { actor = 'billing', reason = 'document-replaced' } = {}) {
    const index = this.documents.findIndex(doc => doc.id === nextDocument.id && doc.version === nextDocument.version);
    const previous = index >= 0 ? this.documents[index] : null;
    if (previous && canonicalJson(previous) === canonicalJson(nextDocument)) {
      return { changed: false, results: [] };
    }
    if (index >= 0) this.documents[index] = structuredClone(nextDocument);
    else this.documents.push(structuredClone(nextDocument));
    this.logAudit({
      actor,
      action: index >= 0 ? 'document.replaced' : 'document.added',
      target: `${nextDocument.id}@${nextDocument.version}`,
      summary: reason,
    });
    // 版本替换会影响所有引用该材料的案件；逐案重新核对。
    // 即使尚未建包，也要先让不再匹配的已批准审核失效。
    for (const caseRecord of this.cases) {
      this.invalidateReviews(caseRecord.id, reason, actor);
    }
    return this.applyJudgementToEnvelopes({ actor, reason });
  }

  changeCase(caseId, patch, { actor = 'mediator' } = {}) {
    const caseRecord = this.caseById(caseId);
    const before = structuredClone(caseRecord);
    const next = { ...caseRecord, ...structuredClone(patch) };
    if (!next.party || typeof next.party !== 'string') fail('INVALID_CASE', '收件方不能为空');
    if (!next.purpose || typeof next.purpose !== 'string') fail('INVALID_CASE', '用途不能为空');
    if (!Array.isArray(next.required) || next.required.length === 0) {
      fail('INVALID_CASE', '案件必须保留至少一个用于说明结论的必需片段');
    }
    if (patch.required !== undefined && patch.selected === undefined && next.selected) {
      // required 变了但没显式给新范围：旧 selected 可能不再覆盖必需版本，
      // 退回按 required 取范围，避免把旧范围当新范围。
      const requiredKeys = new Set(next.required.map(entry => {
        const [id, version] = Array.isArray(entry) ? entry : [entry.documentId, entry.version];
        return `${id}@${Number(version)}`;
      }));
      const selectedKeys = new Set(next.selected.map(item => `${item.documentId ?? item.id}@${Number(item.version)}`));
      const covers = [...requiredKeys].every(key => selectedKeys.has(key));
      if (!covers) delete next.selected;
    }
    Object.assign(caseRecord, next);
    this.logAudit({
      actor,
      action: 'case.changed',
      target: caseId,
      summary: '案件范围/收件方/用途变更',
      detail: { before, after: structuredClone(caseRecord) },
    });
    // 改案后，旧的已批准审核不再代表当前范围。
    for (const entry of this.reviews?.values() ?? []) {
      if (entry.caseId !== caseId || entry.status !== 'approved') continue;
      let usable = false;
      try {
        usable = this.evaluateApproval(entry).usable;
      } catch {
        usable = false;
      }
      if (usable) continue;
      entry.status = 'invalidated';
      entry.invalidationReason = 'case-change';
      entry.updatedAt = nowIso(this.clock);
    }
    return this.applyJudgementToEnvelopes({ actor, reason: 'case-change', caseId });
  }

  applyJudgementToEnvelopes({ actor, reason, caseId = null } = {}) {
    const results = [];
    for (const envelope of this.envelopes.values()) {
      if (caseId && envelope.caseId !== caseId) continue;
      let result;
      try {
        result = this.applyNewJudgement(envelope.id, { actor, reason });
      } catch (error) {
        // 新判断本身无法核对（例如案件已改到无法解析的范围）时，按不可用处理，
        // 不能留下一个看似仍可领取的包。
        if (envelope.status !== 'opened') {
          envelope.status = 'delivery_blocked';
          envelope.blockedAt = nowIso(this.clock);
          envelope.blockReason = {
            source: reason,
            reasons: [{ code: 'JUDGEMENT_EVALUATION_FAILED', message: error.message }],
            notedAt: envelope.blockedAt,
          };
          if (envelope.reviewId) this.invalidateReviews(envelope.caseId, 'evaluation-failed', actor);
          this.logEvent('envelope.blocked', { envelopeId: envelope.id, error: error.message }, actor);
          result = { envelope, action: 'blocked', reasons: envelope.blockReason.reasons };
        } else {
          result = { envelope, action: 'no-change', error: error.message };
        }
      }
      results.push(result);
    }
    return { results };
  }

  // ---------- 验收 / 查询 ----------

  recordAcceptance(caseId, { actor = 'mediator', note = '', selected = null } = {}) {
    const caseRecord = this.caseById(caseId);
    const candidate = this.candidateFor(caseId, { selected });
    if (candidate.completeness.complete) {
      fail('SCOPE_NOT_REDUCED', '该范围没有缺失，不需要范围缩减接受', undefined, 409);
    }
    const acceptance = {
      id: `ACC-${randomUUID().slice(0, 8)}`,
      caseId,
      party: caseRecord.party,
      purpose: caseRecord.purpose,
      scopeHash: candidate.scopeHash,
      omissionKeys: [...candidate.omissionKeys].sort(),
      acceptedBy: actor,
      at: nowIso(this.clock),
      note,
      reductions: candidate.reductions,
    };
    this.acceptances.push(acceptance);
    this.logAudit({
      actor,
      action: 'scope.accepted',
      target: acceptance.id,
      summary: `调解方接受案件 ${caseId} 在用途「${caseRecord.purpose}」下的范围缩减`,
      detail: { omissionKeys: acceptance.omissionKeys },
    });
    return acceptance;
  }

  /**
   * 收件台的入站历史（含来源资料中的既有记录）。这些记录只用于提示，
   * 不是本系统包的签收，也不得被当作已向调解员开放。
   */
  receiverHistory(caseId, party = null) {
    const relevant = this.receiverNotices.filter(notice =>
      notice.caseId === caseId && (!party || notice.party === party));
    const byEnvelope = new Map();
    for (const notice of relevant) {
      const key = notice.envelope;
      const entry = byEnvelope.get(key) ?? {
        envelope: key,
        packetId: notice.packetId ?? null,
        notices: [],
      };
      entry.notices.push({
        noticeId: notice.noticeId ?? notice.id ?? null,
        status: notice.status,
        at: notice.at ?? null,
        receivedAt: notice.receivedAt ?? null,
        note: notice.note ?? null,
        linked: Boolean(this.envelopes.get(key)),
      });
      const rank = value => ({ 'tmp-received': 1, unknown: 2, blocked: 3, opened: 4 }[value] ?? 0);
      entry.status = !entry.status || rank(notice.status) > rank(entry.status) ? notice.status : entry.status;
      byEnvelope.set(key, entry);
    }
    return [...byEnvelope.values()].map(entry => ({
      ...entry,
      // 未关联本系统包的历史记录只能作为提示，绝不能当作签收。
      external: !entry.linked,
      interpretation: entry.status === 'opened' && entry.linked
        ? '本系统的包已确认开放'
        : entry.status === 'opened'
          ? '外部记录显示曾开放，但不是本系统包的签收号，需核对'
          : entry.status === 'unknown'
            ? '收件台未说明是否开放，需核对'
            : '到件暂存不等于签收',
    }));
  }

  /** 审核员视图：当前实际能送的材料、遮蔽依据与缺失缘由。 */
  caseReviewView(caseId) {
    const caseRecord = this.caseById(caseId);
    const candidate = this.candidateFor(caseId);
    const packets = [...this.packets.values()].filter(packet => packet.caseId === caseId);
    const envelopes = [...this.envelopes.values()].filter(envelope => envelope.caseId === caseId);
    return {
      case: caseRecord,
      currentCandidate: this.presentCandidate(candidate),
      packets: packets.map(packet => this.presentPacket(packet)),
      envelopes: envelopes.map(envelope => this.presentEnvelope(envelope)),
      reviews: [...(this.reviews?.values() ?? [])]
        .filter(review => review.caseId === caseId)
        .sort((a, b) => sequenceValue(b.createdAt) - sequenceValue(a.createdAt))
        .map(review => ({
          id: review.id,
          status: review.status,
          actor: review.actor,
          note: review.note,
          createdAt: review.createdAt,
          updatedAt: review.updatedAt,
          selected: review.selected ?? review.candidate.selected,
          completeness: review.candidate.completeness,
          blockers: review.candidate.blockers,
          warnings: review.candidate.warnings,
          canApprove: review.candidate.canApprove,
          scopeReduction: review.candidate.scopeReduction,
          approvedScope: review.approvedScope
            ? {
                approvedAt: review.approvedScope.approvedAt,
                actor: review.approvedScope.actor,
                contentHash: review.approvedScope.contentHash,
                scopeHash: review.approvedScope.scopeHash,
                omissions: review.approvedScope.omissions,
                completeness: review.approvedScope.completeness,
              }
            : null,
          invalidationReason: review.invalidationReason ?? null,
        })),
      receiverHistory: this.receiverHistory(caseId, caseRecord.party),
    };
  }

  presentCandidate(candidate) {
    return {
      caseId: candidate.caseId,
      party: candidate.party,
      purpose: candidate.purpose,
      selected: candidate.selected,
      documents: candidate.documents,
      omissions: candidate.omissions,
      metadataRedactions: candidate.metadataRedactions,
      requiredChecklist: candidate.requiredChecklist,
      completeness: candidate.completeness,
      reductions: candidate.reductions,
      scopeHash: candidate.scopeHash,
      contentHash: candidate.contentHash,
      scopeReduction: candidate.scopeReduction,
      blockers: candidate.blockers,
      warnings: candidate.warnings,
      canApprove: candidate.canApprove,
      content: candidate.content,
      attachments: candidate.attachments.map(item => ({
        attachmentId: item.attachmentId,
        documentId: item.documentId,
        version: item.version,
        filename: item.filename,
        mediaType: item.mediaType,
        sha256: item.sha256,
        content: item.content,
      })),
    };
  }

  presentPacket(packet) {
    return {
      id: packet.id,
      externalNumber: packet.externalNumber,
      caseId: packet.caseId,
      party: packet.party,
      purpose: packet.purpose,
      createdAt: packet.createdAt,
      selected: packet.selected,
      omissions: packet.omissions,
      omissionKeys: packet.omissionKeys,
      scopeHash: packet.scopeHash,
      contentHash: packet.contentHash,
      completeness: packet.completeness,
      scopeReduction: packet.scopeReduction,
      envelopeId: packet.envelopeId,
      warnings: packet.warnings,
      content: packet.content,
      attachments: packet.attachments,
    };
  }

  presentEnvelope(envelope) {
    const guard = this.guardBeforeOpen(envelope);
    return {
      id: envelope.id,
      packetId: envelope.packetId,
      externalNumber: envelope.externalNumber,
      reviewId: envelope.reviewId,
      caseId: envelope.caseId,
      party: envelope.party,
      purpose: envelope.purpose,
      status: envelope.status,
      createdAt: envelope.createdAt,
      submittedAt: envelope.submittedAt,
      tmpReceivedAt: envelope.tmpReceivedAt,
      unknownAt: envelope.unknownAt,
      openedAt: envelope.openedAt,
      blockedAt: envelope.blockedAt,
      blockReason: envelope.blockReason,
      rechecks: envelope.rechecks ?? [],
      receipts: envelope.receipts,
      followUps: envelope.followUps ?? [],
      guard: {
        blocked: guard.blocked,
        reasons: guard.reasons,
        needsRecheck: Boolean(guard.needsRecheck),
      },
      deliveryBasis: {
        contentHash: envelope.approvedContentHash,
        scopeHash: envelope.approvedScopeHash,
        selected: envelope.approvedSnapshot?.selected ?? [],
      },
      deliveredSnapshot: envelope.deliveredSnapshot
        ? {
            contentHash: envelope.deliveredSnapshot.contentHash,
            scopeHash: envelope.deliveredSnapshot.scopeHash,
            selected: envelope.deliveredSnapshot.selected,
            completeness: envelope.deliveredSnapshot.completeness,
            scopeReduction: envelope.deliveredSnapshot.scopeReduction,
          }
        : null,
    };
  }

  /**
   * 收件方查询：只返回签收号对应的实际交付内容与完整程度；
   * 不含审核员依据、暂扣原文或其他项目内容。
   */
  receiptView(receiptNumber) {
    const receipt = this.receiptByNumber(receiptNumber);
    if (!receipt) fail('RECEIPT_NOT_FOUND', `签收号 ${receiptNumber} 不存在`, undefined, 404);
    const verification = verifyReceipt(receipt);
    return {
      schema: receipt.schema,
      receiptId: receipt.receiptId,
      envelopeId: receipt.envelopeId,
      packetId: receipt.packetId,
      externalNoticeId: receipt.externalNoticeId,
      caseId: receipt.caseId,
      party: receipt.party,
      purpose: receipt.purpose,
      status: receipt.status,
      openedAt: receipt.openedAt,
      contentHash: receipt.contentHash,
      scopeHash: receipt.scopeHash,
      versions: receipt.versions,
      completeness: receipt.completeness,
      scopeReduction: receipt.scopeReduction,
      delivered: receipt.delivered,
      verification: {
        ok: verification.ok,
        contentHashMatches: verification.contentHashMatches,
        attachmentChecks: verification.attachmentChecks,
      },
      notice: receipt.notice,
    };
  }

  /**
   * 审查清单：只返回能外送的正文/附件与缺失清单，供核查预览。
   * 这两类输出都不得包含暂扣原文。
   */
  exportPacket(packetId) {
    const packet = this.packetById(packetId);
    return {
      packetId: packet.id,
      externalNumber: packet.externalNumber,
      caseId: packet.caseId,
      party: packet.party,
      purpose: packet.purpose,
      contentHash: packet.contentHash,
      scopeHash: packet.scopeHash,
      completeness: packet.completeness,
      body: packet.content,
      attachments: packet.attachments,
      omissions: packet.omissions,
    };
  }

  exportReceipt(receiptNumber) {
    const receipt = this.receiptByNumber(receiptNumber);
    if (!receipt) fail('RECEIPT_NOT_FOUND', `签收号 ${receiptNumber} 不存在`, undefined, 404);
    return receipt;
  }

  auditLog(filter = {}) {
    return this.audit.filter(entry =>
      (!filter.action || entry.action === filter.action) &&
      (!filter.target || entry.target === filter.target));
  }
}

function diffSnapshots(delivered, current) {
  if (!delivered) return ['no-delivered-snapshot'];
  const changes = [];
  if (delivered.contentHash !== current.contentHash) changes.push('content-changed');
  if (delivered.scopeHash !== current.scopeHash) changes.push('scope-changed');
  const deliveredKeys = new Set(delivered.selected.map(item => `${item.documentId}@${item.version}`));
  const currentKeys = new Set(current.selected.map(item => `${item.documentId}@${item.version}`));
  if (deliveredKeys.size !== currentKeys.size ||
      [...deliveredKeys].some(key => !currentKeys.has(key))) {
    changes.push('selected-versions-changed');
  }
  return changes;
}

export { DomainError };
