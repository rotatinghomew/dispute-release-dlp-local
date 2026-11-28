import { readFile } from 'node:fs/promises';
import { Store } from './store.js';

export async function loadSeed(folder) {
  const read = async name => JSON.parse(await readFile(new URL(name, folder), 'utf8'));
  const [documents, cases, classificationNotices, receiverNotices] = await Promise.all([
    read('dispute-documents.json'),
    read('mediator-cases.json'),
    read('classification-notices.json'),
    read('receiver-notices.json'),
  ]);
  return { documents, cases, classificationNotices, receiverNotices };
}

export async function createStoreFromSeed(folder, options = {}) {
  const seed = await loadSeed(folder);
  return new Store({ ...options, seed });
}
