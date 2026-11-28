/**
 * 来源分类记录的确定。
 *
 * 分类由来源工作人员提交（classification-notices）。同一材料版本可能有多份通知：
 * - supersedes 表示后一份替代前一份；可以形成链。
 * - 不同通知分别给字段定级，未提及的字段沿用其替代/前置通知的定级。
 * - 分类决定与收件台状态无关；收件台不得改写分类。
 * - 指向不存在的材料版本，或错误的替代关系，一律拒绝，避免把不可核实的定级
 *   默默当成可披露。
 */

export const DISCLOSURE_LEVELS = Object.freeze(['visible', 'mask', 'hold']);

export function normaliseClasses(classes, context = '') {
  if (!classes || typeof classes !== 'object' || Array.isArray(classes)) {
    throw new TypeError(`分类记录 ${context} 的 classes 应为对象`);
  }
  const out = {};
  for (const [kind, level] of Object.entries(classes)) {
    if (!DISCLOSURE_LEVELS.includes(level)) {
      throw new TypeError(`分类记录 ${context} 的 ${kind} 使用了未知等级 ${level}`);
    }
    out[kind] = level;
  }
  return out;
}

function noticeKey(notice) {
  return `${notice.document}@${notice.version}`;
}

function documentKey(document) {
  return `${document.id}@${document.version}`;
}

/**
 * 计算每个材料版本最终生效的字段分类。
 * @param {Array} notices 分类通知
 * @param {Array} documents 材料版本
 * @returns {Map<string, {classes: object, applied: string[], layers: object}>}
 */
export function resolveClassifications(notices, documents) {
  const versions = new Map();
  for (const doc of documents) {
    const key = documentKey(doc);
    if (versions.has(key)) {
      throw new TypeError(`材料 ${doc.id} 版本 ${doc.version} 重复`);
    }
    versions.set(key, doc);
  }

  const byId = new Map();
  for (const notice of notices) {
    if (!notice || typeof notice.notice !== 'string') {
      throw new TypeError('分类记录缺少 notice 编号');
    }
    if (byId.has(notice.notice)) {
      throw new TypeError(`分类记录编号 ${notice.notice} 重复`);
    }
    byId.set(notice.notice, notice);
  }

  const chains = new Map();
  for (const notice of notices) {
    if (!versions.has(noticeKey(notice))) {
      throw new TypeError(`分类记录 ${notice.notice} 指向不存在的材料 ${notice.document} 版本 ${notice.version}`);
    }
    if (notice.supersedes !== undefined) {
      const previous = byId.get(notice.supersedes);
      if (!previous) {
        throw new TypeError(`分类记录 ${notice.notice} 替代了不存在的记录 ${notice.supersedes}`);
      }
      if (noticeKey(previous) !== noticeKey(notice)) {
        throw new TypeError(`分类记录 ${notice.notice} 不能替代另一材料版本的记录 ${notice.supersedes}`);
      }
      if (previous.supersedes) {
        // 允许链式替代，但链上每一环都要指向同一材料版本，并在下方检测环。
        const seen = new Set([notice.notice]);
        let cursor = previous;
        while (cursor?.supersedes) {
          if (seen.has(cursor.supersedes)) {
            throw new TypeError(`分类记录 ${notice.notice} 的替代链存在环`);
          }
          seen.add(cursor.supersedes);
          cursor = byId.get(cursor.supersedes);
        }
      }
      const chain = chains.get(notice.notice) ?? [];
      chains.set(notice.notice, [...chain, notice.supersedes]);
    }
  }

  // supersededBy：任何被替代的通知都不再生效。
  const supersededBy = new Map();
  for (const notice of notices) {
    if (notice.supersedes) {
      supersededBy.set(notice.supersedes, notice.notice);
    }
  }
  // 环检测：沿 supersedes 走，超过记录数即说明有环。
  for (const notice of notices) {
    const seen = new Set();
    let cursor = notice;
    while (cursor) {
      if (seen.has(cursor.notice)) {
        throw new TypeError(`分类记录替代链存在环：${notice.notice}`);
      }
      seen.add(cursor.notice);
      cursor = cursor.supersedes ? byId.get(cursor.supersedes) : undefined;
    }
  }

  const result = new Map();
  for (const [key, doc] of versions) {
    const active = notices.filter(notice => noticeKey(notice) === key && !supersededBy.has(notice.notice));
    if (active.length === 0) continue;

    // 每条生效记录都展开自己的替代链（旧的先应用，新记录覆盖同字段）。
    // 多条互不替代的生效记录只在字段不重叠或定级一致时合并；否则来源没有给出唯一定级。
    let classes = {};
    const applied = [];
    for (const terminal of active) {
      const lineage = [];
      let cursor = terminal;
      while (cursor) {
        lineage.unshift(cursor);
        cursor = cursor.supersedes ? byId.get(cursor.supersedes) : undefined;
      }
      // 链内是明确的先后替代，后一份覆盖同一字段。
      const lineageClasses = {};
      for (const notice of lineage) {
        Object.assign(lineageClasses, normaliseClasses(notice.classes, notice.notice));
        if (!applied.includes(notice.notice)) applied.push(notice.notice);
      }
      // 链与链之间没有替代关系；同一字段定级不同即来源未给出唯一定级。
      for (const [kind, level] of Object.entries(lineageClasses)) {
        if (classes[kind] !== undefined && classes[kind] !== level) {
          throw new TypeError(
            `材料 ${doc.id} 版本 ${doc.version} 的字段 ${kind} 存在冲突定级：` +
            `${classes[kind]} 与 ${level}（${terminal.notice}）`
          );
        }
        classes[kind] = level;
      }
    }
    result.set(key, {
      classes,
      applied,
      layers: { visible: { ...classes }, machine: { ...classes } },
    });
  }
  return result;
}

export function classificationFor(resolved, documentId, version) {
  return resolved.get(`${documentId}@${version}`);
}
