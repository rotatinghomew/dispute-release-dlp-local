import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectSamples } from '../scripts/inspect-samples.mjs';

test('本地来源可读且样本引用可定位', async () => {
  const packet = await inspectSamples();
  assert.ok(packet.tables.every(table => table.rows.length > 0));
  const [docs, cases, notices] = packet.tables.map(t => t.rows);
  assert.ok(cases.every(c => c.required.every(([id, v, p]) => docs.some(d => d.id === id && d.version === v && [...d.visible, ...d.machine].some(x => x.partId === p)))));
  assert.ok(docs.some(d => d.machine.length && d.visible.length));
  assert.ok(notices.some(n => n.supersedes && notices.some(o => o.notice === n.supersedes)));
});
