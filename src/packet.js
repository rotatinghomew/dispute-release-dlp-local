import { createHash } from 'node:crypto';
import { classificationFor } from './classifications.js';
import {
  createScrubber,
  extractSensitiveTokens,
  maskPartText,
  PLACEHOLDERS,
  safeAttachmentName,
} from './masking.js';
import { fail } from './errors.js';

export const PACKET_SCHEMA = 'med-dispute-packet/1';
export const BODY_SCHEMA = 'med-dispute-packet-body/1';
export const ATTACHMENT_SCHEMA = 'med-dispute-attachment/1';
export const RECEIPT_SCHEMA = 'med-dispute-receipt/1';

const LAYERS = ['visible', 'machine'];
const MAX_METADATA_DEPTH = 4;

export function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function sha256(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest('hex');
}

export function computeContentHash(content, attachments) {
  return sha256({
    content,
    attachments: attachments.map(item => ({
      documentId: item.documentId,
      version: item.version,
      sha256: item.sha256,
    })),
  });
}

export function partKey(documentId, version, layer, partId) {
  return `${documentId}@${version}#${layer}:${partId}`;
}

function requiredKey(entry) {
  return `${entry.documentId}@${entry.version}#${entry.partId}`;
}

export function normaliseRequired(required) {
  if (!Array.isArray(required)) fail('INVALID_CASE', '案件的 required 应为数组');
  return required.map((entry, index) => {
    const raw = Array.isArray(entry)
      ? { documentId: entry[0], version: entry[1], partId: entry[2] }
      : entry ?? {};
    const documentId = typeof raw.documentId === 'string' ? raw.documentId.trim() : '';
    const partId = typeof raw.partId === 'string' ? raw.partId.trim() : '';
    const version = Number(raw.version);
    if (!documentId || !partId || !Number.isInteger(version) || version < 1) {
      fail('INVALID_CASE', `案件 required 第 ${index + 1} 项格式不正确（需要 材料、版本、片段）`, { entry });
    }
    return { documentId, version, partId };
  });
}

function normaliseHeaders(headers) {
  if (!headers) return [];
  if (Array.isArray(headers)) {
    return headers.map(item => {
      if (typeof item === 'string') return { name: '', value: item };
      return {
        name: String(item.name ?? item.key ?? ''),
        value: String(item.value ?? ''),
      };
    });
  }
  if (typeof headers === 'object') {
    return Object.entries(headers).map(([name, value]) => ({ name, value: String(value) }));
  }
  return [];
}

function normaliseCitations(citations) {
  if (!Array.isArray(citations)) return [];
  return citations.map((citation, index) => {
    if (typeof citation === 'string') return { title: citation };
    if (!citation || typeof citation !== 'object') return { title: String(citation) };
    const copy = { ...citation };
    // 引用标题会随包发出；引用编号/材料定位保持原样，其余可读文字统一清洗。
    for (const field of ['title', 'label', 'summary']) {
      if (field in copy) copy[field] = String(copy[field]);
    }
    if (!('title' in copy)) copy.title = `引用 ${index + 1}`;
    return copy;
  });
}

function collectTokens(documents, caseId, selectedKeys) {
  const protectedTokens = [];
  const otherCaseTokens = [];
  const otherCaseTexts = new Set();

  const selectedSet = new Set(selectedKeys.map(item => `${item.documentId}@${item.version}`));

  for (const doc of documents) {
    if (doc.caseId !== caseId) {
      otherCaseTexts.add(doc.name ?? '');
      otherCaseTexts.add(doc.summary ?? '');
      for (const layer of LAYERS) {
        for (const part of doc[layer] ?? []) otherCaseTexts.add(part.text ?? '');
      }
      continue;
    }
    if (selectedSet.has(`${doc.id}@${doc.version}`)) continue;
    // 本案但未纳入本包的版本：其标题、摘要与片段不得从已选版本的元数据或正文夹带出来。
    otherCaseTexts.add(doc.name ?? '');
    otherCaseTexts.add(doc.summary ?? '');
    for (const layer of LAYERS) {
      for (const part of doc[layer] ?? []) {
        protectedTokens.push({
          text: part.text ?? '',
          level: 'hold',
          source: { documentId: doc.id, version: doc.version, layer, partId: part.partId, reason: 'unselected-version' },
        });
      }
    }
  }

  for (const text of otherCaseTexts) {
    const trimmed = String(text).trim();
    if (trimmed.length >= 6) otherCaseTokens.push(trimmed);
    for (const token of extractSensitiveTokens(trimmed)) otherCaseTokens.push(token);
  }
  return { protectedTokens, otherCaseTokens };
}

function forbiddenMatches(text, rules, { skipToken = null } = {}) {
  if (typeof text !== 'string') return [];
  const matches = [];
  for (const rule of rules) {
    // 保护词可能以 {text, level, source}（片段）或 {token} 形式传入。
    const token = rule.token ?? rule.text;
    if (!token || token === skipToken) continue;
    // 脱敏片段自身在按 mask 处理时不算“污染”，但仍不得原样外送。
    if (text.includes(token)) matches.push({ ...rule, token });
  }
  return matches;
}

function reasonForMatches(matches) {
  const levels = new Set(matches.map(match => match.level));
  if (levels.has('hold')) return 'contains-withheld-content';
  if (levels.has('mask')) return 'contains-masked-content';
  return 'contains-restricted-content';
}

function sanitizeMetadataValue(scrubber, value, { documentId, version, field, redactions, forbidden = [], track = true }) {
  if (value === null || value === undefined || value === '') return value ?? null;
  const { text, changes } = scrubber.scrub(String(value));
  // 清洗后仍残留受限原文（例如跨案长句只匹配了一部分）时整体遮蔽，
  // 标题/摘要宁可失去信息，也不外送原文。
  if (forbidden.some(token => token && text.includes(token))) {
    if (track) redactions.push({ documentId, version, field, reasons: ['residual-restricted-content'], level: 'mask' });
    return PLACEHOLDERS.mask;
  }
  if (changes.length > 0 && track) {
    redactions.push({
      documentId,
      version,
      field,
      reasons: [...new Set(changes.map(change => change.type))],
      level: changes.some(change => change.type === 'held-token' || change.type === 'other-case-token')
        ? 'hold'
        : 'mask',
    });
  }
  return text;
}

function scrubCitationValue(scrubber, value, context, redactions, path, depth = 0) {
  if (depth > MAX_METADATA_DEPTH) return PLACEHOLDERS.mask;
  if (typeof value === 'string') {
    return sanitizeMetadataValue(scrubber, value, {
      ...context,
      field: `${context.fieldBase}.${path}`,
      redactions,
      forbidden: context.forbidden,
      track: !context.suppressTracking,
    });
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      scrubCitationValue(scrubber, item, context, redactions, `${path}[${index}]`, depth + 1));
  }
  if (value && typeof value === 'object') {
    const next = {};
    for (const [key, child] of Object.entries(value)) {
      next[key] = scrubCitationValue(scrubber, child, context, redactions, `${path}.${key}`, depth + 1);
    }
    return next;
  }
  return value;
}

function sanitizeCitations(scrubber, citations, context, redactions) {
  // 引用标题、摘录、标签等一切可读字符串都可能随包发出，逐层清洗，
  // 而不是只处理已知字段名。
  const before = redactions.length;
  const result = citations.map((citation, index) =>
    scrubCitationValue(scrubber, citation, context, redactions, `[${index}]`));
  if (redactions.length === before) return result;
  // 逐层清洗只追加一次字段级记录，避免同一条引用生成大量重复条目。
  const dupes = redactions.splice(before);
  const fields = new Set(dupes.map(item => item.field));
  if (fields.size > 0) {
    redactions.push({
      documentId: context.documentId,
      version: context.version,
      field: 'citations',
      reasons: [...new Set(dupes.flatMap(item => item.reasons))],
      fields: [...fields],
    });
  }
  return result;
}

function levelFor(classification, kind) {
  if (!classification) return { level: 'hold', reason: 'unclassified', applied: [] };
  if (!(kind in classification.classes)) return { level: 'hold', reason: 'unclassified-kind', applied: classification.applied };
  return { level: classification.classes[kind], reason: 'classification', applied: classification.applied };
}

function basisFor(level, reason, applied) {
  return {
    level,
    reason,
    notices: applied,
  };
}

function documentParts(doc) {
  const parts = [];
  for (const layer of LAYERS) {
    for (const part of doc[layer] ?? []) {
      parts.push({ layer, part });
    }
  }
  return parts;
}

/**
 * 构建候选包（纯函数，不落库）。候选包同时包含：
 * - content/attachments：收件方最终看到的正文与附件（绝不含暂扣原文）；
 * - documents/omissions/requiredChecklist：审核员的核对视图与遮蔽依据。
 */
export function buildCandidate({
  caseRecord,
  documents,
  classifications,
  selected = null,
  acceptances = [],
}) {
  if (!caseRecord || !caseRecord.id) fail('INVALID_CASE', '缺少案件');
  if (!caseRecord.party || !caseRecord.purpose) fail('INVALID_CASE', `案件 ${caseRecord.id} 缺少收件方或用途`);
  const required = normaliseRequired(caseRecord.required);
  if (required.length === 0) {
    fail('CASE_HAS_NO_REQUIRED', `案件 ${caseRecord.id} 没有用于说明结论的必需片段`);
  }

  const docIndex = new Map();
  for (const doc of documents) {
    const key = `${doc.id}@${doc.version}`;
    if (docIndex.has(key)) fail('DUPLICATE_DOCUMENT', `材料 ${key} 重复`);
    docIndex.set(key, doc);
  }

  const selectedVersions = selected
    ? selected.map(item => {
        if (Array.isArray(item)) {
          return { documentId: item[0], version: Number(item[1]) };
        }
        if (typeof item === 'string' && item.includes('@')) {
          const [documentId, version] = item.split('@');
          return { documentId, version: Number(version) };
        }
        return { documentId: item?.documentId ?? item?.id, version: Number(item?.version) };
      })
    : [...new Map(required.map(item => [`${item.documentId}@${item.version}`, item])).values()]
        .map(item => ({ documentId: item.documentId, version: item.version }));

  const selectedMap = new Map();
  for (const item of selectedVersions) {
    if (!item.documentId || !Number.isInteger(item.version)) fail('INVALID_SELECTION', '材料选择格式不正确');
    selectedMap.set(`${item.documentId}@${item.version}`, item);
  }
  for (const item of required) {
    const key = `${item.documentId}@${item.version}`;
    if (!selectedMap.has(key)) {
      fail('REQUIRED_VERSION_NOT_SELECTED', `案件必需材料 ${key} 未纳入本次范围`);
    }
  }

  const missingDocuments = [];
  const included = [];
  for (const item of selectedMap.values()) {
    const key = `${item.documentId}@${item.version}`;
    const doc = docIndex.get(key);
    if (!doc) {
      missingDocuments.push({ documentId: item.documentId, version: item.version, reason: 'document-version-not-found' });
      continue;
    }
    if (doc.caseId !== caseRecord.id) {
      missingDocuments.push({ documentId: item.documentId, version: item.version, reason: 'other-case-document' });
      continue;
    }
    included.push(doc);
  }
  included.sort((a, b) => (a.id === b.id ? a.version - b.version : a.id.localeCompare(b.id)));

  for (const doc of included) {
    const seen = new Set();
    for (const { layer, part } of documentParts(doc)) {
      if (seen.has(part.partId)) {
        fail('INVALID_DOCUMENT', `材料 ${doc.id}@${doc.version} 的片段编号 ${part.partId} 在多个内容层重复，无法确定交付依据`);
      }
      seen.add(part.partId);
      if (typeof part.partId !== 'string' || !part.partId) {
        fail('INVALID_DOCUMENT', `材料 ${doc.id}@${doc.version} 存在缺少 partId 的片段`);
      }
      void layer;
    }
  }

  const { protectedTokens, otherCaseTokens } = collectTokens(
    documents,
    caseRecord.id,
    [...selectedMap.values()],
  );

  for (const doc of included) {
    const classification = classificationFor(classifications, doc.id, doc.version);
    const source = { documentId: doc.id, version: doc.version };
    for (const { layer, part } of documentParts(doc)) {
      const resolved = levelFor(classification, part.kind);
      if (resolved.level === 'hold' || resolved.level === 'mask') {
        protectedTokens.push({
          text: part.text ?? '',
          level: resolved.level,
          source: {
            ...source,
            layer,
            partId: part.partId,
            reason: resolved.reason,
          },
        });
      }
    }
  }

  const scrubber = createScrubber({ protectedTokens, otherCaseTokens });
  const reviewDocuments = [];
  const omissions = [];
  const metadataRedactions = [];
  const attachmentSummaries = [];
  const bodyDocuments = [];
  const attachmentContents = [];
  const deliveredParts = new Map();
  const partOutcomes = new Map();

  for (const doc of included) {
    const classification = classificationFor(classifications, doc.id, doc.version);
    const context = { documentId: doc.id, version: doc.version };
    const forbidden = protectedTokens.map(item => item.text);
    const title = sanitizeMetadataValue(scrubber, doc.name ?? '', {
      ...context, field: 'name', redactions: metadataRedactions, forbidden,
    });
    const summary = sanitizeMetadataValue(scrubber, doc.summary ?? '', {
      ...context, field: 'summary', redactions: metadataRedactions, forbidden,
    });
    const headers = normaliseHeaders(doc.headers).map(header => ({
      name: sanitizeMetadataValue(scrubber, header.name, {
        ...context, field: 'headers.name', redactions: metadataRedactions,
        forbidden, track: true,
      }),
      value: sanitizeMetadataValue(scrubber, header.value, {
        ...context, field: 'headers.value', redactions: metadataRedactions,
        forbidden, track: true,
      }),
    }));
    const citations = sanitizeCitations(
      scrubber,
      normaliseCitations(doc.citations),
      { ...context, fieldBase: 'citations', forbidden },
      metadataRedactions,
    );

    const reviewLayers = { visible: [], machine: [] };
    const attachmentLayers = { visible: [], machine: [] };
    const counts = { delivered: 0, masked: 0, withheld: 0 };

    for (const layer of LAYERS) {
      for (const part of doc[layer] ?? []) {
        const resolved = levelFor(classification, part.kind);
        const basis = basisFor(resolved.level, resolved.reason, resolved.applied);
        const key = partKey(doc.id, doc.version, layer, part.partId);
        const requiredHere = required.some(item =>
          item.documentId === doc.id && item.version === doc.version && item.partId === part.partId);

        if (part.caseId && part.caseId !== caseRecord.id) {
          const omission = {
            documentId: doc.id,
            version: doc.version,
            layer,
            partId: part.partId,
            kind: part.kind,
            required: requiredHere,
            reason: 'other-case-content',
            level: 'hold',
            basis,
          };
          omissions.push(omission);
          reviewLayers[layer].push({
            partId: part.partId,
            kind: part.kind,
            level: 'hold',
            disclosure: 'withheld',
            text: null,
            reason: omission.reason,
            basis,
            required: requiredHere,
          });
          counts.withheld += 1;
          continue;
        }

        if (resolved.level === 'hold') {
          const omission = {
            documentId: doc.id,
            version: doc.version,
            layer,
            partId: part.partId,
            kind: part.kind,
            required: requiredHere,
            reason: resolved.reason === 'classification' ? 'withheld-by-classification' : resolved.reason,
            level: 'hold',
            basis,
          };
          omissions.push(omission);
          reviewLayers[layer].push({
            partId: part.partId,
            kind: part.kind,
            level: 'hold',
            disclosure: 'withheld',
            text: null,
            reason: omission.reason,
            basis,
            required: requiredHere,
          });
          counts.withheld += 1;
          continue;
        }

        if (resolved.level === 'mask') {
          const contamination = forbiddenMatches(part.text ?? '', protectedTokens, { skipToken: part.text ?? '' });
          if (contamination.some(match => match.level === 'hold')) {
            const omission = {
              documentId: doc.id,
              version: doc.version,
              layer,
              partId: part.partId,
              kind: part.kind,
              required: requiredHere,
              reason: 'masked-part-contains-withheld-content',
              level: 'hold',
              basis,
              contaminatingSources: contamination.map(match => match.source ?? null).filter(Boolean),
            };
            omissions.push(omission);
            reviewLayers[layer].push({
              partId: part.partId,
              kind: part.kind,
              level: 'hold',
              disclosure: 'withheld',
              text: null,
              reason: omission.reason,
              basis,
              required: requiredHere,
            });
            counts.withheld += 1;
          } else {
            const masked = maskPartText(part.text ?? '', protectedTokens.map(item => item.text));
            const delivered = {
              partId: part.partId,
              kind: part.kind,
              text: masked.text,
              disclosure: 'masked',
            };
            reviewLayers[layer].push({
              ...delivered,
              level: 'mask',
              reason: 'classification',
              basis,
              required: requiredHere,
              replacements: masked.replacements,
            });
            attachmentLayers[layer].push(delivered);
            deliveredParts.set(key, { status: 'masked', disclosure: 'masked' });
            partOutcomes.set(`${doc.id}@${doc.version}#${part.partId}`, {
              status: 'masked',
              reason: 'masked-by-classification',
              basis,
              // 整段只剩占位符时，即使分类允许脱敏，也无法支撑账目解释；
              // 不能把这种交付当作“实质交付”。
              substantive: !masked.whole,
            });
            counts.masked += 1;
          }
          continue;
        }

        // visible：获准原样交付，但不得夹带暂扣/脱敏内容或其他项目内容。
        const contamination = forbiddenMatches(part.text ?? '', protectedTokens);
        if (contamination.length > 0) {
          const omission = {
            documentId: doc.id,
            version: doc.version,
            layer,
            partId: part.partId,
            kind: part.kind,
            required: requiredHere,
            reason: reasonForMatches(contamination),
            level: 'hold',
            basis,
            contaminatingSources: contamination.map(match => match.source ?? null).filter(Boolean),
          };
          omissions.push(omission);
          reviewLayers[layer].push({
            partId: part.partId,
            kind: part.kind,
            level: 'hold',
            disclosure: 'withheld',
            text: null,
            reason: omission.reason,
            basis,
            required: requiredHere,
          });
          counts.withheld += 1;
          continue;
        }

        const delivered = {
          partId: part.partId,
          kind: part.kind,
          text: part.text ?? '',
          disclosure: 'visible',
        };
        partOutcomes.set(`${doc.id}@${doc.version}#${part.partId}`, {
          status: 'delivered',
          reason: 'delivered-verbatim',
          basis,
        });
        reviewLayers[layer].push({
          ...delivered,
          level: 'visible',
          reason: 'classification',
          basis,
          required: requiredHere,
        });
        attachmentLayers[layer].push(delivered);
        deliveredParts.set(key, { status: 'delivered', disclosure: 'visible' });
        counts.delivered += 1;
      }
    }

    const attachmentId = `ATT-${doc.id}-v${doc.version}`;
    const attachmentContent = {
      schema: ATTACHMENT_SCHEMA,
      documentId: doc.id,
      version: doc.version,
      layers: attachmentLayers,
    };
    const attachmentHash = sha256(attachmentContent);
    const filename = safeAttachmentName(doc.id, doc.version);
    const attachmentSummary = {
      attachmentId,
      documentId: doc.id,
      version: doc.version,
      filename,
      mediaType: 'application/vnd.med-dispute.attachment+json',
      sha256: attachmentHash,
      parts: { visible: attachmentLayers.visible.length, machine: attachmentLayers.machine.length },
    };
    attachmentSummaries.push(attachmentSummary);
    attachmentContents.push({ ...attachmentSummary, content: attachmentContent });

    const newerVersions = documents
      .filter(other => other.id === doc.id && other.caseId === caseRecord.id && other.version > doc.version)
      .map(other => other.version)
      .sort((a, b) => a - b);

    reviewDocuments.push({
      documentId: doc.id,
      version: doc.version,
      name: title,
      summary,
      headers,
      citations,
      layers: reviewLayers,
      counts,
      classification: classification
        ? { classes: classification.classes, notices: classification.applied }
        : { classes: {}, notices: [] },
      newerVersions,
    });

    bodyDocuments.push({
      documentId: doc.id,
      version: doc.version,
      title,
      summary,
      headers,
      citations,
      attachment: {
        attachmentId,
        filename,
        mediaType: attachmentSummary.mediaType,
        sha256: attachmentHash,
      },
      disclosure: {
        visibleParts: counts.delivered,
        maskedParts: counts.masked,
        withheldParts: counts.withheld,
      },
      newerVersions,
    });
  }

  for (const missing of missingDocuments) {
    omissions.push({
      documentId: missing.documentId,
      version: missing.version,
      layer: null,
      partId: null,
      kind: null,
      required: required.some(item => item.documentId === missing.documentId && item.version === missing.version),
      reason: missing.reason,
      level: 'hold',
      basis: { level: 'hold', reason: missing.reason, notices: [] },
    });
  }

  const requiredChecklist = required.map(item => {
    const doc = docIndex.get(`${item.documentId}@${item.version}`);
    if (!doc || doc.caseId !== caseRecord.id) {
      const reason = !doc ? 'document-version-not-found' : 'other-case-document';
      return {
        ...item,
        status: 'missing',
        reason,
        basis: { level: 'hold', reason, notices: [] },
      };
    }
    const outcome = partOutcomes.get(`${item.documentId}@${item.version}#${item.partId}`);
    if (outcome) {
      return {
        ...item,
        status: outcome.status,
        reason: outcome.reason,
        basis: outcome.basis,
        ...(outcome.substantive === undefined ? {} : { substantive: outcome.substantive }),
      };
    }
    const omission = omissions.find(o =>
      o.documentId === item.documentId && o.version === item.version && o.partId === item.partId);
    if (omission) {
      return {
        ...item,
        status: 'held',
        reason: omission.reason,
        basis: omission.basis,
      };
    }
    return {
      ...item,
      status: 'missing',
      reason: 'part-not-found',
      basis: { level: 'hold', reason: 'part-not-found', notices: [] },
    };
  });

  const satisfied = requiredChecklist.filter(item => item.status === 'delivered').length;
  const maskedRequired = requiredChecklist.filter(item => item.status === 'masked').length;
  const heldRequired = requiredChecklist.filter(item => item.status === 'held').length;
  const missingRequired = requiredChecklist.filter(item => item.status === 'missing').length;
  const substantiveRequired = requiredChecklist.filter(item =>
    item.status === 'delivered' || (item.status === 'masked' && item.substantive !== false)).length;
  const complete = substantiveRequired === required.length;

  const reductions = requiredChecklist
    .filter(item => item.status !== 'delivered' &&
      !(item.status === 'masked' && item.substantive !== false))
    .map(item => ({
      key: requiredKey(item),
      documentId: item.documentId,
      version: item.version,
      partId: item.partId,
      status: item.status,
      reason: item.status === 'masked' && item.substantive === false
        ? 'masked-without-substantive-content'
        : item.reason,
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const omissionKeys = reductions.map(item => item.key);

  const scopeHash = sha256({
    caseId: caseRecord.id,
    party: caseRecord.party,
    purpose: caseRecord.purpose,
    selected: [...selectedMap.values()].sort((a, b) =>
      `${a.documentId}@${a.version}`.localeCompare(`${b.documentId}@${b.version}`)),
    required: required.map(item => requiredKey(item)).sort(),
    omissionKeys,
  });

  const matchingAcceptance = !complete
    ? acceptances
        .filter(acceptance =>
          acceptance.caseId === caseRecord.id &&
          acceptance.party === caseRecord.party &&
          acceptance.purpose === caseRecord.purpose &&
          acceptance.scopeHash === scopeHash &&
          canonicalJson([...acceptance.omissionKeys].sort()) === canonicalJson(omissionKeys))
        .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] ?? null
    : null;

  const scopeReduction = {
    required: !complete,
    accepted: Boolean(matchingAcceptance),
    acceptanceId: matchingAcceptance?.id ?? null,
    acceptedBy: matchingAcceptance?.acceptedBy ?? null,
    acceptedAt: matchingAcceptance?.at ?? null,
    note: matchingAcceptance?.note ?? null,
    reductions,
  };

  const completeness = {
    status: complete ? 'complete' : 'incomplete',
    complete,
    requiredTotal: required.length,
    deliveredRequired: satisfied,
    maskedRequired,
    substantiveRequired,
    withheldRequired: heldRequired,
    missingRequired,
    withheldParts: omissions.length,
    declarations: complete
      ? (maskedRequired > 0
        ? ['本包包含案件要求的全部片段；其中部分片段按分类记录脱敏交付。']
        : ['本包包含案件要求的全部片段，均按分类记录原样交付。'])
      : ['本包不完整：部分用于说明结论的片段未作实质交付，不得按完整材料对待。'],
  };

  const recipient = { party: caseRecord.party, purpose: caseRecord.purpose };
  const content = {
    schema: BODY_SCHEMA,
    caseId: caseRecord.id,
    recipient,
    purpose: caseRecord.purpose,
    completeness,
    scopeReduction: {
      required: scopeReduction.required,
      accepted: scopeReduction.accepted,
      acceptanceId: scopeReduction.acceptanceId,
      acceptedBy: scopeReduction.acceptedBy,
      acceptedAt: scopeReduction.acceptedAt,
      note: scopeReduction.note,
    },
    documents: bodyDocuments,
    omissions: omissions.map(omission => ({
      documentId: omission.documentId,
      version: omission.version,
      layer: omission.layer,
      partId: omission.partId,
      kind: omission.kind,
      required: omission.required,
      reason: omission.reason,
      disclosure: 'withheld',
    })),
    metadataRedactions,
  };

  // 哈希覆盖收件方实际看到的正文与附件指纹；正文中不包含随时间变化的字段，
  // 同一份材料与范围重复构建必须得到同一哈希，批准才能绑定“当时核过的内容”，
  // 收件方也能自行重算校验。
  const contentHash = computeContentHash(content, attachmentContents);

  const blockers = [];
  if (!complete && !matchingAcceptance) {
    blockers.push({
      code: 'SCOPE_ACCEPTANCE_REQUIRED',
      message: '案件必需片段未能原样交付；只有调解方明确接受该用途下的范围缩减，才能提交明确标为不完整的材料。',
      omissionKeys,
    });
  }

  const warnings = [];
  for (const doc of reviewDocuments) {
    if (doc.newerVersions.length > 0) {
      warnings.push({
        code: 'NEWER_VERSION_AVAILABLE',
        documentId: doc.documentId,
        selectedVersion: doc.version,
        newerVersions: doc.newerVersions,
        message: `材料 ${doc.documentId} 存在较新版本（${doc.newerVersions.join('、')}），当前包仍按案件版本 ${doc.version} 构建。`,
      });
    }
  }
  if (metadataRedactions.length > 0) {
    warnings.push({
      code: 'METADATA_REDACTED',
      message: '标题、摘要、页眉或引用标题中含受限标识，已按分类口径清洗；这些位置也属于交付内容。',
      count: metadataRedactions.length,
    });
  }

  const sourceFingerprint = sha256({
    documents: included.map(doc => ({ id: doc.id, version: doc.version, hash: sha256(doc) })),
    classifications: included.map(doc => {
      const classification = classificationFor(classifications, doc.id, doc.version);
      return {
        documentId: doc.id,
        version: doc.version,
        notices: classification?.applied ?? [],
        classes: classification?.classes ?? {},
      };
    }),
  });

  return {
    caseId: caseRecord.id,
    party: caseRecord.party,
    purpose: caseRecord.purpose,
    selected: [...selectedMap.values()].sort((a, b) =>
      `${a.documentId}@${a.version}`.localeCompare(`${b.documentId}@${b.version}`)),
    required,
    documents: reviewDocuments,
    omissions,
    metadataRedactions,
    missingDocuments,
    requiredChecklist,
    completeness,
    reductions,
    omissionKeys,
    scopeHash,
    scopeReduction,
    matchingAcceptance,
    content,
    attachments: attachmentContents,
    contentHash,
    sourceFingerprint,
    // 仅用于服务端的泄漏自检，绝不进入收件方视图、回执或普通查询。
    // 过短的原文无法可靠区分，容易造成误报；暂扣判定本身不依赖此列表。
    forbiddenTokens: [...new Set(protectedTokens.map(item => item.text).filter(text => text && text.length >= 4))],
    blockers,
    warnings,
    canApprove: blockers.length === 0,
  };
}

export function buildRecipientView(candidate) {
  return {
    schema: PACKET_SCHEMA,
    packetId: null,
    contentHash: candidate.contentHash,
    body: candidate.content,
    attachments: candidate.attachments.map(item => ({
      attachmentId: item.attachmentId,
      documentId: item.documentId,
      version: item.version,
      filename: item.filename,
      mediaType: item.mediaType,
      sha256: item.sha256,
      content: item.content,
    })),
    manifest: {
      selected: candidate.selected,
      required: candidate.required,
      omissionKeys: candidate.omissionKeys,
      scopeHash: candidate.scopeHash,
      completeness: candidate.completeness,
    },
  };
}

/**
 * 生成回执正文/附件，遵循同一结构化约定。回执只描述实际交付的版本和完整程度，
 * 不包含暂扣内容或审核员依据。
 */
export function buildReceipt({ envelope, packet, receiptId, openedAt, externalNoticeId = null }) {
  const snapshot = envelope.deliveredSnapshot ?? envelope.submittedSnapshot;
  if (!snapshot) fail('RECEIPT_WITHOUT_SNAPSHOT', '回执缺少已交付快照', undefined, 409);
  return {
    schema: RECEIPT_SCHEMA,
    receiptId,
    envelopeId: envelope.id,
    packetId: packet?.id ?? envelope.packetId,
    externalNoticeId,
    caseId: envelope.caseId,
    party: envelope.party,
    purpose: envelope.purpose,
    status: 'opened',
    openedAt,
    contentHash: snapshot.contentHash,
    scopeHash: snapshot.scopeHash,
    versions: snapshot.selected.map(item => `${item.documentId}@${item.version}`),
    completeness: snapshot.completeness,
    scopeReduction: snapshot.scopeReduction,
    delivered: {
      body: snapshot.content,
      attachments: snapshot.attachments.map(item => ({
        attachmentId: item.attachmentId,
        documentId: item.documentId,
        version: item.version,
        filename: item.filename,
        mediaType: item.mediaType,
        sha256: item.sha256,
        content: item.content,
      })),
    },
    notice: '本回执仅证明对应签收号下实际开放的版本与完整程度；暂存状态不构成签收。',
  };
}

/**
 * 按签收号核对：重算正文哈希与每个附件的哈希。
 * 只读取回执里实际交付的内容，不接触任何暂扣材料。
 */
export function verifyReceipt(receipt) {
  const attachments = receipt.delivered?.attachments ?? [];
  const recomputed = computeContentHash(receipt.delivered?.body, attachments);
  const attachmentChecks = attachments.map(attachment => ({
    attachmentId: attachment.attachmentId,
    documentId: attachment.documentId,
    version: attachment.version,
    ok: sha256(attachment.content) === attachment.sha256,
  }));
  const contentHashMatches = recomputed === receipt.contentHash;
  return {
    ok: contentHashMatches && attachmentChecks.every(check => check.ok),
    contentHashMatches,
    recomputedContentHash: recomputed,
    recordedContentHash: receipt.contentHash,
    attachmentChecks,
  };
}

export function assertNoHeldText(serialized, forbiddenTokens) {
  const haystack = typeof serialized === 'string' ? serialized : canonicalJson(serialized);
  const hit = forbiddenTokens.find(token => token && haystack.includes(token));
  if (hit) fail('LEAK_DETECTED', '序列化结果包含不应外送的内容', undefined, 500);
  return true;
}

export { PLACEHOLDERS };
