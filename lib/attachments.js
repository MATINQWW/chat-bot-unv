// اعتبارسنجی و استخراج محتوای پیوست‌ها (تصویر / متن / PDF) — همه‌چیز سمت سرور بررسی می‌شود
const IMG = {
  'image/jpeg': [[0xFF, 0xD8, 0xFF]],
  'image/png': [[0x89, 0x50, 0x4E, 0x47]],
  'image/gif': [[0x47, 0x49, 0x46, 0x38]],
  'image/webp': [[0x52, 0x49, 0x46, 0x46]],
};
const MAX_IMG_B64 = 1_300_000;      // ≈ 950KB تصویر (کلاینت قبل از ارسال کوچک‌اش می‌کند)
const MAX_DOC_BYTES = 1_500_000;    // سقف ۱.۵ مگابایت برای کاهش ریسک DoS پردازش PDF
const MAX_DOC_CHARS = 2500;         // سقف متن فایل که به مدل داده می‌شود (کنترل توکن)
const PDF_TIMEOUT_MS = 6000;        // تایم‌اوت سخت برای جلوگیری از قفل شدن پردازش PDF

class AttError extends Error { constructor(status, message) { super(message); this.status = status; } }

function cleanName(n) { return String(n || 'file').replace(/[<>"'`\r\n\\/]+/g, '_').slice(0, 80); }
function startsWith(buf, sig) { return sig.every((b, i) => buf[i] === b); }
function validWebp(buf) {
  return buf.length >= 12 &&
    startsWith(buf, [0x52, 0x49, 0x46, 0x46]) &&
    buf.slice(8, 12).toString('latin1') === 'WEBP';
}

async function parsePdfSafe(buf) {
  // بررسی اولیه ضد PDF Bomb: تعداد بیش از حد فیلترهای فشرده‌سازی
  const rawLatin = buf.toString('latin1');
  const filterCount = (rawLatin.match(/\/Filter\b/g) || []).length;
  if (filterCount > 400) throw new AttError(422, 'ساختار این فایل PDF بیش از حد پیچیده یا نامعتبر است.');

  let pdf;
  try { pdf = require('pdf-parse/lib/pdf-parse.js'); }
  catch { throw new AttError(501, 'خواندن PDF روی سرور فعال نیست؛ لطفاً متن را مستقیم بفرستید.'); }

  let timer;
  try {
    const parsed = await Promise.race([
      pdf(buf, { max: 8 }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new AttError(422, 'زمان پردازش این فایل PDF بیش از حد مجاز بود.')), PDF_TIMEOUT_MS);
      }),
    ]);
    const text = (parsed && parsed.text) || '';
    if (text.length > 500_000) throw new AttError(422, 'حجم متن استخراج‌شده از PDF بیش از حد مجاز است.');
    return text;
  } catch (e) {
    if (e instanceof AttError) throw e;
    throw new AttError(422, 'خواندن این PDF ممکن نشد (رمزدار یا خراب است).');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function parseAttachment(a) {
  if (!a || typeof a !== 'object') return null;
  const name = cleanName(a.name);
  const data = typeof a.data === 'string' ? a.data : '';
  if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new AttError(400, 'فایل نامعتبر است.');

  if (a.type === 'image') {
    const mime = String(a.mime || '').toLowerCase();
    if (!IMG[mime]) throw new AttError(415, 'فرمت تصویر پشتیبانی نمی‌شود (JPG، PNG، WebP، GIF).');
    if (data.length > MAX_IMG_B64) throw new AttError(413, 'حجم تصویر زیاد است.');
    const head = Buffer.from(data.slice(0, 24), 'base64');
    const ok = mime === 'image/webp' ? validWebp(head) : IMG[mime].some(sig => startsWith(head, sig));
    if (!ok) throw new AttError(415, 'محتوای فایل با فرمت تصویر هم‌خوانی ندارد.');
    return { kind: 'image', name, mime, b64: data };
  }

  if (a.type === 'document') {
    if (data.length > MAX_DOC_BYTES * 1.4) throw new AttError(413, 'حجم فایل زیاد است.');
    const buf = Buffer.from(data, 'base64');
    if (buf.length > MAX_DOC_BYTES) throw new AttError(413, 'حجم فایل زیاد است.');
    const ext = (name.split('.').pop() || '').toLowerCase();
    let text = '';
    if (buf.slice(0, 5).toString('latin1') === '%PDF-') {
      text = await parsePdfSafe(buf);
    } else if (['txt', 'md', 'csv'].includes(ext)) {
      if (buf.includes(0)) throw new AttError(415, 'این فایل متنی نیست.');
      text = buf.toString('utf8');
    } else {
      throw new AttError(415, 'فقط PDF، TXT، MD و CSV پشتیبانی می‌شود.');
    }
    text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) throw new AttError(422, 'متنی در فایل پیدا نشد (ممکن است اسکن‌شده باشد).');
    return { kind: 'text', name, text: text.slice(0, MAX_DOC_CHARS).replace(/</g, '＜').replace(/>/g, '＞') };
  }
  throw new AttError(400, 'نوع فایل نامعتبر است.');
}

module.exports = { parseAttachment, AttError };
