// The owner's own LINE OA (hooks.bookchaowalit.com/line/hq): asks about tasks and adds new ones.
// It is a separate channel from the sales bot (src/line.ts): its own keys, its own route, one allowed user.
// It only reads and creates tasks. Money, posts, deletes and approvals are not commands here; the bot
// answers with the link to the decision page instead. Nothing that is typed is stored by this Worker.

import { reply, type LineEvent } from './line.js';

export const DECISIONS_URL = 'https://owner.bookchaowalit.com/decisions';
// Two tries and the reply (10 s) must end inside the 30 s Cloudflare gives waitUntil.
const API_TIMEOUT_MS = 6_000;
const SHOWN = 10;
const COUNTED = 200; // the most the Tasks API gives in one page
const MAX_TITLE = 200;

export interface LineHqEnv {
  LINE_HQ_CHANNEL_SECRET?: string;
  LINE_HQ_CHANNEL_ACCESS_TOKEN?: string;
  /** The one LINE user (U + 32 hex) the bot listens to. Everybody else is ignored without an answer. */
  LINE_HQ_OWNER_USER_ID?: string;
  /** Origin of the Tasks API, https only. */
  LINE_HQ_TASKS_API?: string;
  /** Token of an identity that may only read and write tasks. */
  LINE_HQ_TASKS_TOKEN?: string;
}

export function hqConfigured(env: LineHqEnv): boolean {
  return Boolean(env.LINE_HQ_CHANNEL_SECRET && env.LINE_HQ_CHANNEL_ACCESS_TOKEN && env.LINE_HQ_TASKS_TOKEN)
    && /^U[0-9a-f]{32}$/.test(env.LINE_HQ_OWNER_USER_ID ?? '')
    && /^https:\/\/[a-z0-9.-]+$/.test(env.LINE_HQ_TASKS_API ?? '');
}

export const isOwnerEvent = (event: LineEvent, env: LineHqEnv): boolean =>
  event?.source?.type === 'user' && !!env.LINE_HQ_OWNER_USER_ID && event.source.userId === env.LINE_HQ_OWNER_USER_ID;

export type HqCommand =
  | { kind: 'summary' | 'blocked' | 'doing' | 'decisions' | 'help' }
  | { kind: 'task' | 'idea'; text: string };

const WORDS = new Map<string, 'summary' | 'blocked' | 'doing' | 'decisions'>([
  ['สรุป', 'summary'], ['สรุปวันนี้', 'summary'], ['งานติด', 'blocked'], ['งานค้าง', 'blocked'], ['blocked', 'blocked'],
  ['กำลังทำ', 'doing'], ['งานที่กำลังทำ', 'doing'], ['รออนุมัติ', 'decisions'], ['งานรออนุมัติ', 'decisions'],
].map(([word, kind]) => [word.normalize('NFC'), kind as 'summary' | 'blocked' | 'doing' | 'decisions']));

/** Whole-message commands, or `งาน:` / `ไอเดีย:` and a text. Anything else gets the list of commands. */
export function commandOf(raw: string): HqCommand {
  const text = raw.normalize('NFC').trim();
  const add = /^(งาน|ไอเดีย)\s*[:：]\s*([\s\S]+)$/u.exec(text);
  if (add) return { kind: add[1] === 'งาน' ? 'task' : 'idea', text: add[2].trim() };
  return { kind: WORDS.get(text.toLowerCase().replace(/\s+/g, '').replace(/(ครับ|ค่ะ|คะ)$/u, '')) ?? 'help' };
}

interface TaskRow { number: number; title: string }
interface TaskPage { items: TaskRow[]; more: boolean }

const isTask = (v: unknown): v is TaskRow =>
  typeof (v as TaskRow)?.number === 'number' && typeof (v as TaskRow)?.title === 'string';

async function call(env: LineHqEnv, path: string, init: RequestInit, fetcher: typeof fetch): Promise<Response> {
  return fetcher(`${env.LINE_HQ_TASKS_API}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${env.LINE_HQ_TASKS_TOKEN}` },
    redirect: 'manual', // the token never follows a redirect to another host
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
}

async function listTasks(env: LineHqEnv, status: 'blocked' | 'in_progress', fetcher: typeof fetch): Promise<TaskPage> {
  const res = await call(env, `/v1/tasks?status=${status}&order=-number&limit=${COUNTED}`, {}, fetcher);
  if (!res.ok) throw new Error(`tasks api ${res.status}`);
  const page = (await res.json()) as { items?: unknown; next_cursor?: unknown };
  if (!Array.isArray(page?.items) || !page.items.every(isTask)) throw new Error('tasks api shape');
  return { items: page.items, more: page.next_cursor != null };
}

const cut = (s: string, max: number) => (Array.from(s).length > max ? `${Array.from(s).slice(0, max - 1).join('')}…` : s);
const count = (p: TaskPage) => `${p.items.length}${p.more ? '+' : ''}`;

function listText(title: string, page: TaskPage): string {
  if (!page.items.length) return `${title}: ไม่มี`;
  const rows = page.items.slice(0, SHOWN).map((t) => `#${t.number} ${cut(t.title, 120)}`);
  const rest = page.items.length > SHOWN || page.more ? [`แสดง ${SHOWN} งานล่าสุด`] : [];
  return [`${title} ${count(page)} งาน`, ...rows, ...rest].join('\n');
}

async function addTask(command: { kind: 'task' | 'idea'; text: string }, eventId: string | undefined, env: LineHqEnv,
  fetcher: typeof fetch): Promise<string> {
  // The same key on a retry, and when LINE delivers the event twice: the API then answers with the saved task.
  if (!eventId || !/^[0-9A-Za-z]{1,64}$/.test(eventId)) return 'ยังไม่ได้บันทึก: LINE ไม่ได้ส่งเลขข้อความมา ลองส่งใหม่อีกครั้ง';
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': `line-hq-${eventId}` },
    body: JSON.stringify({
      title: cut(command.text.split('\n')[0].trim(), MAX_TITLE),
      description: command.text,
      tags: command.kind === 'idea' ? ['line-hq', 'idea'] : ['line-hq'],
    }),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response;
    try {
      res = await call(env, '/v1/tasks', init, fetcher);
    } catch {
      continue; // it may have been saved: the same key makes the second try safe
    }
    if (res.ok) {
      const task: unknown = await res.json().catch(() => null);
      const what = command.kind === 'idea' ? 'ไอเดีย' : 'งาน';
      return isTask(task) ? `บันทึก${what}แล้ว #${task.number}` : `บันทึก${what}แล้ว`;
    }
    // Only a refused first try is surely unsaved. A 409 says the key is in use: an earlier try, or the same event
    // delivered twice, may be saving the task right now.
    if (res.status < 500 && res.status !== 409 && attempt === 0) return 'ยังไม่ได้บันทึก: ระบบงานไม่รับคำขอนี้';
  }
  return 'ไม่แน่ใจว่าบันทึกแล้วหรือยัง ระบบงานไม่ตอบ เช็กรายการงานก่อนส่งซ้ำ';
}

const HELP = ['พิมพ์ได้ตามนี้', 'สรุป', 'งานค้าง', 'กำลังทำ', 'รออนุมัติ', 'งาน: สิ่งที่อยากให้ทำ', 'ไอเดีย: สิ่งที่คิดได้'].join('\n');

async function answer(command: HqCommand, eventId: string | undefined, env: LineHqEnv, fetcher: typeof fetch): Promise<string> {
  switch (command.kind) {
    case 'task':
    case 'idea':
      return addTask(command, eventId, env, fetcher);
    case 'blocked':
      return listText('งานที่ติดอยู่', await listTasks(env, 'blocked', fetcher));
    case 'doing':
      return listText('งานที่กำลังทำ', await listTasks(env, 'in_progress', fetcher));
    case 'summary': {
      const [doing, blocked] = await Promise.all([listTasks(env, 'in_progress', fetcher), listTasks(env, 'blocked', fetcher)]);
      return `กำลังทำ ${count(doing)} งาน\nติดอยู่ ${count(blocked)} งาน\nเรื่องที่รอคุณตัดสินใจ: ${DECISIONS_URL}`;
    }
    case 'decisions':
      return `ดูและกดอนุมัติที่หน้านี้: ${DECISIONS_URL}`;
    default:
      return HELP;
  }
}

const MENU = ['สรุป', 'งานค้าง', 'กำลังทำ', 'รออนุมัติ'].map((label) =>
  ({ type: 'action', action: { type: 'message', label, text: label } }));

export async function respondHq(event: LineEvent, env: LineHqEnv, fetcher: typeof fetch = fetch): Promise<void> {
  if (!isOwnerEvent(event, env) || !event.replyToken) return;
  if (event.type !== 'message' && event.type !== 'follow') return;
  const command: HqCommand = event.type === 'message' && event.message?.type === 'text'
    ? commandOf(event.message.text ?? '') : { kind: 'help' };
  let text: string;
  try {
    text = await answer(command, event.webhookEventId, env, fetcher);
  } catch {
    console.warn('line-hq: tasks api failed', command.kind);
    text = 'อ่านระบบงานไม่ได้ตอนนี้ ลองใหม่อีกครั้ง';
  }
  await reply({ LINE_CHANNEL_ACCESS_TOKEN: env.LINE_HQ_CHANNEL_ACCESS_TOKEN }, event.replyToken,
    [{ type: 'text', text, quickReply: { items: MENU } }], fetcher);
}
