import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from './errors.js';
import { Store } from './store.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC_DIR = resolve(ROOT, 'public');
const MAX_BODY = 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  });
  res.end(body);
}

function error(res, err) {
  if (err instanceof DomainError) {
    json(res, err.status ?? 400, {
      error: { code: err.code, message: err.message, details: err.details ?? null },
    });
    return;
  }
  if (err instanceof TypeError) {
    json(res, 400, { error: { code: 'INVALID_INPUT', message: err.message } });
    return;
  }
  console.error(err);
  json(res, 500, { error: { code: 'INTERNAL', message: '内部错误' } });
}

async function readBody(req) {
  const type = req.headers['content-type'] ?? '';
  if (!type.includes('application/json')) {
    throw new DomainError('UNSUPPORTED_MEDIA_TYPE', '仅接受 application/json', undefined, 415);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new DomainError('PAYLOAD_TOO_LARGE', '请求体过大', undefined, 413);
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DomainError('INVALID_JSON', '请求体不是合法 JSON');
  }
}

function actorOf(req) {
  // 本机演练：角色取自受控请求头，仅用于区分操作人，不构成真实认证。
  const role = String(req.headers['x-actor'] ?? 'reviewer');
  return role.slice(0, 64).replace(/[^\w一-龥.@:-]/g, '') || 'anon';
}

function query(url) {
  const out = {};
  for (const [key, value] of url.searchParams) out[key] = value;
  return out;
}

function parseVersion(value) {
  const version = Number(value);
  if (!Number.isInteger(version) || version < 1) {
    throw new DomainError('INVALID_VERSION', '版本号必须为正整数');
  }
  return version;
}

export function createHandler(store) {
  return async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://local.invalid');
      const path = url.pathname;
      const method = req.method ?? 'GET';
      const parts = path.split('/').filter(Boolean);

      if (path.startsWith('/api/')) {
        return await routeApi(store, req, res, method, parts, url);
      }
      if (method !== 'GET' && method !== 'HEAD') {
        return json(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '不支持的方法' } });
      }
      return await serveStatic(req, res, path);
    } catch (err) {
      return error(res, err);
    }
  };
}

async function serveStatic(req, res, pathname) {
  let relative;
  try {
    relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.replace(/^\/+/, ''));
  } catch {
    return json(res, 400, { error: { code: 'INVALID_PATH', message: '路径编码不合法' } });
  }
  if (relative.includes('\0')) {
    return json(res, 400, { error: { code: 'INVALID_PATH', message: '路径不合法' } });
  }
  const target = resolve(join(PUBLIC_DIR, normalize(relative)));
  // 只允许 public 目录内的文件；目录本身由 readFile 报错转为 404。
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + '/')) {
    return json(res, 403, { error: { code: 'FORBIDDEN', message: '不允许访问' } });
  }
  let data;
  try {
    data = await readFile(target);
  } catch {
    return json(res, 404, { error: { code: 'NOT_FOUND', message: '未找到资源' } });
  }
  const type = MIME[extname(target)] ?? 'application/octet-stream';
  res.writeHead(200, {
    'content-type': type,
    'content-length': data.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

async function routeApi(store, req, res, method, parts, url) {
  const [, resource, ...rest] = parts;
  const actor = actorOf(req);

  if (resource === 'health' && method === 'GET') {
    return json(res, 200, { ok: true, service: 'dispute-release-dlp' });
  }

  if (resource === 'cases') {
    if (rest.length === 0 && method === 'GET') {
      return json(res, 200, {
        cases: store.cases.map(item => {
          const candidate = store.candidateFor(item.id);
          return {
            id: item.id,
            party: item.party,
            purpose: item.purpose,
            selected: candidate.selected,
            completeness: candidate.completeness.status,
            requiredTotal: candidate.completeness.requiredTotal,
            deliveredRequired: candidate.completeness.deliveredRequired,
            blockers: candidate.blockers.map(blocker => blocker.code),
          };
        }),
      });
    }
    if (rest.length === 1 && method === 'GET') {
      return json(res, 200, store.caseReviewView(rest[0]));
    }
    if (rest.length === 1 && method === 'PATCH') {
      const body = await readBody(req);
      const patch = {};
      if (body.party !== undefined) patch.party = String(body.party);
      if (body.purpose !== undefined) patch.purpose = String(body.purpose);
      if (body.required !== undefined) patch.required = body.required;
      if (body.selected !== undefined) patch.selected = body.selected;
      const result = store.changeCase(rest[0], patch, { actor });
      return json(res, 200, {
        case: store.caseReviewView(rest[0]).case,
        results: result.results.map(item => ({
          action: item.action,
          envelope: item.envelope?.id ?? null,
          reasons: item.reasons ?? [],
          followUp: item.followUp?.id ?? null,
        })),
      });
    }
    if (rest.length === 2 && rest[1] === 'preview' && method === 'GET') {
      return json(res, 200, { preview: store.deliveryPreview(rest[0]) });
    }
    if (rest.length === 2 && rest[1] === 'acceptance' && method === 'POST') {
      const body = await readBody(req);
      const acceptance = store.recordAcceptance(rest[0], {
        actor: body.actor ?? actor,
        note: body.note ?? '',
        selected: body.selected ?? null,
      });
      return json(res, 201, { acceptance });
    }
    if (rest.length === 2 && rest[1] === 'reviews' && method === 'POST') {
      const body = await readBody(req);
      const review = store.createReview(rest[0], {
        selected: body.selected ?? null,
        actor,
        note: body.note ?? '',
      });
      return json(res, 201, { review: publicReview(review) });
    }
  }

  if (resource === 'reviews' && rest.length === 2 && method === 'GET') {
    return json(res, 200, { review: publicReview(store.reviewById(rest[0])) });
  }
  if (resource === 'reviews' && rest.length === 2 && rest[1] === 'scope' && method === 'PATCH') {
    const body = await readBody(req);
    const review = store.updateReviewScope(rest[0], {
      selected: body.selected,
      actor,
      note: body.note,
    });
    return json(res, 200, { review: publicReview(review) });
  }
  if (resource === 'reviews' && rest.length === 2 && rest[1] === 'approve' && method === 'POST') {
    const body = await readBody(req);
    const review = store.approveReview(rest[0], {
      actor,
      acknowledgedWarnings: body.acknowledgedWarnings ?? [],
    });
    return json(res, 200, { review: publicReview(review) });
  }

  if (resource === 'packets' && rest.length === 0 && method === 'POST') {
    const body = await readBody(req);
    if (!body.caseId) throw new DomainError('INVALID_INPUT', '缺少 caseId');
    const { packet, envelope } = store.createPacket(body.caseId, {
      reviewId: body.reviewId,
      actor,
    });
    return json(res, 201, {
      packet: store.presentPacket(packet),
      envelope: store.presentEnvelope(envelope),
    });
  }
  if (resource === 'packets' && rest.length === 2 && rest[1] === 'submit' && method === 'POST') {
    const body = await readBody(req);
    const result = store.submitPacket(rest[0], { actor, note: body.note ?? '' });
    return json(res, 200, {
      packet: store.presentPacket(result.packet),
      envelope: store.presentEnvelope(result.envelope),
    });
  }
  if (resource === 'packets' && rest.length === 2 && rest[1] === 'export' && method === 'GET') {
    return json(res, 200, store.exportPacket(rest[0]));
  }
  if (resource === 'packets' && rest.length === 1 && method === 'GET') {
    const packet = store.packetById(rest[0]);
    return json(res, 200, { packet: store.presentPacket(packet) });
  }

  if (resource === 'envelopes' && rest.length === 2 && rest[1] === 'notices' && method === 'POST') {
    const body = await readBody(req);
    const result = store.ingestReceiverNotice({
      id: body.id,
      envelope: rest[0],
      status: body.status,
      at: body.at,
      caseId: body.caseId,
      party: body.party,
      reason: body.reason,
      note: body.note,
    }, { actor });
    return json(res, 200, {
      notice: result.notice,
      envelope: store.presentEnvelope(result.envelope),
      receipt: result.receipt ? store.receiptView(result.receipt.receiptId) : null,
      duplicate: Boolean(result.duplicate ?? result.duplicateOpen),
    });
  }
  if (resource === 'envelopes' && rest.length === 2 && rest[1] === 'recheck' && method === 'POST') {
    const body = await readBody(req);
    const result = store.recheckEnvelope(rest[0], { actor, note: body.note ?? '' });
    return json(res, 200, {
      envelope: store.presentEnvelope(result.envelope),
      rechecked: result.rechecked,
      reasons: result.reasons ?? [],
    });
  }
  if (resource === 'envelopes' && rest.length === 1 && method === 'GET') {
    return json(res, 200, { envelope: store.presentEnvelope(store.envelopeById(rest[0])) });
  }

  if (resource === 'receipts' && rest.length === 1 && method === 'GET') {
    return json(res, 200, { receipt: store.receiptView(rest[0]) });
  }

  if (resource === 'classifications' && method === 'POST') {
    const body = await readBody(req);
    const result = store.addClassificationNotice(body.notice ?? body, { actor });
    return json(res, 201, {
      result: {
        results: result.results.map(item => ({
          action: item.action,
          envelope: item.envelope?.id ?? null,
          reasons: item.reasons ?? [],
          followUp: item.followUp?.id ?? null,
        })),
      },
    });
  }

  if (resource === 'documents' && rest.length === 2 && method === 'PUT') {
    const body = await readBody(req);
    const doc = { ...body, id: rest[0], version: parseVersion(rest[1]) };
    const result = store.replaceDocument(doc, { actor, reason: body.reason ?? 'document-replaced' });
    return json(res, 200, {
      result: {
        results: result.results.map(item => ({
          action: item.action,
          envelope: item.envelope?.id ?? null,
          reasons: item.reasons ?? [],
          followUp: item.followUp?.id ?? null,
        })),
      },
    });
  }

  if (resource === 'audit' && method === 'GET') {
    const filter = query(url);
    return json(res, 200, { audit: store.auditLog(filter) });
  }

  if (resource === 'events' && method === 'GET') {
    return json(res, 200, { events: store.events });
  }

  return json(res, 404, { error: { code: 'NOT_FOUND', message: '未找到接口' } });
}

function publicReview(review) {
  return {
    id: review.id,
    caseId: review.caseId,
    status: review.status,
    selected: review.selected ?? review.candidate.selected,
    note: review.note,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
    approvedScope: review.approvedScope
      ? {
          approvedAt: review.approvedScope.approvedAt,
          actor: review.approvedScope.actor,
          scopeHash: review.approvedScope.scopeHash,
          contentHash: review.approvedScope.contentHash,
          selected: review.approvedScope.selected,
          omissions: review.approvedScope.omissions,
          completeness: review.approvedScope.completeness,
        }
      : null,
    invalidationReason: review.invalidationReason ?? null,
    candidate: {
      selected: review.candidate.selected,
      completeness: review.candidate.completeness,
      reductions: review.candidate.reductions,
      blockers: review.candidate.blockers,
      warnings: review.candidate.warnings,
      scopeHash: review.candidate.scopeHash,
      contentHash: review.candidate.contentHash,
      scopeReduction: review.candidate.scopeReduction,
      requiredChecklist: review.candidate.requiredChecklist,
      canApprove: review.candidate.canApprove,
    },
  };
}

export async function startServer({ port = 0, host = '127.0.0.1', seedFolder = null, store = null } = {}) {
  const { createServer } = await import('node:http');
  const { createStoreFromSeed } = await import('./seed.js');
  const instance = store ?? await createStoreFromSeed(seedFolder ?? new URL('../samples/', import.meta.url));
  const server = createServer(createHandler(instance));
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolvePromise());
  });
  return { server, store: instance, address: server.address() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4173);
  const { address } = await startServer({ port });
  console.log(`本机演练服务已启动：http://127.0.0.1:${address.port}/`);
  console.log('仅监听本机回环地址；所有机构、人员与材料均为合成数据。');
}
