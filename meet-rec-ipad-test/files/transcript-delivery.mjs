export const MAX_AUDIO_BYTES = 50_000_000;

export function telegramConnection() {
  const token = localStorage.getItem('meetrec.token')?.trim() ?? '';
  const chat = localStorage.getItem('meetrec.chat')?.trim() ?? '';
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token) || !/^-100\d+$/.test(chat)) {
    throw new Error('Для отправки настрой Telegram в MeetRec');
  }
  return { token, chat };
}

export class TelegramRejection extends Error {}

export async function telegram(connection, method, fields, timeout = 30_000) {
  const body = new FormData();
  body.set('chat_id', connection.chat);
  for (const [field, value] of Object.entries(fields)) {
    if (value instanceof Blob) body.set(field, value, value.name || 'MeetRec');
    else body.set(field, value);
  }
  try {
    const response = await fetch('https://api.telegram.org/bot' + connection.token + '/' + method, {
      method: 'POST',
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(timeout)
    });
    const payload = await response.json();
    if (response.status === payload?.error_code && payload.ok === false &&
        Number.isInteger(payload.error_code) && payload.error_code >= 400 && payload.error_code < 500 &&
        payload.error_code !== 408) {
      throw new TelegramRejection(payload.error_code === 429
        ? 'Telegram просит подождать. Повтори отправку чуть позже'
        : 'Telegram отклонил файл. Проверь настройки MeetRec');
    }
    if (response.ok && payload?.ok === true && payload.result) return payload.result;
  } catch (error) {
    if (error instanceof TelegramRejection) throw error;
  }
  throw new Error('Telegram не подтвердил операцию');
}

export async function verifyDestination(connection) {
  const chat = await telegram(connection, 'getChat', {});
  if (String(chat.id) !== connection.chat || chat.title !== 'cld: meet') {
    throw new Error('В настройках выбран другой чат. Для отправки нужен cld: meet');
  }
}

export async function sendDocument(connection, document, caption, parent) {
  const fields = { document, caption, disable_notification: 'true' };
  if (parent) fields.reply_parameters = JSON.stringify({ message_id: parent, allow_sending_without_reply: false });
  const message = await telegram(connection, 'sendDocument', fields, 180_000);
  if (String(message.chat?.id) !== connection.chat || !Number.isSafeInteger(message.message_id) ||
      message.message_id <= 0 || message.document?.file_size !== document.size ||
      (parent && message.reply_to_message?.message_id !== parent)) {
    throw new Error('Telegram вернул неполную квитанцию');
  }
  return message.message_id;
}

export function messageLink(chat, id) {
  return 'https://t.me/c/' + chat.slice(4) + '/' + id;
}
