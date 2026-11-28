/**
 * 脱敏与元数据清洗。
 *
 * 规则：
 * - 分类为 mask 的片段不会原样出现；能识别的联络方式/标识逐个替换，识别不了
 *   结构的整段替换，避免“脱敏”后仍带出原文。
 * - 分类为 hold 的片段完全不出现在包、预览、回执或普通查询里，只保留定位信息
 *   （文档、版本、片段编号、字段类别、依据的分类通知）。
 * - 标题、摘要、页眉、引用标题同样是外送内容，必须按同样口径清洗。附件名不用
 *   来源提供的名称，而由材料编号生成，避免文件名夹带其他项目信息。
 */

const CONTACT_EMAIL = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const PHONE = /\+?\d[\d\s()（）-]{6,}\d/g;
const IDENTIFIER = /\b(?:SIM|MRN|ID|ACCT|ACC|PAY|CARD|CASE|FEE)[-_]?[A-Z0-9][A-Z0-9_-]{2,}\b/gi;
const GENERIC_CODE = /\b[A-Z]{2,}[_-][A-Z0-9][A-Z0-9_-]{2,}\b/g;

export const PLACEHOLDERS = Object.freeze({
  mask: '[已按分类记录脱敏]',
  hold: '[暂扣内容已移除]',
  crossCase: '[非本案内容已移除]',
});

/** 从一段文字里提取可识别的敏感标识，供跨案/跨片段清洗使用。 */
export function extractSensitiveTokens(text) {
  if (typeof text !== 'string') return [];
  const tokens = new Set();
  for (const pattern of [CONTACT_EMAIL, PHONE, IDENTIFIER, GENERIC_CODE]) {
    for (const match of text.matchAll(pattern)) {
      const token = match[0].trim();
      if (token.length >= 4) tokens.add(token);
    }
  }
  return [...tokens];
}

function isMeaningfullyChanged(before, after) {
  return before.replace(/\s+/g, '') !== after.replace(/\s+/g, '');
}

function replacePatterns(text, placeholder) {
  let count = 0;
  let output = String(text);
  for (const pattern of [CONTACT_EMAIL, PHONE, IDENTIFIER, GENERIC_CODE]) {
    output = output.replace(pattern, () => {
      count += 1;
      return placeholder;
    });
  }
  return { text: output, count };
}

/**
 * 逐段脱敏：保留可读结构，敏感标识替换。
 * 若替换后仍包含原文（例如 token 恰好就是整段文字，或原文无可识别结构），
 * 整段替换，绝不让 mask 内容原样通过。
 */
export function maskPartText(text, forbidden = []) {
  if (typeof text !== 'string') return { text: PLACEHOLDERS.mask, replacements: 0, whole: true };
  const replaced = replacePatterns(text, '[已脱敏]');
  if (replaced.count === 0) {
    return { text: PLACEHOLDERS.mask, replacements: 0, whole: true };
  }
  const leaked = forbidden.some(token => token && replaced.text.includes(token));
  // 去掉占位符后若不再有可读内容（例如整段就是一个标识），整段替换。
  const residual = replaced.text
    .replace(/\[已脱敏\]/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
  if (leaked || !isMeaningfullyChanged(text, replaced.text) || residual.length === 0) {
    return { text: PLACEHOLDERS.mask, replacements: replaced.count, whole: true };
  }
  return { text: replaced.text, replacements: replaced.count, whole: false };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 生成一个清洗器。保护词来自：
 * - 所有暂扣片段原文（防止摘要/标题/引用标题复述）
 * - 所有脱敏片段原文（按脱敏处理）
 * - 其他案件材料中的可识别敏感标识（防止其他项目内容夹带）
 *
 * 暂扣词很长时会逐步从边界截短匹配，宁可多遮蔽一点，也不把长句原样漏出。
 */
export function createScrubber({ protectedTokens = [], otherCaseTokens = [] } = {}) {
  const exactRules = [];
  const seen = new Set();
  for (const item of protectedTokens) {
    const token = typeof item === 'string' ? item : item?.text;
    if (typeof token !== 'string') continue;
    const trimmed = token.trim();
    if (trimmed.length < 3 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    exactRules.push({
      token: trimmed,
      placeholder: item?.level === 'mask' ? '[已脱敏]' : PLACEHOLDERS.hold,
      kind: item?.level === 'mask' ? 'masked-token' : 'held-token',
      level: item?.level === 'mask' ? 'mask' : 'hold',
    });
  }
  exactRules.sort((a, b) => b.token.length - a.token.length);

  const other = [...new Set(otherCaseTokens.filter(t => typeof t === 'string' && t.trim().length >= 4))];

  function scrub(text, { skipToken = null } = {}) {
    if (typeof text !== 'string') return { text, changes: [] };
    let output = text;
    const changes = [];
    for (const rule of exactRules) {
      if (rule.token === skipToken) continue;
      if (!output.includes(rule.token)) continue;
      output = output.replace(new RegExp(escapeRegExp(rule.token), 'g'), rule.placeholder);
      changes.push({ type: rule.kind, count: 1 });
    }
    for (const token of other) {
      if (token === skipToken) continue;
      // 跨案片段/标题可能较长；长句按核心片段（前 16 字）也要挡住。
      const probes = new Set([token]);
      if (token.length > 16) probes.add(token.slice(0, 16));
      let touched = false;
      for (const probe of probes) {
        if (!output.includes(probe)) continue;
        output = output.replace(new RegExp(escapeRegExp(probe), 'g'), PLACEHOLDERS.crossCase);
        touched = true;
      }
      if (touched) changes.push({ type: 'other-case-token', count: 1 });
    }
    const generic = replacePatterns(output, '[已脱敏]');
    if (generic.count > 0) {
      output = generic.text;
      changes.push({ type: 'identifier-pattern', count: generic.count });
    }
    return { text: output, changes };
  }

  return { scrub };
}

export function sanitizeMetadataText(scrubber, text, skipToken = null) {
  if (text === null || text === undefined) return { value: null, changes: [] };
  return scrubber.scrub(String(text), { skipToken });
}

export function safeAttachmentName(documentId, version) {
  const id = String(documentId).replace(/[^A-Za-z0-9_-]/g, '_');
  return `${id}-v${version}.json`;
}
