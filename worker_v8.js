export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/app") {
      const admin = url.searchParams.get("admin");
      const token = url.searchParams.get("token");
      if (!ADMIN_KEYS[admin]) return new Response("نامعتبر", { status: 400 });
      const expected = await makeToken(admin, env.TG_SECRET);
      if (token !== expected) return new Response("دسترسی غیرمجاز", { status: 403 });
      return await renderAppPage(env, admin, token);
    }

    if (url.pathname === "/api/messages" && request.method === "GET") {
      const admin = url.searchParams.get("admin");
      const token = url.searchParams.get("token");
      if (!ADMIN_KEYS[admin]) return jsonResponse({ error: "invalid" }, 400);
      const expected = await makeToken(admin, env.TG_SECRET);
      if (token !== expected) return jsonResponse({ error: "unauthorized" }, 403);
      const groups = await getGroupsForAdmin(env, admin);
      return jsonResponse({ groups });
    }

    if (url.pathname === "/api/reply" && request.method === "POST") {
      let payload;
      try {
        payload = await request.json();
      } catch (e) {
        return jsonResponse({ error: "bad_json" }, 400);
      }
      const { admin, token, code, text } = payload;
      if (!ADMIN_KEYS[admin] || !code || !text) return jsonResponse({ error: "invalid" }, 400);
      const expected = await makeToken(admin, env.TG_SECRET);
      if (token !== expected) return jsonResponse({ error: "unauthorized" }, 403);

      const conv = await getConv(env, code);
      if (!conv) return jsonResponse({ error: "code_not_found" }, 404);
      if (conv.status !== "open") return jsonResponse({ error: "already_answered" }, 409);

      conv.messages.push({ date: new Date().toISOString(), direction: "admin", admin_key: admin, text });
      conv.status = admin;
      await putConv(env, code, conv);
      await sendMessage(env, conv.user_id, text);
      await notifyOtherChatModeAdmins(env, admin, code);
      return jsonResponse({ ok: true });
    }

    if (url.pathname === "/owner") {
      const token = url.searchParams.get("token");
      if (token !== env.OWNER_TOKEN) return new Response("دسترسی غیرمجاز", { status: 403 });
      return await renderOwnerPage(env);
    }

    if (request.method === "POST") {
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (secret !== env.TG_SECRET) return new Response("Unauthorized", { status: 401 });
      const update = await request.json();
      try {
        await handleUpdate(update, env);
      } catch (e) {
        console.log("error", e.message);
      }
      return new Response("OK");
    }

    return new Response("Bot is running");
  }
};

const ADMIN_KEYS = { admin1: "ADMIN1", admin2: "ADMIN2", admin3: "ADMIN3" };
const ADMIN_COLOR = { admin1: "#22c55e", admin2: "#3b82f6", admin3: "#ef4444" };
const ADMIN_LABEL = { admin1: "ادمین ۱", admin2: "ادمین ۲", admin3: "ادمین ۳" };
// این مقدار قبلاً هیچ‌جا تعریف نشده بود و همین باعث می‌شد چت معمولی با خطا کرش کنه
const STATUS_EMOJI = { open: "🟡", admin1: "🟢", admin2: "🔵", admin3: "🔴" };

const WELCOME_TEXT =
  "در حال ارسال پیام ناشناس به ادمین همراهان جزوه نویسی هستی!\n\n" +
  "با خیال راحت هر حرف یا انتقادی که تو دلت هست بنویس ، این پیام بصورت کاملا ناشناس ارسال میشه :)";

async function handleUpdate(update, env) {
  if (update.callback_query) return handleCallback(update.callback_query, env);
  if (update.message) return handleMessage(update.message, env);
}

async function handleCallback(cb, env) {
  const chatId = cb.message.chat.id;
  const messageId = cb.message.message_id;
  const adminKey = getAdminKey(chatId, env);
  if (!adminKey) return;
  const data = cb.data;

  if (data === "mode_app") {
    await env.BOT_KV.put(`mode:${adminKey}`, "app");
    await env.BOT_KV.delete(`active:${adminKey}`);
    await answerCallback(env, cb.id, "حالت مینی‌اپ فعال شد");
    await deleteMessage(env, chatId, messageId);
    await sendMessage(env, chatId, "شما «مینی‌اپ» را انتخاب کردید ✅", { remove_keyboard: true });
    return sendAdminAppButton(chatId, env, adminKey);
  }
  if (data === "mode_chat") {
    await env.BOT_KV.put(`mode:${adminKey}`, "chat");
    await env.BOT_KV.delete(`active:${adminKey}`);
    await answerCallback(env, cb.id, "حالت چت معمولی فعال شد");
    await deleteMessage(env, chatId, messageId);
    await sendMessage(env, chatId, "شما «چت معمولی» را انتخاب کردید ✅", { remove_keyboard: true });
    return sendConversationList(env, chatId, adminKey);
  }
  if (data.startsWith("enter_")) {
    const code = data.slice("enter_".length);
    const conv = await getConv(env, code);
    if (!conv) return answerCallback(env, cb.id, "این گفتگو دیگه پیدا نشد");
    await env.BOT_KV.put(`active:${adminKey}`, code);
    await answerCallback(env, cb.id, "وارد چت شدی");
    const transcript = conv.messages
      .map((m) => {
        if (m.direction === "user") return `👤 ${m.text}`;
        if (m.admin_key === adminKey) return `🧑‍💼 شما: ${m.text}`;
        return `${STATUS_EMOJI[m.admin_key] || "✅"} ${ADMIN_LABEL[m.admin_key]} پاسخ داد`;
      })
      .join("\n\n");
    const backKeyboard = { keyboard: [[{ text: "🔙 بازگشت" }]], resize_keyboard: true, is_persistent: true };
    return sendMessageWithKeyboard(env, chatId, `گفتگوی کد ${code}:\n\n${transcript}\n\n— هرچی بنویسی مستقیم برای کاربر ارسال میشه —`, backKeyboard);
  }
}

async function sendModeSelection(chatId, env) {
  const keyboard = {
    inline_keyboard: [
      [{ text: "📋 پاسخ از طریق مینی‌اپ", callback_data: "mode_app" }],
      [{ text: "💬 پاسخ از طریق چت معمولی", callback_data: "mode_chat" }]
    ]
  };
  return sendMessageWithKeyboard(env, chatId, "می‌خوای پیام‌ها رو چطور ببینی و جواب بدی؟", keyboard);
}

async function sendConversationList(env, adminChatId, adminKey) {
  const groups = await getGroupsForAdmin(env, adminKey);
  if (!groups.length) return sendMessage(env, adminChatId, "هنوز گفتگویی نیست.\n(برای دیدن این لیست هر وقت خواستی: /list)");
  const buttons = groups.map((g) => [{ text: `${STATUS_EMOJI[g.status] || "🟡"} کد ${g.code}`, callback_data: `enter_${g.code}` }]);
  return sendMessageWithKeyboard(env, adminChatId, "گفتگوها (برای ورود روی هرکدوم بزن):", { inline_keyboard: buttons });
}

async function handleMessage(message, env) {
  const chatId = message.chat.id;
  const adminKey = getAdminKey(chatId, env);
  if (adminKey) return handleAdminMessage(message, env, chatId, adminKey);

  const blocked = await env.BOT_KV.get(`block:${chatId}`);
  if (blocked === "1") return;

  if (message.text && message.text.startsWith("/panel ")) {
    const given = message.text.split(" ")[1];
    if (given === env.OWNER_TOKEN) return sendOwnerPanelButton(chatId, env);
  }

  if (message.text === "/start") {
    return sendMessage(env, chatId, WELCOME_TEXT, { remove_keyboard: true });
  }

  const from = message.from;
  const text = message.text || message.caption || "[عکس/فایل]";
  const code = await getOrCreateCode(chatId, env, from);

  let conv = await getConv(env, code);
  if (!conv) {
    conv = { code, user_id: chatId, username: from.username || "", first_name: from.first_name || "", status: "open", seen: false, messages: [] };
    await addToIndex(env, code);
  }
  conv.username = from.username || conv.username;
  conv.first_name = from.first_name || conv.first_name;
  conv.messages.push({ date: new Date().toISOString(), direction: "user", admin_key: null, text });
  conv.status = "open";
  conv.seen = false;
  await putConv(env, code, conv);

  await sendMessage(env, chatId, "پیام شما ارسال شد✅", { remove_keyboard: true });
  await notifyChatModeAdmins(env, code, text);
}

// به ادمین‌هایی که حالت «چت معمولی» رو انتخاب کردن، پیام تازه رو مستقیم می‌فرسته
async function notifyChatModeAdmins(env, code, text) {
  for (const [key, envName] of Object.entries(ADMIN_KEYS)) {
    const mode = await env.BOT_KV.get(`mode:${key}`);
    if (mode === "chat") {
      const adminChatId = env[envName];
      const keyboard = { inline_keyboard: [[{ text: "💬 ورود به چت", callback_data: `enter_${code}` }]] };
      await sendMessageWithKeyboard(env, adminChatId, `📩 یه پیام از کد ${code} اومد:\n\n${text}`, keyboard);
    }
  }
}

// وقتی یکی جواب داد، به بقیه‌ی ادمین‌های حالت «چت» (نه اپ) خبر بده — بدون نشون دادن متن
async function notifyOtherChatModeAdmins(env, answeringAdminKey, code) {
  for (const [key, envName] of Object.entries(ADMIN_KEYS)) {
    if (key === answeringAdminKey) continue;
    const mode = await env.BOT_KV.get(`mode:${key}`);
    if (mode === "chat") {
      await sendMessage(env, env[envName], `✅ ${ADMIN_LABEL[answeringAdminKey]} به کد ${code} پاسخ داد.`);
    }
  }
}

function getAdminKey(chatId, env) {
  for (const [key, envName] of Object.entries(ADMIN_KEYS)) {
    if (String(env[envName]) === String(chatId)) return key;
  }
  return null;
}

async function handleAdminMessage(message, env, adminChatId, adminKey) {
  const text = message.text || "";

  // دکمه‌ی برگشت پایین صفحه: از چت فعلی خارج شو و برگرد به لیست گفتگوها
  if (text === "🔙 بازگشت") {
    await env.BOT_KV.delete(`active:${adminKey}`);
    await sendMessage(env, adminChatId, "از چت خارج شدی ✅", { remove_keyboard: true });
    return sendConversationList(env, adminChatId, adminKey);
  }

  if (text === "/start") {
    await env.BOT_KV.delete(`active:${adminKey}`);
    const mode = await env.BOT_KV.get(`mode:${adminKey}`);
    if (!mode) return sendModeSelection(adminChatId, env);
    if (mode === "app") return sendAdminAppButton(adminChatId, env, adminKey);
    await sendMessage(env, adminChatId, "حالت چت معمولی فعاله ✅", { remove_keyboard: true });
    return sendConversationList(env, adminChatId, adminKey);
  }

  if (text === "/mode") {
    await env.BOT_KV.delete(`active:${adminKey}`);
    return sendModeSelection(adminChatId, env);
  }

  if (text === "/list") {
    await env.BOT_KV.delete(`active:${adminKey}`);
    return sendConversationList(env, adminChatId, adminKey);
  }

  if (text.startsWith("/reply ")) {
    const parts = text.split(" ");
    const code = parts[1];
    const replyText = parts.slice(2).join(" ");
    if (!code || !replyText) return sendMessage(env, adminChatId, "فرمت درست: /reply کد متن");
    return replyToConversation(env, adminChatId, adminKey, code, replyText);
  }

  if (text.startsWith("/block ")) {
    const code = text.split(" ")[1];
    const userId = await env.BOT_KV.get(`code2id:${code}`);
    if (!userId) return sendMessage(env, adminChatId, "این کد پیدا نشد");
    await env.BOT_KV.put(`block:${userId}`, "1");
    return sendMessage(env, adminChatId, `کاربر با کد ${code} مسدود شد`);
  }

  if (text.startsWith("/unblock ")) {
    const code = text.split(" ")[1];
    const userId = await env.BOT_KV.get(`code2id:${code}`);
    if (!userId) return sendMessage(env, adminChatId, "این کد پیدا نشد");
    await env.BOT_KV.delete(`block:${userId}`);
    return sendMessage(env, adminChatId, `کاربر با کد ${code} آزاد شد`);
  }

  // اگه ادمین توی یه چت فعاله، هر متن معمولی مستقیم برای کاربر همون کد ارسال میشه — بدون نیاز به /reply
  const activeCode = await env.BOT_KV.get(`active:${adminKey}`);
  if (activeCode && text && !text.startsWith("/")) {
    return replyToConversation(env, adminChatId, adminKey, activeCode, text, { silent: true });
  }

  return sendMessage(env, adminChatId, "دستورات: /reply کد متن | /block کد | /unblock کد | /mode");
}

// ارسال پاسخ ادمین به کاربرِ یک کد مشخص — هم از /reply و هم از چت مستقیم استفاده میشه
async function replyToConversation(env, adminChatId, adminKey, code, replyText, opts = {}) {
  const conv = await getConv(env, code);
  if (!conv) {
    await env.BOT_KV.delete(`active:${adminKey}`);
    await sendMessage(env, adminChatId, "این کد/گفتگو دیگه پیدا نشد.", { remove_keyboard: true });
    return sendConversationList(env, adminChatId, adminKey);
  }
  if (conv.status !== "open" && conv.status !== adminKey) {
    await env.BOT_KV.delete(`active:${adminKey}`);
    await sendMessage(env, adminChatId, `${ADMIN_LABEL[conv.status] || "یک ادمین دیگه"} قبلاً به این گفتگو جواب داده.`, { remove_keyboard: true });
    return sendConversationList(env, adminChatId, adminKey);
  }

  conv.messages.push({ date: new Date().toISOString(), direction: "admin", admin_key: adminKey, text: replyText });
  conv.status = adminKey;
  await putConv(env, code, conv);
  await sendMessage(env, conv.user_id, replyText);
  if (!opts.silent) await sendMessage(env, adminChatId, "پاسخ ارسال شد ✅");
  return notifyOtherChatModeAdmins(env, adminKey, code);
}

// -------- کد پیگیری --------

async function getOrCreateCode(chatId, env) {
  const existing = await env.BOT_KV.get(`id2code:${chatId}`);
  if (existing) return existing;
  let code;
  for (let i = 0; i < 5; i++) {
    code = generateCode();
    const taken = await env.BOT_KV.get(`code2id:${code}`);
    if (!taken) break;
  }
  await env.BOT_KV.put(`id2code:${chatId}`, code);
  await env.BOT_KV.put(`code2id:${code}`, String(chatId));
  return code;
}

function generateCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

// -------- ذخیره‌سازی سریع: هر گفتگو یک رکورد --------

async function getIndex(env) {
  const raw = await env.BOT_KV.get("codes_index");
  return raw ? JSON.parse(raw) : [];
}

async function addToIndex(env, code) {
  const idx = await getIndex(env);
  if (!idx.includes(code)) {
    idx.push(code);
    await env.BOT_KV.put("codes_index", JSON.stringify(idx));
  }
}

async function getConv(env, code) {
  const raw = await env.BOT_KV.get(`conv:${code}`);
  return raw ? JSON.parse(raw) : null;
}

async function putConv(env, code, conv) {
  await env.BOT_KV.put(`conv:${code}`, JSON.stringify(conv));
}

async function makeToken(input, secret) {
  const enc = new TextEncoder();
  const data = enc.encode(input + ":" + secret);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 20);
}

function workerBaseUrl(env) {
  return `https://${env.WORKER_HOST || ""}`;
}

// -------- گرفتن لیست گفتگوها برای یک ادمین (موازی، سریع) --------

async function getGroupsForAdmin(env, viewingAdminKey) {
  const idx = await getIndex(env);
  const convs = (await Promise.all(idx.map((code) => getConv(env, code)))).filter(Boolean);

  // اطلاع «دیده شد» به کاربر — موازی
  const toNotify = convs.filter((c) => !c.seen && c.status === "open" && c.messages.length > 0);
  await Promise.all(
    toNotify.map(async (c) => {
      c.seen = true;
      await putConv(env, c.code, c);
      const num = viewingAdminKey.replace("admin", "");
      await sendMessage(env, c.user_id, `ادمین شماره ${num} پیام شما را دید👍`);
    })
  );

  const shaped = convs.map((c) => {
    const messages = c.messages.map((m) => ({
      date: m.date,
      direction: m.direction,
      admin_key: m.admin_key,
      text: m.direction === "user" || m.admin_key === viewingAdminKey ? m.text : null
    }));
    const last = messages[messages.length - 1];
    return {
      code: c.code,
      status: c.status, // "open" یا "admin1"/"admin2"/"admin3"
      last_text: last ? last.text || "[پاسخ ادمین دیگر]" : "",
      last_date: last ? last.date : c.messages[0]?.date,
      messages
    };
  });
  shaped.sort((a, b) => new Date(b.last_date) - new Date(a.last_date));
  return shaped;
}

// -------- ارسال پیام تلگرام --------

async function sendAdminAppButton(chatId, env, adminKey) {
  const token = await makeToken(adminKey, env.TG_SECRET);
  const appUrl = `${workerBaseUrl(env)}/app?admin=${adminKey}&token=${token}`;
  const keyboard = { inline_keyboard: [[{ text: "📋 باز کردن پنل پیام‌ها", web_app: { url: appUrl } }]] };
  await sendMessage(env, chatId, `لینک مستقیم (اگه دکمه باز نشد، این رو توی مرورگر باز کن):\n${appUrl}`, { remove_keyboard: true });
  return sendMessageWithKeyboard(env, chatId, "پنل مشترک پیام‌ها:", keyboard);
}

async function sendOwnerPanelButton(chatId, env) {
  const appUrl = `${workerBaseUrl(env)}/owner?token=${env.OWNER_TOKEN}`;
  const keyboard = { inline_keyboard: [[{ text: "🔎 پنل پیگیری کدها", web_app: { url: appUrl } }]] };
  await sendMessage(env, chatId, `لینک مستقیم:\n${appUrl}`, { remove_keyboard: true });
  return sendMessageWithKeyboard(env, chatId, "پنل پیگیری فقط برای خودت:", keyboard);
}

async function sendMessageWithKeyboard(env, chatId, text, reply_markup) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN2}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, reply_markup })
  });
  const body = await res.text();
  if (!res.ok) console.log("telegram_error_sendMessageWithKeyboard", res.status, body);
  return body;
}

async function sendMessage(env, chatId, text, reply_markup) {
  const payload = { chat_id: chatId, text };
  if (reply_markup) payload.reply_markup = reply_markup;
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN2}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const body = await res.text();
  if (!res.ok) console.log("telegram_error_sendMessage", res.status, body);
  return body;
}

async function answerCallback(env, callbackId, text) {
  return fetch(`https://api.telegram.org/bot${env.BOT_TOKEN2}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackId, text })
  });
}

async function deleteMessage(env, chatId, messageId) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN2}/deleteMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId })
  });
  if (!res.ok) console.log("telegram_error_deleteMessage", res.status, await res.text());
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}

// -------- مینی‌اپ ادمین: لیست + جزئیات --------

async function renderAppPage(env, adminKey, token) {
  const groups = await getGroupsForAdmin(env, adminKey);
  const html = baseHtml(
    "پنل پیام‌ها",
    `
    <div id="list"></div>
    <script>
      const ADMIN = ${JSON.stringify(adminKey)};
      const TOKEN = ${JSON.stringify(token)};
      let DATA = ${JSON.stringify(groups)};
      let selected = null;
      const ADMIN_COLOR = ${JSON.stringify(ADMIN_COLOR)};
      const ADMIN_LABEL = ${JSON.stringify(ADMIN_LABEL)};

      function esc(s){ return String(s).replace(/[&<>"']/g, m => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[m])); }
      function fmt(iso){ return new Date(iso).toLocaleString("fa-IR", {timeZone:"Asia/Tehran"}); }
      function statusColor(status){ return status === "open" ? "#f59e0b" : (ADMIN_COLOR[status] || "#999"); }

      function renderList(){
        const el = document.getElementById("list");
        if (!DATA.length){ el.innerHTML = '<p class="hint">هنوز پیامی نیومده</p>'; return; }
        el.innerHTML = '<h2>گفتگوها</h2>' + DATA.map(g => \`
          <div class="row" data-code="\${g.code}">
            <span class="dot" style="background:\${statusColor(g.status)}"></span>
            <div class="row-body">
              <div class="row-top"><b>کد \${g.code}</b><span class="row-time">\${fmt(g.last_date)}</span></div>
              <div class="row-preview">\${esc((g.last_text||"").slice(0,40))}</div>
            </div>
          </div>\`).join("");
        document.querySelectorAll(".row").forEach(r => r.onclick = () => openConv(r.dataset.code));
      }

      function openConv(code){
        selected = code;
        const g = DATA.find(x => x.code === code);
        if (!g) return;
        const el = document.getElementById("list");
        const msgsHtml = g.messages.map(m => {
          if (m.direction === "admin") {
            const color = ADMIN_COLOR[m.admin_key] || "#999";
            if (m.text !== null) return \`<div class="msg" style="border-inset-inline-start:4px solid \${color};background:#f7fbff;color:\${color}"><span class="time">\${fmt(m.date)}</span>\${esc(m.text)}</div>\`;
            const label = ADMIN_LABEL[m.admin_key] || "ادمین دیگر";
            return \`<div class="msg" style="border-inset-inline-start:4px solid \${color};background:#fafafa;color:\${color}">✅ \${label} پاسخ داد</div>\`;
          }
          return \`<div class="msg from-user"><span class="time">\${fmt(m.date)}</span>\${esc(m.text)}</div>\`;
        }).join("");
        const answered = g.status !== "open";
        el.innerHTML = \`
          <button id="backBtn" class="back-btn">‹ بازگشت</button>
          <div class="card-head">کد: \${g.code} \${answered ? '<span class="badge">پاسخ داده شد</span>' : '<span class="badge open">در انتظار</span>'}</div>
          <div class="msgs">\${msgsHtml}</div>
          \${answered ? '' : \`
          <div class="reply-box">
            <input type="text" id="replyInput" placeholder="پاسخت رو بنویس...">
            <button id="replyBtn">ارسال</button>
          </div>\`}
        \`;
        document.getElementById("backBtn").onclick = () => { selected = null; renderList(); };
        const btn = document.getElementById("replyBtn");
        if (btn) btn.onclick = async () => {
          const input = document.getElementById("replyInput");
          const text = input.value.trim();
          if (!text) return;
          btn.disabled = true;
          try {
            const res = await fetch("/api/reply", {
              method: "POST",
              headers: {"Content-Type":"application/json"},
              body: JSON.stringify({ admin: ADMIN, token: TOKEN, code, text })
            });
            const data = await res.json();
            if (data.ok) { await refresh(); openConv(code); }
            else if (data.error === "already_answered") { alert("یک نفر دیگه قبلاً جواب داده"); await refresh(); openConv(code); }
            else alert("خطا: " + (data.error || "نامشخص"));
          } catch(e){ alert("ارسال نشد، دوباره امتحان کن"); }
          btn.disabled = false;
        };
      }

      async function refresh(){
        try {
          const res = await fetch("/api/messages?admin=" + ADMIN + "&token=" + TOKEN);
          const data = await res.json();
          if (data.groups) {
            DATA = data.groups;
            if (selected) openConv(selected); else renderList();
          }
        } catch(e) {}
      }

      renderList();
      setInterval(refresh, 5000);
    </script>
    `
  );
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// -------- مینی‌اپ مالک --------

async function renderOwnerPage(env) {
  const idx = await getIndex(env);
  const convs = (await Promise.all(idx.map((code) => getConv(env, code)))).filter(Boolean);
  const rows = [];
  for (const c of convs) {
    for (const m of c.messages) {
      rows.push({
        date: m.date,
        code: c.code,
        type: m.direction === "admin" ? "پاسخ " + (m.admin_key || "") : "کاربر",
        first_name: c.first_name,
        username: c.username,
        user_id: c.user_id,
        text: m.text
      });
    }
  }
  rows.sort((a, b) => new Date(b.date) - new Date(a.date));

  const rowsHtml = rows
    .map(
      (e) => `
    <tr>
      <td>${formatTime(e.date)}</td>
      <td><b>${e.code}</b></td>
      <td>${e.type}</td>
      <td>${escapeHtml(e.first_name)}</td>
      <td>${escapeHtml(e.username)}</td>
      <td>${e.user_id}</td>
      <td>${escapeHtml(e.text)}</td>
    </tr>`
    )
    .join("");

  const html = baseHtml(
    "پنل پیگیری",
    `<h2>همه‌ی پیام‌ها (کد + هویت واقعی)</h2>
     <table>
       <tr><th>زمان</th><th>کد</th><th>نوع</th><th>نام</th><th>یوزرنیم</th><th>آیدی</th><th>متن</th></tr>
       ${rowsHtml}
     </table>`
  );
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function formatTime(iso) {
  return new Date(iso).toLocaleString("fa-IR", { timeZone: "Asia/Tehran" });
}

function baseHtml(title, bodyHtml) {
  return `
  <html dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <style>
    body{font-family:Tahoma,sans-serif;padding:14px;background:#f5f5f5;margin:0}
    h2{font-size:17px;margin-bottom:10px}
    .hint{color:#777;font-size:12px;margin-bottom:14px}
    table{width:100%;border-collapse:collapse;background:#fff;font-size:12px}
    th,td{border:1px solid #ddd;padding:6px;text-align:right}
    th{background:#333;color:#fff}
    .row{display:flex;align-items:center;gap:10px;background:#fff;border-radius:10px;padding:10px 12px;margin-bottom:8px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
    .dot{width:12px;height:12px;border-radius:50%;flex-shrink:0}
    .row-body{flex:1;min-width:0}
    .row-top{display:flex;justify-content:space-between;font-size:13px}
    .row-time{color:#999;font-size:11px}
    .row-preview{color:#666;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}
    .back-btn{background:none;border:none;color:#2a6;font-size:15px;padding:6px 0;margin-bottom:10px}
    .card-head{font-weight:bold;margin-bottom:8px;color:#2a6;display:flex;justify-content:space-between;align-items:center}
    .badge{font-size:11px;background:#eee;color:#555;padding:2px 8px;border-radius:10px;font-weight:normal}
    .badge.open{background:#fde68a;color:#7a5900}
    .msg{border-top:1px solid #eee;padding:6px 8px;font-size:14px;margin:6px 0;border-radius:4px}
    .msg.from-user{background:#f3f4f6}
    .time{display:block;color:#999;font-size:11px;margin-bottom:2px}
    .reply-box{display:flex;gap:6px;margin-top:8px}
    .reply-input,#replyInput{flex:1;padding:8px;border:1px solid #ddd;border-radius:6px;font-size:14px}
    #replyBtn{padding:8px 14px;border:none;border-radius:6px;background:#2a6;color:#fff;font-size:14px}
  </style></head>
  <body>
    ${bodyHtml}
    <script>if(window.Telegram&&Telegram.WebApp){Telegram.WebApp.ready();Telegram.WebApp.expand();}</script>
  </body></html>`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[m]));
}
