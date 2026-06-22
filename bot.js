const crypto = require("crypto");

// Фабрика бота. Зависимости передаются снаружи, чтобы модуль был тестируемым.
function makeBot({ pool, botToken, adminIds, publicUrl }) {
  const API = botToken ? `https://api.telegram.org/bot${botToken}` : "";
  // Секрет для проверки входящих вебхуков (Telegram шлёт его в заголовке).
  const secret =
    process.env.WEBHOOK_SECRET ||
    (botToken ? crypto.createHash("sha256").update(botToken).digest("hex").slice(0, 32) : "nosecret");

  async function tg(method, body) {
    if (!API) return { ok: false, error: "no_token" };
    const r = await fetch(`${API}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return r.json();
  }

  function send(chatId, text) {
    return tg("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true });
  }

  function isAdmin(id) {
    return adminIds.includes(Number(id));
  }

  // "@user" -> {username}, "12345" -> {id}, "user" -> {username}
  function parseTarget(arg) {
    if (!arg) return {};
    const a = arg.trim().replace(/^@/, "");
    if (/^\d+$/.test(a)) return { id: Number(a) };
    return a ? { username: a } : {};
  }

  async function grantVip(t) {
    if (!pool) return "База не подключена — выдать VIP нельзя.";
    if (t.id) {
      await pool.query(
        `INSERT INTO users (id, is_vip, vip_since) VALUES ($1, TRUE, now())
         ON CONFLICT (id) DO UPDATE SET is_vip = TRUE, vip_since = now()`,
        [t.id]
      );
      return `✅ VIP выдан по ID <code>${t.id}</code>. Применится при следующем входе.`;
    }
    if (t.username) {
      const r = await pool.query(
        `UPDATE users SET is_vip = TRUE, vip_since = now() WHERE lower(username) = lower($1) RETURNING id`,
        [t.username]
      );
      if (r.rowCount > 0) return `✅ VIP выдан @${t.username}. Попроси переоткрыть приложение.`;
      await pool.query(`INSERT INTO pending_vip (username) VALUES ($1) ON CONFLICT (username) DO NOTHING`, [t.username]);
      return `⏳ @${t.username} ещё не заходил в приложение. VIP встал в очередь и применится при первом входе.`;
    }
    return "Формат: <code>/vip @user</code> или <code>/vip 12345</code>";
  }

  async function revokeVip(t) {
    if (!pool) return "База не подключена.";
    if (t.id) {
      const r = await pool.query(`UPDATE users SET is_vip = FALSE WHERE id = $1 RETURNING id`, [t.id]);
      return r.rowCount > 0 ? `VIP снят с ID <code>${t.id}</code>.` : `ID <code>${t.id}</code> не найден.`;
    }
    if (t.username) {
      const r = await pool.query(
        `UPDATE users SET is_vip = FALSE WHERE lower(username) = lower($1) RETURNING id`,
        [t.username]
      );
      await pool.query(`DELETE FROM pending_vip WHERE lower(username) = lower($1)`, [t.username]);
      return r.rowCount > 0 ? `VIP снят с @${t.username}.` : `@${t.username} не найден (из очереди, если был, убран).`;
    }
    return "Формат: <code>/unvip @user</code> или <code>/unvip 12345</code>";
  }

  async function stats() {
    if (!pool) return "База не подключена.";
    const a = await pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE is_vip)::int AS vips FROM users`);
    const p = await pool.query(`SELECT count(*)::int AS c FROM pending_vip`);
    return `👥 Пользователей: ${a.rows[0].total}\n⭐ VIP: ${a.rows[0].vips}\n⏳ В очереди на VIP: ${p.rows[0].c}`;
  }

  const HELP =
    "Команды администратора:\n" +
    "<code>/vip @user</code> или <code>/vip 12345</code> — выдать VIP\n" +
    "<code>/unvip @user</code> — снять VIP\n" +
    "<code>/stats</code> — статистика\n\n" +
    "Для всех:\n<code>/myid</code> — узнать свой Telegram ID";

  async function handleUpdate(update) {
    const msg = update && update.message;
    if (!msg || !msg.text) return;
    const fromId = msg.from && msg.from.id;
    const chatId = msg.chat && msg.chat.id;
    const parts = msg.text.trim().split(/\s+/);
    const base = parts[0].split("@")[0].toLowerCase(); // убираем @botname у команды
    const arg = parts.slice(1).join(" ").trim();

    if (base === "/start") {
      return send(chatId, "Бот сообщества. Команда <code>/myid</code> покажет твой ID. Доступ в VIP оформляется в личном диалоге с менеджером.");
    }
    if (base === "/myid") {
      return send(chatId, `Твой Telegram ID: <code>${fromId}</code>`);
    }
    if (base === "/help") {
      if (!isAdmin(fromId)) return send(chatId, "Доступно: <code>/myid</code>");
      return send(chatId, HELP);
    }

    // дальше — только админ
    const adminCmds = ["/vip", "/unvip", "/stats"];
    if (adminCmds.includes(base)) {
      if (!isAdmin(fromId)) return send(chatId, "Команда доступна только администратору.");
      if (base === "/vip") return send(chatId, await grantVip(parseTarget(arg)));
      if (base === "/unvip") return send(chatId, await revokeVip(parseTarget(arg)));
      if (base === "/stats") return send(chatId, await stats());
    }
    // неизвестные команды игнорируем молча
  }

  async function setupWebhook() {
    if (!botToken) { console.log("BOT: BOT_TOKEN не задан — бот выключен."); return { ok: false, reason: "no_token" }; }
    if (!publicUrl) { console.log("BOT: публичный URL неизвестен — вебхук не установлен. Задай переменную PUBLIC_URL."); return { ok: false, reason: "no_url" }; }
    const url = `${publicUrl}/api/tg/webhook`;
    const res = await tg("setWebhook", { url, secret_token: secret, allowed_updates: ["message"] });
    console.log("BOT: setWebhook ->", url, JSON.stringify(res));
    return res;
  }

  return { handleUpdate, setupWebhook, secret, isAdmin };
}

module.exports = { makeBot };
