const crypto = require('crypto');
const { createKV } = require('./kv');

const kv = createKV();
let warnedDerivedSecret = false;

// کلید امضا: ترجیحاً CHAT_SIGNING_SECRET (حداقل ۱۶ نویسه)؛ در غیر این صورت از کلید API مشتق می‌شود.
// هرگز با کلید خالی امضا نمی‌کنیم (قبلاً HMAC با کلید خالی قابل جعل بود).
function secret() {
  const s = process.env.CHAT_SIGNING_SECRET;
  if (s && s.length >= 16) return s;
  const k = require('./llm').activeKey();
  if (k) {
    if (!warnedDerivedSecret && process.env.NODE_ENV === 'production') {
      warnedDerivedSecret = true;
      console.warn('security: CHAT_SIGNING_SECRET is missing or <16 chars; deriving signing key from LLM API key. Set a dedicated CHAT_SIGNING_SECRET.');
    }
    return crypto.createHmac('sha256', 'chat-signing-v1').update(k).digest('hex');
  }
  return null;
}
function sign(content) {
  const s = secret();
  if (!s) throw new Error('signing secret is not configured');
  return crypto.createHmac('sha256', s).update(String(content)).digest('hex').slice(0, 40);
}
function validSig(content, sig) {
  if (typeof sig !== 'string' || !/^[a-f0-9]{40}$/i.test(sig) || !secret()) return false;
  const a = Buffer.from(sign(content)), b = Buffer.from(sig.toLowerCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// شناسهٔ امضاشدهٔ پاسخ حافظه: «key.sig» — جلوگیری از ساختن 👎 جعلی برای کلیدهای دلخواه
function signCid(key) { return key + '.' + sign('\u0000cid:' + key).slice(0, 16); }
function verifyCid(cid) {
  if (typeof cid !== 'string') return null;
  const m = /^([a-f0-9]{16})\.([a-f0-9]{16})$/.exec(cid);
  if (!m || !secret()) return null;
  const want = Buffer.from(sign('\u0000cid:' + m[1]).slice(0, 16)), got = Buffer.from(m[2]);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? m[1] : null;
}
// تنظیمات مدل: lib/llm.js
function isLoopback(address) {
  const ip = String(address || '').toLowerCase().replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function ipOf(req) {
  const h = req.headers || {};
  const remote = (req.socket && req.socket.remoteAddress) || 'unknown';

  // Vercel supplies this platform-specific header. Do not trust arbitrary X-Forwarded-For.
  if (process.env.VERCEL === '1' && h['x-vercel-forwarded-for']) {
    return String(h['x-vercel-forwarded-for']).split(',')[0].trim().slice(0, 64);
  }

  // On a self-hosted VPS, trust forwarded IP headers only from the local Nginx proxy.
  // Prefer X-Real-IP (overwritten by Nginx with $remote_addr), else take the rightmost X-Forwarded-For hop.
  if (process.env.TRUST_PROXY === '1' && isLoopback(remote)) {
    if (h['x-real-ip']) return String(h['x-real-ip']).trim().slice(0, 64);
    if (h['x-forwarded-for']) {
      const parts = String(h['x-forwarded-for']).split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1].slice(0, 64);
    }
  }

  return String(remote).replace(/^::ffff:/i, '').slice(0, 64);
}
function ipHash(req) { return crypto.createHash('sha256').update(ipOf(req) + '|' + (secret() || 'no-secret')).digest('hex').slice(0, 16); }

function originAllowed(req) {
  const h = req.headers || {};
  const origin = h.origin;
  const host = h.host;
  const allowed = require('../config').allowedOrigins || [];
  if (!origin) {
    // در محیط تولید، درخواست‌های بدون Origin فقط در صورت داشتن Referer هم‌مبدأ پذیرفته می‌شوند
    if (process.env.NODE_ENV === 'production' && host) {
      const ref = h.referer || h.referrer;
      if (!ref) return false;
      try {
        const u = new URL(ref);
        return u.host === host || allowed.includes(u.origin);
      } catch { return false; }
    }
    return true;
  }
  try {
    if (new URL(origin).host === host) return true;
    return allowed.includes(origin);
  } catch { return false; }
}

function tehranDayKey() {
  // روز به وقت تهران (UTC+03:30) به فرمت YYYYMMDD
  return new Date(Date.now() + 3.5 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
}

// ─── Rate limit: اول KV مشترک (Redis / MySQL)، در صورت خطا شمارندهٔ محلی ───
const local = new Map();
function localLimited(id, perMin, perHour) {
  const now = Date.now();
  if (local.size > 5000) {
    for (const [k, v] of local) if (!v.length || now - v[v.length - 1] > 3600e3) local.delete(k);
    while (local.size > 5000) local.delete(local.keys().next().value);
  }
  const arr = (local.get(id) || []).filter(t => now - t < 3600e3);
  const lim = arr.filter(t => now - t < 60e3).length >= perMin || arr.length >= perHour;
  if (!lim) arr.push(now);
  local.set(id, arr);
  return lim;
}

const localDaily = new Map();
function localDailyLimited(id, perMin, perDay) {
  const now = Date.now();
  const day = tehranDayKey();
  const key = id + ':' + day;
  if (localDaily.size > 10000) {
    for (const k of localDaily.keys()) if (!k.endsWith(':' + day)) localDaily.delete(k);
    while (localDaily.size > 10000) localDaily.delete(localDaily.keys().next().value);
  }
  const rec = localDaily.get(key) || { count: 0, mins: [] };
  rec.mins = rec.mins.filter(t => now - t < 60e3);
  if (rec.mins.length >= perMin || rec.count >= perDay) return true;
  rec.mins.push(now);
  rec.count += 1;
  localDaily.set(key, rec);
  return false;
}

async function rateLimited(req, bucket, perMin, perHour) {
  const id = bucket + ':' + ipHash(req);
  const strict = process.env.RATE_LIMIT_FAIL_CLOSED === '1';
  // Production VPS must not silently fall back to per-process counters when shared storage is absent.
  if (strict && !kv.remote) return true;

  const minute = Math.floor(Date.now() / 60000);
  const hour = Math.floor(Date.now() / 3600000);
  const r = await kv.exec([
    ['INCR', `rl:${id}:m${minute}`], ['EXPIRE', `rl:${id}:m${minute}`, 90],
    ['INCR', `rl:${id}:h${hour}`], ['EXPIRE', `rl:${id}:h${hour}`, 4000],
  ]);
  if (!r || typeof r[0] !== 'number' || typeof r[2] !== 'number') {
    // Safer to reject traffic than to let every clustered process create its own limit.
    return strict ? true : localLimited(id, perMin, perHour);
  }
  return r[0] > perMin || r[2] > perHour;
}

// سهمیه دقیقه‌ای + روزانه به ازای هر کاربر (IP)
async function rateLimitedDaily(req, bucket, perMin, perDay) {
  const id = bucket + ':' + ipHash(req);
  const strict = process.env.RATE_LIMIT_FAIL_CLOSED === '1';
  if (strict && !kv.remote) return true;

  const minute = Math.floor(Date.now() / 60000);
  const day = tehranDayKey();
  const r = await kv.exec([
    ['INCR', `rl:${id}:m${minute}`], ['EXPIRE', `rl:${id}:m${minute}`, 90],
    ['INCR', `rl:${id}:d${day}`], ['EXPIRE', `rl:${id}:d${day}`, 90000],
  ]);
  if (!r || typeof r[0] !== 'number' || typeof r[2] !== 'number') {
    return strict ? true : localDailyLimited(id, perMin, perDay);
  }
  return r[0] > perMin || r[2] > perDay;
}

// سقف سراسری روزانه (مثلاً ۱۰۰۰ کاربر × ۲۰ پیام = ۲۰٬۰۰۰ پیام در روز)
const localGlobal = new Map();
async function globalDailyLimited(bucket, maxPerDay) {
  if (!maxPerDay || maxPerDay <= 0) return false;
  const strict = process.env.RATE_LIMIT_FAIL_CLOSED === '1';
  if (strict && !kv.remote) return true;

  const day = tehranDayKey();
  const k = `rl:global:${bucket}:d${day}`;
  const r = await kv.exec([['INCR', k], ['EXPIRE', k, 90000]]);
  if (!r || typeof r[0] !== 'number') {
    if (strict) return true;
    const cur = (localGlobal.get(k) || 0) + 1;
    localGlobal.set(k, cur);
    return cur > maxPerDay;
  }
  return r[0] > maxPerDay;
}

// سقف توکن سراسری روزانه (ضد تخلیه بودجه API)
const localTokens = new Map();
async function recordGlobalTokens(tokens) {
  const n = Math.max(0, Math.floor(Number(tokens) || 0));
  if (!n) return;
  const k = `rl:global:tokens:d${tehranDayKey()}`;
  const r = await kv.exec([['INCRBY', k, n], ['EXPIRE', k, 90000]]).catch(() => null);
  if (!r) localTokens.set(k, (localTokens.get(k) || 0) + n);
}

async function isGlobalTokenBudgetExceeded(maxTokens) {
  if (!maxTokens || maxTokens <= 0) return false;
  const k = `rl:global:tokens:d${tehranDayKey()}`;
  const r = await kv.exec([['GET', k]]).catch(() => null);
  const used = r && r[0] != null ? Number(r[0]) : (localTokens.get(k) || 0);
  return used >= maxTokens;
}

function baseHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

module.exports = {
  kv, sign, validSig, signCid, verifyCid, ipOf, ipHash, originAllowed,
  rateLimited, rateLimitedDaily, globalDailyLimited, recordGlobalTokens, isGlobalTokenBudgetExceeded, baseHeaders,
};
