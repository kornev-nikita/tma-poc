import { catalogOrigin } from './catalog-config.mjs';

const path = '/v1/recordings';
const validKey = key => /^[A-Za-z0-9_-]{32,128}$/u.test(key ?? '');

export function catalogAvailable(write = false) {
  const key = localStorage.getItem('meetrec.staging.catalog.' + (write ? 'publish' : 'read'));
  return Boolean(catalogOrigin && validKey(key));
}

export class CatalogError extends Error {
  constructor(code) {
    super({
      retry_later: 'Telegram просит подождать. Повтори отправку чуть позже',
      telegram_rejected: 'Telegram отклонил расшифровку. Проверь исходное аудио в чате',
      delivery_unconfirmed: 'Telegram мог получить расшифровку. Повтор остановлен до проверки чата',
      unauthorized: 'Для списка записей нужна ссылка настройки MeetRec'
    }[code] ?? 'Каталог MeetRec недоступен. Попробуй ещё раз');
    this.code = code;
  }
}

async function request(method, route, body, timeout = 20_000) {
  const write = method === 'PUT';
  if (!catalogAvailable(write)) throw new CatalogError('unauthorized');
  const key = localStorage.getItem('meetrec.staging.catalog.' + (write ? 'publish' : 'read'));
  const headers = { Authorization: 'Bearer ' + key };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const response = await fetch(catalogOrigin + route, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(timeout)
    });
    if (!response.ok) throw new CatalogError((await response.json()).error);
    return response;
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    throw new CatalogError('service_unavailable');
  }
}

export async function publishRecording(entries, stop, chat) {
  const id = stop.wire.meta.meeting_id;
  const parts = [];
  const total = stop.wire.meta.total;
  if (!Number.isInteger(total) || total < 1 || total > 1440 ||
      stop.chat !== chat || stop.state !== 'confirmed' || !stop.telegram_message_id) return;
  const matching = entries.filter(row => row.wire?.meta.meeting_id === id && Number.isInteger(row.part));
  if (matching.length !== total) return;
  matching.sort((a, b) => a.part - b.part);
  for (const [index, row] of matching.entries()) {
    if (row.part !== index + 1 || row.chat !== chat || row.state !== 'confirmed' ||
        !row.telegram_message_id || !row.telegram_file_id || !row.telegram_sha256) return;
    const timing = row.wire.meta;
    parts.push({ number: row.part, telegramId: row.telegram_message_id, fileId: row.telegram_file_id,
      bytes: row.bytes, type: row.telegram_type, sha256: row.telegram_sha256,
      startMs: timing.start_ms, endMs: timing.end_ms });
  }
  const start = entries.find(row => row.wire?.kind === 'start' && row.wire.meta.meeting_id === id);
  const created = Date.parse(start?.wire.meta.created_at ?? '');
  if (!Number.isFinite(created)) return;
  const title = start.wire.meta.title.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 160);
  const result = await (await request('PUT', path + '/' + encodeURIComponent(id), {
    schema: 1, id, chat, source: 'phone', title, created, parent: parts[0].telegramId,
    stop: stop.telegram_message_id, total, parts
  })).json();
  return result.id === id;
}

export async function listRecordings() {
  return (await (await request('GET', path)).json()).recordings;
}

export async function getRecording(id) {
  const record = await (await request('GET', path + '/' + encodeURIComponent(id))).json();
  if (record.id !== id || !Array.isArray(record.parts) || record.parts.length !== record.total ||
      record.total < 1 || record.parts.some((part, index) => part.number !== index + 1)) {
    throw new CatalogError('service_unavailable');
  }
  return record;
}

export async function downloadPart(id, part) {
  const response = await request('GET', path + '/' + encodeURIComponent(id) + '/part/' + part.number, undefined, 60_000);
  const bytes = await response.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const sha256 = Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
  if (bytes.byteLength !== part.bytes || sha256 !== part.sha256) {
    throw new Error('Часть ' + part.number + ' не совпала с исходным аудио');
  }
  return new Blob([bytes], { type: part.type });
}

export async function deliverTranscript(id, file) {
  const response = await request('POST', path + '/' + encodeURIComponent(id) + '/transcript',
    { name: file.name, text: await file.text() }, 45_000);
  const { messageId } = await response.json();
  if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new CatalogError('delivery_unconfirmed');
  return messageId;
}
