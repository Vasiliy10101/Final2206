const express = require("express");
const path = require("path");
const crypto = require("crypto");
const radar = require("./radar");
const earn = require("./earn");

const app = express();
app.use(express.json({ limit: "256kb" }));

const PORT = process.env.PORT || 3000;
const BINGX = "https://open-api.bingx.com";
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const ADMIN_IDS = (process.env.ADMIN_IDS || "").split(",").map((s) => Number(s.trim())).filter(Boolean);
let PUBLIC_URL = process.env.PUBLIC_URL || process.env.RAILWAY_PUBLIC_DOMAIN || process.env.RAILWAY_STATIC_URL || "";
if (PUBLIC_URL && !/^https?:\/\//.test(PUBLIC_URL)) PUBLIC_URL = "https://" + PUBLIC_URL;
PUBLIC_URL = PUBLIC_URL.replace(/\/$/, "");

/* ---------- База (Postgres) — необязательна: без неё апп работает как гость ---------- */
let pool = null;
if (process.env.DATABASE_URL) {
  const { Pool } = require("pg");
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSL === "require" ? { rejectUnauthorized: false } : false,
  });
  pool.on("error", (e) => console.error("pg pool error:", e.message));
}

const { makeBot } = require("./bot");
const bot = makeBot({ pool, botToken: BOT_TOKEN, adminIds: ADMIN_IDS, publicUrl: PUBLIC_URL });

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGINT PRIMARY KEY,
      first_name TEXT,
      username TEXT,
      is_vip BOOLEAN DEFAULT FALSE,
      vip_since TIMESTAMPTZ,
      points INTEGER DEFAULT 0,
      last_spin DATE,
      bonus_spins INTEGER DEFAULT 0,
      last_daily DATE,
      best_discount INTEGER DEFAULT 0,
      completed_quests JSONB DEFAULT '[]'::jsonb,
      bingx_uid TEXT,
      bingx_verified BOOLEAN DEFAULT FALSE,
      referred_by BIGINT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`CREATE TABLE IF NOT EXISTS pending_vip ( username TEXT PRIMARY KEY );`);
  // миграции для уже существующих баз (безопасно, если колонки уже есть)
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_spins INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_daily DATE`);
  console.log("DB ready");
}

/* ---------- Проверка подлинности Telegram initData ---------- */
// Возвращает объект пользователя { id, first_name, username } или null.
function verifyInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;
    params.delete("hash");
    const dataCheck = [...params.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .sort()
      .join("\n");
    const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const calc = crypto.createHmac("sha256", secret).update(dataCheck).digest("hex");
    const a = Buffer.from(calc, "hex");
    const b = Buffer.from(hash, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const authDate = Number(params.get("auth_date") || 0);
    if (authDate && Date.now() / 1000 - authDate > 86400) return null;
    const userRaw = params.get("user");
    if (!userRaw) return null;
    const u = JSON.parse(userRaw);
    if (!u || !u.id) return null;
    return { id: Number(u.id), first_name: u.first_name || "", username: u.username || null };
  } catch (e) {
    return null;
  }
}

/* ---------- Пользователь: апсерт + применение отложенного VIP ---------- */
async function getOrCreateUser(tgUser) {
  if (!pool) {
    // Без БД: отдаём имя и дефолтный free-статус (без сохранения).
    return { name: tgUser.first_name || "трейдер", isVip: false, points: 0, completedQuests: [], canSpinToday: true, bestDiscount: 0, dbless: true };
  }
  await pool.query(
    `INSERT INTO users (id, first_name, username)
     VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET first_name = EXCLUDED.first_name, username = EXCLUDED.username`,
    [tgUser.id, tgUser.first_name, tgUser.username]
  );
  // отложенный VIP по @username
  if (tgUser.username) {
    const pend = await pool.query(`DELETE FROM pending_vip WHERE lower(username) = lower($1) RETURNING username`, [tgUser.username]);
    if (pend.rowCount > 0) {
      await pool.query(`UPDATE users SET is_vip = TRUE, vip_since = now() WHERE id = $1 AND is_vip = FALSE`, [tgUser.id]);
    }
  }
  const { rows } = await pool.query(
    `SELECT first_name, is_vip, points, best_discount, completed_quests, bonus_spins,
            (last_spin IS NULL OR last_spin < CURRENT_DATE) AS can_spin,
            (last_daily IS NOT NULL AND last_daily >= CURRENT_DATE) AS daily_done
     FROM users WHERE id = $1`,
    [tgUser.id]
  );
  const u = rows[0];
  const can = !!u.can_spin;
  const bonus = u.bonus_spins || 0;
  return {
    name: u.first_name || "трейдер",
    isVip: !!u.is_vip,
    points: u.points || 0,
    completedQuests: u.completed_quests || [],
    canSpinToday: can,
    bonusSpins: bonus,
    spinsLeft: (can ? 1 : 0) + bonus,
    dailyDone: !!u.daily_done,
    bestDiscount: u.best_discount || 0,
  };
}

/* ---------- API: кто я и мой статус ---------- */
app.post("/api/me", async (req, res) => {
  const tgUser = verifyInitData(req.body && req.body.initData);
  if (!tgUser) {
    // вне Telegram или нет токена — гостевой режим (апп показывается как free)
    return res.json({ ok: false, guest: true, user: { name: "трейдер", isVip: false, points: 0, completedQuests: [], canSpinToday: true, bonusSpins: 0, spinsLeft: 1, dailyDone: false, bestDiscount: 0 } });
  }
  try {
    const user = await getOrCreateUser(tgUser);
    res.json({ ok: true, user });
  } catch (e) {
    console.error("me_failed", e.message);
    res.json({ ok: false, guest: true, user: { name: tgUser.first_name || "трейдер", isVip: false, points: 0, completedQuests: [], canSpinToday: true, bonusSpins: 0, spinsLeft: 1, dailyDone: false, bestDiscount: 0 } });
  }
});

/* ---------- API: прокрутка колеса (1/день + бонусные) ---------- */
app.post("/api/spin", async (req, res) => {
  const tg = verifyInitData(req.body && req.body.initData);
  if (!tg) return res.status(401).json({ ok: false, reason: "auth" });
  if (!pool) return res.json({ ok: false, reason: "no_db" });
  try {
    res.json(await earn.doSpin(pool, getOrCreateUser, tg));
  } catch (e) {
    console.error("spin_failed", e.message);
    res.status(500).json({ ok: false, reason: "error" });
  }
});

/* ---------- API: выполнить задание ---------- */
app.post("/api/quest", async (req, res) => {
  const tg = verifyInitData(req.body && req.body.initData);
  if (!tg) return res.status(401).json({ ok: false, reason: "auth" });
  if (!pool) return res.json({ ok: false, reason: "no_db" });
  const id = String((req.body && req.body.id) || "");
  const uid = req.body && req.body.uid;
  try {
    res.json(await earn.doQuest(pool, getOrCreateUser, tg, id, uid));
  } catch (e) {
    console.error("quest_failed", e.message);
    res.status(500).json({ ok: false, reason: "error" });
  }
});

/* ---------- Прокси публичных рыночных данных BingX (без ключа) ---------- */
app.get("/api/bingx", async (req, res) => {
  try {
    const p = String(req.query.path || "/openApi/swap/v2/quote/price");
    if (!p.startsWith("/openApi/swap/v2/quote/")) {
      return res.status(400).json({ error: "path_not_allowed" });
    }
    const symbol = req.query.symbol;
    const url = BINGX + p + (symbol ? `?symbol=${encodeURIComponent(symbol)}` : "");
    const r = await fetch(url);
    const body = await r.text();
    res.set("content-type", "application/json");
    res.set("cache-control", "no-store");
    res.send(body);
  } catch (e) {
    res.status(502).json({ error: "proxy_failed" });
  }
});

/* ---------- Pump/Dump радар ---------- */
app.get("/api/radar", (req, res) => {
  const data = radar.getRadar({
    sens: String(req.query.sens || "mid"),
    minVol: Number(req.query.minVol || 0),
    type: String(req.query.type || "all"),
    limit: Number(req.query.limit || 50),
  });
  res.set("cache-control", "no-store");
  res.json(data);
});

/* ---------- Telegram-бот: вебхук + админ-команды ---------- */
app.post("/api/tg/webhook", async (req, res) => {
  if (req.get("x-telegram-bot-api-secret-token") !== bot.secret) return res.sendStatus(401);
  res.sendStatus(200); // быстрый ответ Telegram, обработка — асинхронно
  try { await bot.handleUpdate(req.body); } catch (e) { console.error("tg update failed:", e.message); }
});
app.get("/api/tg/setup", async (req, res) => {
  if (req.query.key !== bot.secret) return res.status(401).json({ error: "bad_key" });
  try { res.json(await bot.setupWebhook()); } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ---------- Статика мини-аппа ---------- */
app.use(express.static(path.join(__dirname, "public")));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

app.listen(PORT, async () => {
  console.log("Trader app on :" + PORT);
  try { await initDb(); } catch (e) { console.error("DB init failed:", e.message); }
  try { await bot.setupWebhook(); } catch (e) { console.error("webhook setup failed:", e.message); }
  radar.start().catch(() => {});
});
