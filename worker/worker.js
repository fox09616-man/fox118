// ============================================================================
// بوت تيليجرام لضغط الفيديو (Cloudflare Worker) ← يشغّل GitHub Actions
//
// Secrets:   BOT_TOKEN, GITHUB_TOKEN, BOT_PASSWORD
// KV:        SESSIONS            (الجلسات والإعدادات)
// Durable Object:  JOBS  ←  class JobState   (حالة كل عملية: التقدم وتعديل الرسالة)
// اختيارية:  WEBHOOK_SECRET, GITHUB_REPO, GITHUB_WORKFLOW, GITHUB_REF
//
// فكرة التقدم:
//   - كل عملية لها كائن JobState واحد، يستقبل تقارير GitHub Actions على التوالي (واحدًا بعد الآخر).
//   - لكل جزء قيمة تبدأ من 0 وتزيد حتى 100؛ النسبة = مجموع قيم الأجزاء ÷ عددها.
//   - الكائن هو الكاتب الوحيد لرسالة التقدم، ويعدّلها مرة كل 5 ثوانٍ على الأكثر.
// ============================================================================

const DEFAULT_REPO = "fox09616-man/fox118";
const DEFAULT_WORKFLOW = "compress.yml";
const DEFAULT_REF = "main";
const RESOLUTIONS = ["240", "360", "480", "720", "1080"];

const MAX_AUTH_FAILURES = 5;
const AUTH_LOCK_SECONDS = 900;
const SESSION_TTL_SECONDS = 3600;
const JOB_TTL_SECONDS = 172800;
const EDIT_INTERVAL_MS = 5000;
const MAX_RENDER_RETRIES = 6;
const BAR_LENGTH = 20;
const MAX_NAME_LENGTH = 120;

const MEDIA_EXT_RE =
  /\.(tar\.gz|tar\.bz2|tar\.xz|mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts|m2ts|mts|vob|3gp|3g2|ogv|mpeg|mpg|m3u8|mp3|m4a|aac|opus|ogg|oga|wav|flac|wma|amr|ac3|dts|mka|aiff|zip|rar|7z|tar|gz|tgz|bz2|xz|zst|iso)$/i;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // تقدم قادم من GitHub Actions
    if (request.method === "POST" && url.pathname === "/progress") {
      return handleProgress(request, env);
    }

    if (request.method !== "POST") {
      return new Response("OK", { status: 200 });
    }

    if (env.WEBHOOK_SECRET) {
      const got = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      if (!safeEqual(got, env.WEBHOOK_SECRET)) {
        return new Response("Forbidden", { status: 403 });
      }
    }

    const cfg = {
      botToken: env.BOT_TOKEN,
      githubToken: env.GITHUB_TOKEN,
      repo: env.GITHUB_REPO || DEFAULT_REPO,
      workflow: env.GITHUB_WORKFLOW || DEFAULT_WORKFLOW,
      ref: env.GITHUB_REF || DEFAULT_REF,
      origin: url.origin,
    };

    let errorChatId = null;
    try {
      const update = await request.json();
      errorChatId = update?.message?.chat?.id ?? update?.callback_query?.message?.chat?.id ?? null;

      if (update.message && isVideoMessage(update.message)) {
        await handleVideo(env, cfg, update.message);
      } else if (update.message && update.message.text !== undefined) {
        await handleText(env, cfg, update.message);
      } else if (update.callback_query) {
        await handleCallback(env, cfg, update.callback_query);
      }
    } catch (error) {
      console.error("Worker handler error:", error?.message, error?.stack);
      if (errorChatId !== null) {
        try {
          await sendMessage(cfg.botToken, errorChatId, "⚠️ حدث خطأ داخلي غير متوقع. حاول مرة أخرى، وإن تكرر أرسل /cancel ثم ابدأ من جديد.");
        } catch {
          // لا شيء
        }
      }
    }

    return ok();
  },
};

// ===========================================================================
// JobState — حالة عملية واحدة (Durable Object)
// ===========================================================================

export class JobState {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.chain = Promise.resolve();
  }

  // كل الطلبات تُنفَّذ بالتتابع: لا تعارض بين تقارير الأجزاء المتوازية.
  serialize(task) {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => {});
    return run;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    let body = {};
    if (request.method === "POST") {
      try {
        body = await request.json();
      } catch {
        body = {};
      }
    }
    try {
      return await this.serialize(() => this.route(path, body));
    } catch (error) {
      console.error("JobState error:", error?.message, error?.stack);
      return new Response("Internal error", { status: 500 });
    }
  }

  async alarm() {
    await this.serialize(async () => {
      const meta = await this.state.storage.get("meta");
      if (meta) await this.render(meta, true);
    });
  }

  async route(path, body) {
    if (path === "/init") return this.init(body);

    const meta = await this.state.storage.get("meta");
    if (!meta) return new Response("Unknown job", { status: 404 });

    if (path === "/status") return jsonResponse({ status: meta.status });
    if (path === "/report") return this.report(body, meta);
    if (path === "/cancel") {
      meta.status = "cancelled";
      await this.save(meta);
      await this.render(meta, true);
      return ok();
    }
    return new Response("Not found", { status: 404 });
  }

  async init(body) {
    const meta = {
      chat_id: body.chat_id,
      name: String(body.name || "video"),
      message_id: null,
      status: "running",
      total: 0,          // عدد الأجزاء (يُعرف بعد التقطيع)
      chunks: {},        // رقم الجزء → نسبته (0..100)
      dl: 0,
      dl_speed: 0,
      up: 0,
      up_speed: 0,
      last_text: "",
      last_edit: 0,
      retries: 0,
    };
    await this.save(meta);
    await this.render(meta, true);
    return ok();
  }

  async report(body, meta) {
    const kind = String(body.kind || "");
    const percent = clampPercent(body.percent);
    // الإجبار على الرسم الفوري للحالات النهائية فقط؛ البقية تلتزم بمرة كل 5 ثوانٍ.
    let force = false;

    if (kind === "split") {
      const total = Number.parseInt(body.total, 10);
      if (total > 0) meta.total = total;
    } else if (kind === "download") {
      if (!meta.dl_start && percent > 0) meta.dl_start = Date.now();
      meta.dl = Math.max(meta.dl, percent);
      meta.dl_speed = percent >= 100 ? 0 : Math.max(0, Number(body.speed) || 0);
    } else if (kind === "encode") {
      const key = chunkKey(body.chunk);
      const previous = meta.chunks[key] || 0;
      const next = Math.max(previous, percent);
      if (!meta.chunk_start) meta.chunk_start = {};
      if (!meta.chunk_start[key] && next > 0) meta.chunk_start[key] = Date.now();
      meta.chunks[key] = next;
    } else if (kind === "upload") {
      if (!meta.up_start && percent > 0) meta.up_start = Date.now();
      meta.up = Math.max(meta.up, percent);
      meta.up_speed = percent >= 100 ? 0 : Math.max(0, Number(body.speed) || 0);
      force = percent >= 100;
    } else if (kind === "failed") {
      meta.status = "failed";
      force = true;
    } else {
      return new Response("Unknown kind", { status: 400 });
    }

    await this.save(meta);
    await this.render(meta, force);
    return ok();
  }

  async save(meta) {
    await this.state.storage.put("meta", meta);
  }

  // يرسم الرسالة. التعديل لا يتجاوز مرة كل 5 ثوانٍ؛ وما يتأخر يُرسم لاحقًا بمنبّه (alarm) بآخر حالة.
  async render(meta, force) {
    const now = Date.now();
    if (!force && meta.message_id && now - (meta.last_edit || 0) < EDIT_INTERVAL_MS) {
      await this.state.storage.setAlarm((meta.last_edit || 0) + EDIT_INTERVAL_MS);
      return;
    }

    const text = renderProgress(meta);
    if (text === meta.last_text) return;

    let delivered = false;
    if (meta.message_id) {
      const res = await sendTelegram(this.env.BOT_TOKEN, "editMessageText", {
        chat_id: meta.chat_id,
        message_id: meta.message_id,
        text,
      });
      if (res.ok) {
        delivered = true;
      } else {
        const description = String(res.description || "");
        if (description.includes("message is not modified")) {
          delivered = true;
        } else if (!isMessageGone(description)) {
          // ضغط مؤقت أو خطأ عابر: لا نرسل رسالة جديدة أبدًا هنا، بل نعيد المحاولة لاحقًا.
          await this.retryLater(meta);
          return;
        }
      }
    }

    if (!delivered) {
      // لا توجد رسالة بعد، أو حُذفت الرسالة الأصلية: رسالة واحدة جديدة نتابع عليها.
      const sent = await sendTelegram(this.env.BOT_TOKEN, "sendMessage", {
        chat_id: meta.chat_id,
        text,
      });
      if (!sent.ok) {
        await this.retryLater(meta);
        return;
      }
      meta.message_id = sent.result.message_id;
    }

    meta.last_text = text;
    meta.last_edit = Date.now();
    meta.retries = 0;
    await this.save(meta);
  }

  async retryLater(meta) {
    meta.retries = (meta.retries || 0) + 1;
    await this.save(meta);
    if (meta.retries <= MAX_RENDER_RETRIES) {
      await this.state.storage.setAlarm(Date.now() + EDIT_INTERVAL_MS);
    }
  }
}

function isMessageGone(description) {
  return (
    description.includes("message to edit not found") ||
    description.includes("MESSAGE_ID_INVALID") ||
    description.includes("message can't be edited")
  );
}

function chunkKey(chunk) {
  const digits = String(chunk ?? "0").replace(/[^0-9]/g, "") || "0";
  return digits.padStart(3, "0");
}

// ---------------------------------------------------------------------------
// رسم رسالة التقدم
// ---------------------------------------------------------------------------

function progressState(meta) {
  // لكل جزء قيمة ابتدائية 0؛ النسبة = (مجموع القيم) ÷ (عدد الأجزاء الكلي).
  const count = meta.total > 0 ? meta.total : Object.keys(meta.chunks).length;
  let sum = 0;
  let done = 0;
  if (meta.total > 0) {
    for (let i = 0; i < meta.total; i += 1) {
      const value = meta.chunks[String(i).padStart(3, "0")] || 0;
      sum += value;
      if (value >= 100) done += 1;
    }
  } else {
    for (const value of Object.values(meta.chunks)) {
      sum += value;
      if (value >= 100) done += 1;
    }
  }
  return {
    count,
    done,
    encodePercent: count > 0 ? Math.min(100, Math.floor(sum / count)) : 0,
    encodeStarted: sum > 0,
  };
}

function activeStage(meta, enc) {
  const encodeDone = meta.total > 0 && enc.done >= meta.total;
  if (meta.up > 0 || encodeDone) return "upload";
  if (meta.dl >= 100 || enc.encodeStarted) return "encode";
  return "download";
}

function renderProgress(meta, now = Date.now()) {
  const enc = progressState(meta);
  const finished = meta.status === "done" || meta.up >= 100;
  const active = activeStage(meta, enc);
  const order = ["download", "encode", "upload"];
  const titles = { download: "تحميل الملف", encode: "ضغط الملف", upload: "رفع الملف" };
  const percents = { download: meta.dl, encode: enc.encodePercent, upload: meta.up };
  const speeds = { download: meta.dl_speed, upload: meta.up_speed };

  const lines = ["📊 تقدم العملية", ""];
  if (meta.name) lines.push(`📁 ${meta.name}`, "");

  order.forEach((stage, i) => {
    let status;
    if (finished) status = "done";
    else if (stage === active) status = "active";
    else if (i < order.indexOf(active)) status = "done";
    else status = "pending";

    const icon = status === "done" ? "✅" : status === "active" ? "🔄" : "⏳";
    lines.push(`${icon} ${i + 1}/3 ${titles[stage]}`);

    if (status === "active") {
      const pct = percents[stage];
      lines.push(`${progressBar(pct)} ${pct}%`);
      if (stage === "encode" && enc.count > 0) {
        lines.push(`🧩 ${enc.done}/${enc.count} جزء`);
      }
      if ((stage === "download" || stage === "upload") && speeds[stage] > 0) {
        lines.push(`⚡ ${formatSpeed(speeds[stage])}`);
      }
      lines.push(formatRemaining(stageEta(stage, meta, enc, now)));
    }
  });

  if (meta.status === "failed") lines.push("", "❌ فشلت العملية");
  else if (meta.status === "cancelled") lines.push("", "🚫 تم إلغاء العملية");
  else if (finished) lines.push("", "✅ تم إرسال الملف");

  return lines.join("\n");
}

// الوقت المتبقي: يُقدَّر من الوقت المنقضي ونسبة الإنجاز، لأن الـ Worker لا يعرف حجم الملف.
// يبدأ التقدير بعد 10 ثوانٍ من أول نسبة صالحة، وإلا يظهر "جارٍ الحساب".
function etaSimple(startMs, percent, now) {
  if (!startMs || percent <= 0) return null;
  const elapsed = (now - startMs) / 1000;
  if (elapsed < 10) return null;
  if (percent >= 100) return 0;
  return (elapsed * (100 - percent)) / percent;
}

// الضغط: العملية لا تنتهي إلا بانتهاء أبطأ جزء، فنأخذ الأكبر من تقديرات الأجزاء غير المكتملة.
function etaEncode(meta, now) {
  if (!(meta.total > 0)) return null;
  let worst = 0;
  for (let i = 0; i < meta.total; i += 1) {
    const key = String(i).padStart(3, "0");
    const p = meta.chunks[key] || 0;
    if (p >= 100) continue;
    const eta = etaSimple(meta.chunk_start?.[key], p, now);
    if (eta === null) return null;
    worst = Math.max(worst, eta);
  }
  return worst;
}

function stageEta(stage, meta, enc, now) {
  if (stage === "download") return etaSimple(meta.dl_start, meta.dl, now);
  if (stage === "upload") return etaSimple(meta.up_start, meta.up, now);
  return etaEncode(meta, now);
}

function formatRemaining(seconds) {
  if (seconds === null || seconds === undefined) return "⏱ جارٍ الحساب";
  if (seconds < 60) return "⏱ متبقٍ أقل من دقيقة";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `⏱ متبقٍ حوالي ${minutes} د`;
  return `⏱ متبقٍ حوالي ${Math.floor(minutes / 60)} س ${minutes % 60} د`;
}

function progressBar(percent) {
  const filled = Math.round((percent / 100) * BAR_LENGTH);
  return "█".repeat(filled) + "░".repeat(BAR_LENGTH - filled);
}

function formatSpeed(bytesPerSecond) {
  const mb = bytesPerSecond / 1048576;
  if (mb >= 1) return `${mb.toFixed(1)} MB/s`;
  return `${Math.round(bytesPerSecond / 1024)} KB/s`;
}

function clampPercent(value) {
  const n = Math.round(Number(value) || 0);
  return Math.max(0, Math.min(100, n));
}

// ---------------------------------------------------------------------------
// استقبال التقدم من GitHub Actions ← إلى كائن العملية
// ---------------------------------------------------------------------------

function jobStub(env, jobId) {
  return env.JOBS.get(env.JOBS.idFromName(jobId));
}

async function handleProgress(request, env) {
  if (!env.JOBS) return new Response("JOBS binding missing", { status: 500 });

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  const jobId = String(body.job_id || "");
  if (!/^[a-f0-9]{10}$/.test(jobId)) {
    return new Response("Bad job", { status: 400 });
  }
  if (!["split", "download", "encode", "upload", "failed"].includes(String(body.kind || ""))) {
    return new Response("Unknown kind", { status: 400 });
  }

  const response = await jobStub(env, jobId).fetch("https://job/report", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return new Response(await response.text(), { status: response.status });
}

// ---------------------------------------------------------------------------
// المعالجات الرئيسية
// ---------------------------------------------------------------------------

function isVideoMessage(message) {
  return Boolean(
    message.video ||
      message.audio ||
      message.voice ||
      message.video_note ||
      message.animation ||
      message.document,
  );
}

async function isAuthorized(env, chatId) {
  return Boolean(await env.SESSIONS.get(`authorized:${chatId}`));
}

function isSetupBusy(session) {
  return Boolean(
    session.configuring_preset ||
      session.awaiting_preset ||
      session.awaiting_target_value ||
      session.awaiting_res ||
      session.awaiting_filename ||
      session.awaiting_series_title ||
      session.awaiting_episode_start,
  );
}

function hasActiveSession(session) {
  return Object.keys(session).length > 0;
}

const BUSY_MESSAGE = "⚠️ أنت في منتصف عملية إعداد. أكمل الإعداد أولاً أو ألغِ العملية بـ /cancel.";

async function handleVideo(env, cfg, message) {
  const chatId = message.chat.id;

  if (!(await isAuthorized(env, chatId))) {
    await sendMessage(cfg.botToken, chatId, "🔒 هذا البوت خاص. أرسل كلمة المرور للمتابعة:");
    return;
  }

  const session = (await getSession(env, chatId)) || {};
  if (isSetupBusy(session)) {
    await sendMessage(cfg.botToken, chatId, BUSY_MESSAGE);
    return;
  }

  const defaultName = extractDefaultName(message);
  const preset = await getPreset(env, chatId);

  if (preset && preset.active) {
    await runAutomatic(env, cfg, chatId, preset, { message_id: message.message_id, url: "" }, defaultName);
    return;
  }

  await setSession(env, chatId, {
    message_id: message.message_id,
    url: "",
    default_name: defaultName,
  });
  await sendCodecKeyboard(cfg.botToken, chatId);
}

async function handleText(env, cfg, message) {
  const chatId = message.chat.id;
  const rawText = message.text.trim();

  if (!(await isAuthorized(env, chatId))) {
    await handleUnauthorizedText(env, cfg, message, rawText);
    return;
  }

  const text = rawText.replace(/^(\/[A-Za-z0-9_]+)@\w+/, "$1");
  const session = (await getSession(env, chatId)) || {};

  if (isAnyLink(text)) {
    if (isSetupBusy(session)) {
      await sendMessage(cfg.botToken, chatId, BUSY_MESSAGE);
      return;
    }

    const preset = await getPreset(env, chatId);
    const linkInfo = extractLinkInfo(text);

    if (preset && preset.active) {
      await runAutomatic(env, cfg, chatId, preset, { message_id: "", url: text }, linkInfo.name || "video");
    } else {
      await setSession(env, chatId, {
        message_id: "",
        url: text,
        default_name: linkInfo.name,
      });
      await sendCodecKeyboard(cfg.botToken, chatId);
    }
    return;
  }

  if (text === "/start") {
    await sendMessage(cfg.botToken, chatId, startMessage(await getPreset(env, chatId)));
    return;
  }

  if (text === "/cancel_job") {
    await cancelLastJob(env, cfg, chatId);
    return;
  }

  if (text === "/setup" || text === "/settings") {
    await setSession(env, chatId, { configuring_preset: true });
    await sendCodecKeyboard(cfg.botToken, chatId);
    return;
  }

  if (text === "/preset") {
    await sendMessage(cfg.botToken, chatId, presetStatusText(await getPreset(env, chatId)));
    return;
  }

  if (text === "/auto_off") {
    const preset = await getPreset(env, chatId);
    if (!preset) {
      await sendMessage(cfg.botToken, chatId, "لا يوجد إعداد محفوظ أصلاً.");
    } else {
      preset.active = false;
      await setPreset(env, chatId, preset);
      await sendMessage(cfg.botToken, chatId, "⏸️ تم إيقاف الوضع التلقائي. أرسل فيديو وستُسأل عن الإعدادات.");
    }
    return;
  }

  if (text === "/auto_on") {
    const preset = await getPreset(env, chatId);
    if (!preset) {
      await sendMessage(cfg.botToken, chatId, "لا يوجد إعداد محفوظ. استخدم /setup أولاً.");
    } else {
      preset.active = true;
      await setPreset(env, chatId, preset);
      await sendMessage(cfg.botToken, chatId, `▶️ تم تفعيل الوضع التلقائي.\n${presetStatusText(preset)}`);
    }
    return;
  }

  if (text === "/cancel") {
    await deleteSession(env, chatId);
    await sendMessage(cfg.botToken, chatId, "🚫 تم إلغاء العملية.");
    return;
  }

  // ============ مدخلات الإعداد النصية ============
  if (session.awaiting_series_title) {
    const seriesTitle = cleanFileName(text);
    if (!seriesTitle) {
      await sendMessage(cfg.botToken, chatId, "📝 أرسل اسماً صحيحاً للمسلسل، مثل: Solo Leveling S02\n\nللإلغاء أرسل /cancel");
      return;
    }
    session.series_title = seriesTitle;
    session.awaiting_series_title = false;
    session.awaiting_episode_start = true;
    await setSession(env, chatId, session);
    await sendMessage(cfg.botToken, chatId, `✅ اسم السلسلة: ${seriesTitle}\n🔢 أرسل رقم الحلقة الأولى، مثل: 1\n\nللإلغاء أرسل /cancel`);
    return;
  }

  if (session.awaiting_episode_start) {
    if (!/^[1-9]\d{0,5}$/.test(text)) {
      await sendMessage(cfg.botToken, chatId, "🔢 أرسل رقم حلقة موجباً فقط، مثل: 1 أو 12.\n\nللإلغاء أرسل /cancel");
      return;
    }
    session.next_episode = Number.parseInt(text, 10);
    session.awaiting_episode_start = false;
    await setSession(env, chatId, session);
    await savePresetAndConfirm(env, cfg.botToken, chatId, session);
    return;
  }

  // ============ سرعة AV1 ============
  if (session.awaiting_preset) {
    const codec = session.codec || "av1";
    if (!isValidPreset(codec, text)) {
      await sendMessage(cfg.botToken, chatId, "أرسل رقم سرعة AV1 من 0 إلى 13 فقط:\n\nللإلغاء أرسل /cancel");
      return;
    }

    session.preset = text;
    session.awaiting_preset = false;
    await sendMessage(cfg.botToken, chatId, `✅ تم تسجيل AV1 preset: ${text}`);
    await setSession(env, chatId, session);
    await sendEncodeMethodKeyboard(cfg.botToken, chatId);
    return;
  }

  // ============ القيمة (CRF/معدل البت) ============
  if (session.awaiting_target_value) {
    const value = normalizeTargetValue(session.codec, session.encode_method, text);
    if (value === null) {
      await sendMessage(cfg.botToken, chatId, targetValueHint(session.codec, session.encode_method) + "\n\nللإلغاء أرسل /cancel");
      return;
    }

    session.target_value = value;
    session.awaiting_target_value = false;
    await setSession(env, chatId, session);

    if (session.codec === "audio") {
      if (session.configuring_preset) {
        await sendAutoNamingKeyboard(cfg.botToken, chatId);
      } else {
        session.awaiting_filename = true;
        await setSession(env, chatId, session);
        await promptFilename(cfg.botToken, chatId, session.default_name);
      }
    } else {
      await sendMessage(cfg.botToken, chatId, `✅ تم تسجيل القيمة: ${value}`);
      await sendQualityKeyboard(cfg.botToken, chatId, RESOLUTIONS);
    }
    return;
  }

  // ============ الدقة ============
  if (session.awaiting_res) {
    if (!isValidResolution(text)) {
      await sendMessage(cfg.botToken, chatId, "أرسل ارتفاعاً صحيحاً بين 144 و2160، مثل 550:\n\nللإلغاء أرسل /cancel");
      return;
    }
    session.resolution = String(Number.parseInt(text, 10));
    session.awaiting_res = false;
    await setSession(env, chatId, session);
    await continueAfterResolution(env, cfg, chatId, session);
    return;
  }

  // ============ الاسم النهائي ============
  if (session.awaiting_filename) {
    session.filename = cleanFileName(text) || cleanFileName(session.default_name) || "video";
    session.awaiting_filename = false;
    await startJob(env, cfg, chatId, session);
    return;
  }

  await sendMessage(cfg.botToken, chatId, "📤 أرسل فيديو أو ملفاً صوتياً أو أرشيفاً أو أي رابط للبدء، أو استخدم /setup لحفظ إعداد تلقائي.");
}

async function handleUnauthorizedText(env, cfg, message, rawText) {
  const chatId = message.chat.id;
  const prompt = "🔒 هذا البوت خاص. أرسل كلمة المرور للمتابعة:";

  if (rawText.startsWith("/")) {
    await sendMessage(cfg.botToken, chatId, prompt);
    return;
  }

  const lockKey = `authfail:${chatId}`;
  const failures = Number.parseInt((await env.SESSIONS.get(lockKey)) || "0", 10) || 0;
  if (failures >= MAX_AUTH_FAILURES) {
    await sendMessage(cfg.botToken, chatId, "⛔ محاولات كثيرة خاطئة. حاول مجدداً بعد 15 دقيقة.");
    return;
  }

  if (env.BOT_PASSWORD && safeEqual(rawText, env.BOT_PASSWORD)) {
    await env.SESSIONS.put(`authorized:${chatId}`, "true");
    await env.SESSIONS.delete(lockKey);
    await deleteMessage(cfg.botToken, chatId, message.message_id);
    await sendMessage(cfg.botToken, chatId, "✅ تم التحقق بنجاح. أرسل /start للبدء.");
    return;
  }

  await env.SESSIONS.put(lockKey, String(failures + 1), { expirationTtl: AUTH_LOCK_SECONDS });
  await deleteMessage(cfg.botToken, chatId, message.message_id);
  await sendMessage(cfg.botToken, chatId, prompt);
}

async function handleCallback(env, cfg, query) {
  const message = query.message;
  await answerCallback(cfg.botToken, query.id);
  if (!message) return;

  const chatId = message.chat.id;
  const messageId = message.message_id;
  const data = query.data || "";

  if (!(await isAuthorized(env, chatId))) return;

  const session = (await getSession(env, chatId)) || {};

  if (data === "cancel") {
    await deleteSession(env, chatId);
    await editMessage(cfg.botToken, chatId, messageId, "🚫 تم إلغاء العملية.");
    return;
  }

  if (!hasActiveSession(session)) {
    await editMessage(cfg.botToken, chatId, messageId, "⌛ انتهت صلاحية هذه العملية. أرسل الفيديو أو الرابط من جديد.");
    return;
  }

  // ============ 1. المرمّز ============
  if (data.startsWith("codec_")) {
    const codec = data.split("_")[1];
    if (!["av1", "audio"].includes(codec)) return;

    session.codec = codec;

    if (codec === "audio") {
      session.preset = "6";
      session.encode_method = "crf";
      session.awaiting_target_value = true;
      await setSession(env, chatId, session);
      await editMessage(cfg.botToken, chatId, messageId, "🎵 تم اختيار: صوت فقط\n\nأرسل معدل بت الصوت (من 6k إلى 510k)، مثال: 32k أو 48k:");
    } else {
      session.awaiting_preset = true;
      await setSession(env, chatId, session);
      await editMessage(cfg.botToken, chatId, messageId, "🎞️ المرمّز المختار: AV1\n\n" + presetPrompt());
    }
    return;
  }

  // ============ طريقة الترميز ============
  if (data.startsWith("encmethod_")) {
    const method = data.split("_")[1];
    if (!isValidEncodeMethod(session.codec, method)) return;

    session.encode_method = method;
    session.awaiting_target_value = true;
    await setSession(env, chatId, session);
    await editMessage(cfg.botToken, chatId, messageId, encodeMethodPrompt(session.codec, method));
    return;
  }

  // ============ التسمية التلقائية (لوضع /setup) ============
  if (data === "autoname_keep") {
    session.auto_naming = "source";
    delete session.series_title;
    delete session.next_episode;
    await setSession(env, chatId, session);
    await editMessage(cfg.botToken, chatId, messageId, "📄 سيحتفظ كل ملف باسمه المرفق تلقائياً.");
    await savePresetAndConfirm(env, cfg.botToken, chatId, session);
    return;
  }

  if (data === "autoname_series") {
    session.auto_naming = "series";
    session.awaiting_series_title = true;
    await setSession(env, chatId, session);
    await editMessage(
      cfg.botToken,
      chatId,
      messageId,
      "📝 أرسل اسم السلسلة كما تريد ظهوره.\nمثال: Solo Leveling S02\n\nسيكون الناتج: Solo Leveling S02 - E01\n\nللإلغاء أرسل /cancel",
    );
    return;
  }

  // ============ الدقة ============
  if (data === "custom_res") {
    session.awaiting_res = true;
    await setSession(env, chatId, session);
    await editMessage(cfg.botToken, chatId, messageId, "📐 أرسل الارتفاع المطلوب رقماً فقط، مثال: 550:\n\nللإلغاء أرسل /cancel");
    return;
  }

  if (data === "auto_res") {
    session.resolution = "auto";
    await setSession(env, chatId, session);
    await editMessage(cfg.botToken, chatId, messageId, "🎯 تم اختيار: نفس جودة الفيديو الأصلية");
    await continueAfterResolution(env, cfg, chatId, session);
    return;
  }

  if (data.startsWith("res_")) {
    const resolution = data.split("_")[1];
    if (!isValidResolution(resolution)) return;
    session.resolution = resolution;
    await setSession(env, chatId, session);
    await editMessage(cfg.botToken, chatId, messageId, `🎯 تم اختيار الدقة: ${resolution}p`);
    await continueAfterResolution(env, cfg, chatId, session);
    return;
  }

  if (data === "name_skip") {
    session.filename = cleanFileName(session.default_name) || "video";
    session.awaiting_filename = false;
    await startJob(env, cfg, chatId, session);
    return;
  }
}

// ---------------------------------------------------------------------------
// بدء العمل وإلغاؤه
// ---------------------------------------------------------------------------

async function runAutomatic(env, cfg, chatId, preset, source, sourceName) {
  const { name, episode } = await reserveAutoName(env, chatId, preset, sourceName);
  const encodeMethod = isValidEncodeMethod(preset.codec || "av1", preset.encode_method)
    ? preset.encode_method
    : "crf";
  const codec = preset.codec || "av1";
  const savedPreset = String(preset.preset || preset.av1_preset || "6");
  const presetValue = codec === "av1" && isValidPreset(codec, savedPreset) ? savedPreset : "6";
  const savedTargetValue = normalizeTargetValue(codec, encodeMethod, preset.target_value || "");
  const targetValue = savedTargetValue || (codec === "audio" ? "128k" : "28");

  const autoSession = {
    message_id: source.message_id,
    url: source.url,
    codec,
    preset: presetValue,
    encode_method: encodeMethod,
    target_value: targetValue,
    resolution: preset.resolution || "480",
    filename: name,
    reserved_episode: episode,
  };

  await startJob(env, cfg, chatId, autoSession);
}

// يبدأ العملية فورًا: ينشئ كائن العملية (يرسل رسالة التقدم)، ثم يطلق GitHub Actions.
async function startJob(env, cfg, chatId, session) {
  if (!session.message_id && !session.url) {
    await releaseEpisode(env, chatId, session.reserved_episode);
    await deleteSession(env, chatId);
    await sendMessage(cfg.botToken, chatId, "⚠️ لا يوجد فيديو أو رابط في هذه العملية. أرسل الفيديو أو الرابط من جديد.");
    return;
  }

  if (!env.JOBS) {
    await releaseEpisode(env, chatId, session.reserved_episode);
    await deleteSession(env, chatId);
    await sendMessage(cfg.botToken, chatId, "⚠️ ربط JOBS (Durable Object) غير مضبوط في الـ Worker. أضفه ثم أعد المحاولة.");
    return;
  }

  const jobId = newJobId();
  const stub = jobStub(env, jobId);
  const init = await stub.fetch("https://job/init", {
    method: "POST",
    body: JSON.stringify({ chat_id: chatId, name: session.filename || "video" }),
  });
  if (!init.ok) {
    await releaseEpisode(env, chatId, session.reserved_episode);
    await deleteSession(env, chatId);
    await sendMessage(cfg.botToken, chatId, "⚠️ تعذر إنشاء متابعة العملية. أعد المحاولة.");
    return;
  }
  await env.SESSIONS.put(`lastjob:${chatId}`, jobId, { expirationTtl: JOB_TTL_SECONDS });

  const dispatched = await triggerGitHub(cfg, session, chatId, jobId);
  if (!dispatched) {
    await releaseEpisode(env, chatId, session.reserved_episode);
    await deleteSession(env, chatId);
    await stub.fetch("https://job/report", {
      method: "POST",
      body: JSON.stringify({ kind: "failed", percent: 0 }),
    });
    await sendMessage(cfg.botToken, chatId, "❌ فشل إرسال المهمة إلى GitHub. تحقق من رمز GitHub ثم أعد المحاولة.");
    return;
  }

  await deleteSession(env, chatId);
}

async function triggerGitHub(cfg, session, chatId, jobId) {
  if (!cfg.githubToken) {
    console.error("GITHUB_TOKEN is not configured");
    return false;
  }

  const codec = session.codec || "av1";
  const encodeMethod = isValidEncodeMethod(codec, session.encode_method) ? session.encode_method : "crf";
  const targetValue = String(session.target_value || (codec === "audio" ? "128k" : "28"));

  const body = {
    ref: cfg.ref,
    inputs: {
      job_id: jobId,
      progress_url: `${cfg.origin}/progress`,
      message_id: session.message_id ? String(session.message_id) : "",
      url: session.url || "",
      chat_id: String(chatId),
      filename: session.filename || "video",
      codec,
      preset: session.preset || "6",
      encode_method: encodeMethod,
      target_value: targetValue,
      resolution: session.resolution || "480",
      frame_rate: "24",
    },
  };

  const response = await fetch(
    `https://api.github.com/repos/${cfg.repo}/actions/workflows/${cfg.workflow}/dispatches`,
    {
      method: "POST",
      headers: githubHeaders(cfg),
      body: JSON.stringify(body),
    },
  );

  if (!response.ok) {
    console.error("GitHub workflow dispatch failed:", {
      status: response.status,
      repository: cfg.repo,
      workflow: cfg.workflow,
      detail: (await response.text()).slice(0, 1500),
    });
    return false;
  }
  return true;
}

function githubHeaders(cfg) {
  return {
    Authorization: `Bearer ${cfg.githubToken}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "Cloudflare-Worker",
  };
}

function newJobId() {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// /cancel_job — إلغاء آخر عملية جارية عبر GitHub API
async function cancelLastJob(env, cfg, chatId) {
  const jobId = await env.SESSIONS.get(`lastjob:${chatId}`);
  if (!jobId || !env.JOBS) {
    await sendMessage(cfg.botToken, chatId, "لا توجد عملية سابقة لإلغائها.");
    return;
  }

  const stub = jobStub(env, jobId);
  const statusResponse = await stub.fetch("https://job/status");
  const status = statusResponse.ok ? (await statusResponse.json()).status : null;
  if (status !== "running") {
    await sendMessage(cfg.botToken, chatId, "آخر عملية لم تعد جارية.");
    return;
  }

  const run = await findRunByJobId(cfg, jobId);
  if (!run) {
    await sendMessage(cfg.botToken, chatId, "لم أجد العملية في GitHub، ربما انتهت للتو.");
    return;
  }

  const res = await fetch(`https://api.github.com/repos/${cfg.repo}/actions/runs/${run.id}/cancel`, {
    method: "POST",
    headers: githubHeaders(cfg),
  });
  if (!res.ok && res.status !== 202) {
    await sendMessage(cfg.botToken, chatId, `❌ تعذر إلغاء العملية (رمز GitHub: ${res.status}).`);
    return;
  }

  await stub.fetch("https://job/cancel", { method: "POST", body: "{}" });
}

async function findRunByJobId(cfg, jobId) {
  for (const status of ["in_progress", "queued"]) {
    const res = await fetch(
      `https://api.github.com/repos/${cfg.repo}/actions/runs?status=${status}&per_page=50`,
      { headers: githubHeaders(cfg) },
    );
    if (!res.ok) continue;
    const data = await res.json();
    const run = (data.workflow_runs || []).find((r) => (r.display_title || "").includes(jobId));
    if (run) return run;
  }
  return null;
}

// ---------------------------------------------------------------------------
// أدوات الأمان
// ---------------------------------------------------------------------------

function safeEqual(a, b) {
  const encoder = new TextEncoder();
  const x = encoder.encode(String(a));
  const y = encoder.encode(String(b));
  let diff = x.length ^ y.length;
  const length = Math.max(x.length, y.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (x[i] || 0) ^ (y[i] || 0);
  }
  return diff === 0;
}

// ---------------------------------------------------------------------------
// الروابط والأسماء
// ---------------------------------------------------------------------------

function isAnyLink(text) {
  return /^https?:\/\/\S+$/i.test(text);
}

function extractLinkInfo(url) {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.replace(/^www\./, "");
    const pathParts = parsed.pathname.split("/").filter(Boolean);
    let lastPart = pathParts[pathParts.length - 1] || "";
    try {
      lastPart = decodeURIComponent(lastPart);
    } catch {
      // نُبقي الاسم كما هو إن كان الترميز غير صالح.
    }

    const name = MEDIA_EXT_RE.test(lastPart)
      ? lastPart
      : generateNameFromLink(hostname, parsed, lastPart);

    return {
      name: cleanFileName(name) || `video_${Date.now()}`,
      hostname,
      fullUrl: url,
    };
  } catch {
    return {
      name: `video_${Date.now()}`,
      hostname: "unknown",
      fullUrl: url,
    };
  }
}

function generateNameFromLink(hostname, parsed, lastPart) {
  const videoId = parsed.searchParams.get("v");
  if (videoId) return `${hostname}_${videoId}`;

  const cleaned = cleanFileName(lastPart.replace(/\.(php|html?|aspx?|jsp)$/i, ""));
  if (cleaned && lastPart.length < 100) return `${hostname}_${cleaned}`;

  return `${hostname}_${Date.now()}`;
}

function cleanFileName(value) {
  const cleaned = String(value || "")
    .replace(MEDIA_EXT_RE, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned)
    .slice(0, MAX_NAME_LENGTH)
    .join("")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
}

function extractDefaultName(message) {
  const raw =
    message.caption ||
    message.document?.file_name ||
    message.video?.file_name ||
    message.audio?.file_name ||
    message.audio?.title ||
    null;
  if (!raw) return null;
  return cleanFileName(raw) || null;
}

function formatEpisode(value) {
  return String(Number.parseInt(value, 10)).padStart(2, "0");
}

const VIDEO_AUDIO_LABEL = "Opus 14k أحادي";

function resolutionText(resolution) {
  return resolution === "auto" ? "نفس جودة الفيديو الأصلية" : `${resolution}p (بلا رفع إن كان المصدر أقل)`;
}

// ---------------------------------------------------------------------------
// الوضع التلقائي وحجز أرقام الحلقات
// ---------------------------------------------------------------------------

async function reserveAutoName(env, chatId, preset, sourceName) {
  if (
    preset.auto_naming === "series" &&
    preset.series_title &&
    Number.isInteger(preset.next_episode) &&
    preset.next_episode > 0
  ) {
    const fresh = (await getPreset(env, chatId)) || preset;
    const episode =
      Number.isInteger(fresh.next_episode) && fresh.next_episode > 0
        ? fresh.next_episode
        : preset.next_episode;
    const title = cleanFileName(fresh.series_title || preset.series_title);
    fresh.next_episode = episode + 1;
    await setPreset(env, chatId, fresh);
    return { name: `${title} - E${formatEpisode(episode)}`, episode };
  }
  return { name: cleanFileName(sourceName) || "video", episode: null };
}

async function releaseEpisode(env, chatId, episode) {
  if (!Number.isInteger(episode)) return;
  const preset = await getPreset(env, chatId);
  if (preset && preset.next_episode === episode + 1) {
    preset.next_episode = episode;
    await setPreset(env, chatId, preset);
  }
}

// ---------------------------------------------------------------------------
// النصوص
// ---------------------------------------------------------------------------

function presetStatusText(preset) {
  if (!preset) return "لا يوجد إعداد محفوظ.";
  const codecLabel = preset.codec === "audio" ? "صوت فقط" : "AV1";
  const methodLabel = preset.codec === "audio" ? "استخراج صوت" : preset.encode_method === "twopass" ? "Two-Pass" : "CRF";
  const lines = [
    `المرمّز: ${codecLabel}`,
    `السرعة: ${preset.preset || "-"}`,
    `الطريقة: ${methodLabel}`,
    `${preset.codec === "audio" ? "معدل البت" : "قيمة CRF/معدل البت"}: ${preset.target_value}`,
  ];
  if (preset.codec !== "audio") {
    lines.push(`الدقة: ${resolutionText(preset.resolution)}`);
    lines.push(`الصوت: ${VIDEO_AUDIO_LABEL}`);
  }
  if (preset.auto_naming === "series" && preset.series_title && preset.next_episode) {
    lines.push(`التسمية: ${preset.series_title} - E${formatEpisode(preset.next_episode)}`);
  } else {
    lines.push("التسمية: الاحتفاظ باسم الفيديو المرفق");
  }
  return lines.join("\n");
}

function startMessage(preset) {
  return [
    "🚀 أرسل فيديو أو ملفاً مباشرة أو أي رابط للبدء.",
    "",
    "📎 يمكنك إرسال:",
    "- فيديو مباشر من جهازك",
    "- ملف صوتي أو رسالة صوتية",
    "- أرشيف (zip, rar, 7z, tar...)",
    "- أي رابط فيديو (يوتيوب، تيليجرام، Google Drive، وغيرها)",
    "- أي رابط مباشر",
    "",
    "الأوامر:",
    "/setup لحفظ إعداد تلقائي",
    "/preset لعرض الإعداد المحفوظ",
    "/auto_on و /auto_off لتشغيل أو إيقاف الوضع التلقائي",
    "/cancel_job لإلغاء آخر عملية جارية",
    "/cancel لإلغاء إعداد قيد التنفيذ",
    "",
    preset?.active ? "▶️ الوضع التلقائي مفعّل حالياً." : null,
  ]
    .filter((line) => line !== null && line !== undefined)
    .join("\n");
}

// ---------------------------------------------------------------------------
// التحقق من القيم
// ---------------------------------------------------------------------------

function isValidPreset(codec, value) {
  if (codec === "av1") return /^(?:[0-9]|1[0-3])$/.test(value);
  return codec === "audio";
}

function isValidEncodeMethod(codec, method) {
  if (codec === "av1") return ["crf", "twopass"].includes(method);
  if (codec === "audio") return method === "crf";
  return false;
}

function parseBitrate(value) {
  const match = /^([1-9]\d{0,5})([kKmM])?$/.exec(String(value).trim());
  if (!match) return null;
  const amount = Number.parseInt(match[1], 10);
  const unit = (match[2] || "k").toLowerCase();
  return unit === "m"
    ? { bps: amount * 1_000_000, text: `${amount}M` }
    : { bps: amount * 1_000, text: `${amount}k` };
}

function normalizeBitrate(value, minBps, maxBps) {
  const parsed = parseBitrate(value);
  if (!parsed || parsed.bps < minBps || parsed.bps > maxBps) return null;
  return parsed.text;
}

const AUDIO_BITRATE_RANGE = [6_000, 510_000];
const VIDEO_BITRATE_RANGE = [20_000, 50_000_000];

function normalizeTargetValue(codec, method, value) {
  const text = String(value).trim();
  if (codec === "audio") return normalizeBitrate(text, ...AUDIO_BITRATE_RANGE);
  if (codec === "av1" && method === "twopass") return normalizeBitrate(text, ...VIDEO_BITRATE_RANGE);
  if (codec === "av1" && method === "crf") {
    return /^(?:[0-9]|[1-5][0-9]|6[0-3])$/.test(text) ? text : null;
  }
  return null;
}

function isValidResolution(value) {
  if (!/^\d{3,4}$/.test(value)) return false;
  const height = Number.parseInt(value, 10);
  return height >= 144 && height <= 2160;
}

function presetPrompt() {
  return "أرسل رقم سرعة AV1 من 0 إلى 13، مثل 4 أو 8.";
}

function targetValueHint(codec, method) {
  if (codec === "audio") return "أرسل معدل بت بين 6k و510k، مثل 32k أو 48k (بدون وحدة تُعتبر k).";
  if (codec === "av1" && method === "crf") return "أرسل قيمة CRF من 0 إلى 63، مثل 28 أو 35.";
  return "أرسل معدل بت بين 20k و50M، مثل 250k أو 1000k (بدون وحدة تُعتبر k).";
}

function encodeMethodPrompt(codec, method) {
  if (codec === "av1" && method === "crf") {
    return "تم اختيار CRF. أرسل قيمة CRF من 0 إلى 63، مثل 28 أو 35:";
  }
  if (codec === "av1" && method === "twopass") {
    return "تم اختيار Two-Pass. أرسل معدل البت المستهدف، مثل 250k أو 1000k:";
  }
  return "أرسل معدل البت المستهدف، مثل 250k أو 1000k:";
}

// ---------------------------------------------------------------------------
// الجلسات والإعدادات (KV)
// ---------------------------------------------------------------------------

function ok() {
  return new Response("OK", { status: 200 });
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function getSession(env, chatId) {
  const raw = await env.SESSIONS.get(`session:${chatId}`);
  return raw ? JSON.parse(raw) : null;
}

async function setSession(env, chatId, session) {
  await env.SESSIONS.put(`session:${chatId}`, JSON.stringify(session), {
    expirationTtl: SESSION_TTL_SECONDS,
  });
}

async function deleteSession(env, chatId) {
  await env.SESSIONS.delete(`session:${chatId}`);
}

async function getPreset(env, chatId) {
  const raw = await env.SESSIONS.get(`preset:${chatId}`);
  return raw ? JSON.parse(raw) : null;
}

async function setPreset(env, chatId, preset) {
  await env.SESSIONS.put(`preset:${chatId}`, JSON.stringify(preset));
}

async function continueAfterResolution(env, cfg, chatId, session) {
  if (session.configuring_preset) {
    await sendAutoNamingKeyboard(cfg.botToken, chatId);
    return;
  }

  session.awaiting_filename = true;
  await setSession(env, chatId, session);
  await promptFilename(cfg.botToken, chatId, session.default_name);
}

async function savePresetAndConfirm(env, botToken, chatId, session) {
  const codec = session.codec || "av1";
  const encodeMethod = isValidEncodeMethod(codec, session.encode_method) ? session.encode_method : "crf";
  const preset = {
    codec,
    preset: session.preset || "6",
    encode_method: encodeMethod,
    target_value: session.target_value || (codec === "audio" ? "128k" : "28"),
    resolution: session.resolution || "480",
    auto_naming: session.auto_naming || "source",
    active: true,
  };

  if (session.auto_naming === "series") {
    preset.series_title = cleanFileName(session.series_title);
    preset.next_episode = Number.parseInt(session.next_episode, 10);
  }

  await setPreset(env, chatId, preset);
  await deleteSession(env, chatId);
  await sendMessage(
    botToken,
    chatId,
    `✅ تم حفظ الإعداد وتفعيل الوضع التلقائي.\n${presetStatusText(preset)}\n⏸️ استخدم /auto_off لإيقافه.`,
  );
}

// ---------------------------------------------------------------------------
// لوحات المفاتيح
// ---------------------------------------------------------------------------

async function promptFilename(botToken, chatId, defaultName) {
  const text = defaultName
    ? `الاسم المرفق: ${defaultName}\n\nأرسل اسماً جديداً، أو اضغط «✅ استخدام الاسم المرفق».`
    : "أرسل الاسم النهائي للملف:";
  const keyboard = defaultName
    ? {
        inline_keyboard: [
          [{ text: "✅ استخدام الاسم المرفق", callback_data: "name_skip" }],
          [{ text: "🚫 إلغاء", callback_data: "cancel" }],
        ],
      }
    : {
        inline_keyboard: [[{ text: "🚫 إلغاء", callback_data: "cancel" }]],
      };
  await sendMessage(botToken, chatId, text, keyboard);
}

async function sendCodecKeyboard(botToken, chatId) {
  const keyboard = {
    inline_keyboard: [
      [{ text: "⚡ AV1", callback_data: "codec_av1" }],
      [{ text: "🎵 صوت فقط", callback_data: "codec_audio" }],
      [{ text: "🚫 إلغاء", callback_data: "cancel" }],
    ],
  };
  await sendMessage(botToken, chatId, "⚙️ اختر المرمّز أو استخراج الصوت:", keyboard);
}

async function sendEncodeMethodKeyboard(botToken, chatId) {
  const keyboard = {
    inline_keyboard: [
      [{ text: "🎚️ ضغط ذكي (CRF)", callback_data: "encmethod_crf" }],
      [{ text: "⚖️ حجم مضبوط (Two-Pass)", callback_data: "encmethod_twopass" }],
      [{ text: "🚫 إلغاء", callback_data: "cancel" }],
    ],
  };
  await sendMessage(botToken, chatId, "🎛️ اختر طريقة ترميز AV1:", keyboard);
}

async function sendAutoNamingKeyboard(botToken, chatId) {
  const keyboard = {
    inline_keyboard: [
      [{ text: "📄 الاحتفاظ باسم كل فيديو", callback_data: "autoname_keep" }],
      [{ text: "📺 اسم مسلسل + عداد حلقات", callback_data: "autoname_series" }],
      [{ text: "🚫 إلغاء", callback_data: "cancel" }],
    ],
  };
  await sendMessage(
    botToken,
    chatId,
    "🏷️ اختر التسمية التلقائية للوضع التلقائي:\n\n📄 الاحتفاظ بالاسم: يستعمل اسم الفيديو المرفق.\n📺 مسلسل: تسمي كل نتيجة مثل: اسم السلسلة - E01 ثم E02.",
    keyboard,
  );
}

async function sendQualityKeyboard(botToken, chatId, resolutions) {
  const rows = [];
  for (let index = 0; index < resolutions.length; index += 2) {
    rows.push(
      resolutions.slice(index, index + 2).map((resolution) => ({
        text: `${resolution}p`,
        callback_data: `res_${resolution}`,
      })),
    );
  }
  rows.push([{ text: "✏️ دقة مخصصة", callback_data: "custom_res" }]);
  rows.push([{ text: "🔄 نفس جودة الفيديو الأصلية", callback_data: "auto_res" }]);
  rows.push([{ text: "🚫 إلغاء", callback_data: "cancel" }]);
  await sendMessage(botToken, chatId, "🎯 اختر الدقة النهائية:", { inline_keyboard: rows });
}

// ---------------------------------------------------------------------------
// تيليجرام
// ---------------------------------------------------------------------------

async function sendTelegram(botToken, method, body) {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error(`Telegram ${method} failed:`, response.status, detail);
    return { ok: false, status: response.status, description: detail };
  }
  return response.json();
}

async function sendMessage(botToken, chatId, text, keyboard = null) {
  const body = { chat_id: chatId, text };
  if (keyboard) body.reply_markup = keyboard;
  await sendTelegram(botToken, "sendMessage", body);
}

async function editMessage(botToken, chatId, messageId, text, keyboard = null) {
  const body = { chat_id: chatId, message_id: messageId, text };
  if (keyboard) body.reply_markup = keyboard;
  await sendTelegram(botToken, "editMessageText", body);
}

async function deleteMessage(botToken, chatId, messageId) {
  if (!messageId) return;
  try {
    await sendTelegram(botToken, "deleteMessage", { chat_id: chatId, message_id: messageId });
  } catch {
    // الحذف تحسين أمني فقط.
  }
}

async function answerCallback(botToken, callbackQueryId) {
  await sendTelegram(botToken, "answerCallbackQuery", { callback_query_id: callbackQueryId });
}
