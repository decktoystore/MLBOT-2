// ═══════════════════════════════════════════════════════════
//  server.js — Painel Web do MLBot
//  Acesse: http://localhost:3000  (ou sua URL do Railway)
// ═══════════════════════════════════════════════════════════

require("dotenv").config();
const express = require("express");
const path = require("path");
const cron = require("node-cron");
const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const products = require("./products");
const { buildAffiliateLink, buildMessage } = require("./utils");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ── Config ────────────────────────────────────────────────────
const {
  TELEGRAM_TOKEN, TELEGRAM_CHAT_ID,
  ZAPI_INSTANCE_URL, ZAPI_TOKEN, ZAPI_PHONE,
  AFFILIATE_ID,
  SEND_TELEGRAM, SEND_WHATSAPP,
  SCHEDULE_TIMES, MAX_PRODUCTS_PER_SEND,
  DASHBOARD_PASSWORD,
  PORT,
} = process.env;

// ── Estado Global ─────────────────────────────────────────────
let productIndex = 0;
let totalSent = 0;
let botLogs = [];
let sseClients = []; // clientes conectados ao painel

// ── Telegram ──────────────────────────────────────────────────
let tgBot = null;
if (SEND_TELEGRAM === "true" && TELEGRAM_TOKEN) {
  tgBot = new TelegramBot(TELEGRAM_TOKEN, { polling: false });
}

// ═══════════════════════════════════════════════════════════
//  LOGS (com broadcast para o painel)
// ═══════════════════════════════════════════════════════════

function log(msg, type = "info") {
  const entry = {
    msg,
    type,
    time: new Date().toLocaleTimeString("pt-BR"),
    timestamp: Date.now(),
  };
  botLogs.unshift(entry);
  if (botLogs.length > 200) botLogs = botLogs.slice(0, 200);

  // Broadcast para todos os clientes SSE conectados
  const data = JSON.stringify(entry);
  sseClients.forEach((res) => {
    try { res.write(`data: ${data}\n\n`); } catch (_) {}
  });

  console.log(`[${entry.time}] ${msg}`);
}

// ═══════════════════════════════════════════════════════════
//  ENVIO
// ═══════════════════════════════════════════════════════════

async function sendTelegram(message) {
  if (!tgBot || !TELEGRAM_CHAT_ID) {
    log("⚠️ Telegram não configurado.", "warn"); return false;
  }
  try {
    await tgBot.sendMessage(TELEGRAM_CHAT_ID, message, {
      parse_mode: "Markdown", disable_web_page_preview: false,
    });
    log(`✅ [Telegram] Mensagem enviada!`, "success");
    return true;
  } catch (err) {
    log(`❌ [Telegram] Erro: ${err.message}`, "error"); return false;
  }
}

async function sendWhatsApp(message) {
  if (!ZAPI_INSTANCE_URL || !ZAPI_TOKEN || !ZAPI_PHONE) {
    log("⚠️ WhatsApp não configurado.", "warn"); return false;
  }
  try {
    await axios.post(`${ZAPI_INSTANCE_URL}/send-text`,
      { phone: ZAPI_PHONE, message },
      { headers: { "Content-Type": "application/json", "Client-Token": ZAPI_TOKEN }, timeout: 10000 }
    );
    log(`✅ [WhatsApp] Mensagem enviada!`, "success");
    return true;
  } catch (err) {
    log(`❌ [WhatsApp] Erro: ${err.response?.data?.message || err.message}`, "error");
    return false;
  }
}

async function sendProduct(product) {
  const link = product.affiliateUrl || buildAffiliateLink(product.mlUrl, AFFILIATE_ID);
  const message = buildMessage(product, link);
  log(`📦 Enviando: ${product.title}`, "info");
  log(`🔗 Link: ${link.slice(0, 60)}...`, "info");
  if (SEND_TELEGRAM === "true") await sendTelegram(message);
  if (SEND_WHATSAPP === "true") await sendWhatsApp(message);
  totalSent++;
  return message;
}

async function runScheduledSend(maxOverride) {
  const max = maxOverride || parseInt(MAX_PRODUCTS_PER_SEND) || 2;
  const active = products.filter((p) => p.active !== false);
  if (!active.length) { log("⚠️ Nenhum produto ativo.", "warn"); return; }

  log(`🚀 Iniciando disparo de ${max} produto(s)...`, "info");
  for (let i = 0; i < max; i++) {
    const p = active[productIndex % active.length];
    productIndex++;
    await sendProduct(p);
    if (i < max - 1) await new Promise((r) => setTimeout(r, 3000));
  }
  log(`✅ Disparo concluído. Total hoje: ${totalSent}`, "success");
}

// ═══════════════════════════════════════════════════════════
//  AGENDAMENTO
// ═══════════════════════════════════════════════════════════

function setupSchedules() {
  const times = (SCHEDULE_TIMES || "08:00,18:00").split(",").map((s) => s.trim());
  times.forEach((time) => {
    const [h, m] = time.split(":").map(Number);
    cron.schedule(`${m} ${h} * * *`, () => runScheduledSend(), { timezone: "America/Sao_Paulo" });
  });
  log(`⏰ Agendamentos: ${times.join(", ")}`, "info");
  return times;
}

const schedules = setupSchedules();

// Relatório diário 23h
cron.schedule("0 23 * * *", async () => {
  const active = products.filter((p) => p.active !== false);
  const report =
    `📊 *Relatório MLBot — ${new Date().toLocaleDateString("pt-BR")}*\n\n` +
    `📦 Produtos ativos: ${active.length}\n🚀 Disparos hoje: ${totalSent}\n` +
    `📡 Telegram: ${SEND_TELEGRAM === "true" ? "✅" : "❌"} | 💬 WhatsApp: ${SEND_WHATSAPP === "true" ? "✅" : "❌"}\n\n_MLBot — funcionando normalmente._`;
  if (SEND_TELEGRAM === "true") await sendTelegram(report);
}, { timezone: "America/Sao_Paulo" });

// ═══════════════════════════════════════════════════════════
//  API REST
// ═══════════════════════════════════════════════════════════

// Middleware de senha simples (opcional)
function authMiddleware(req, res, next) {
  if (!DASHBOARD_PASSWORD) return next();
  const pwd = req.headers["x-dashboard-password"] || req.query.pwd;
  if (pwd !== DASHBOARD_PASSWORD) return res.status(401).json({ error: "Senha incorreta" });
  next();
}

// Status geral
app.get("/api/status", authMiddleware, (req, res) => {
  const active = products.filter((p) => p.active !== false);
  res.json({
    running: true,
    totalSent,
    productIndex,
    activeProducts: active.length,
    totalProducts: products.length,
    telegram: SEND_TELEGRAM === "true",
    whatsapp: SEND_WHATSAPP === "true",
    affiliateId: AFFILIATE_ID ? `${AFFILIATE_ID.slice(0, 4)}****` : null,
    schedules,
    uptime: Math.floor(process.uptime()),
  });
});

// Logs históricos
app.get("/api/logs", authMiddleware, (req, res) => {
  res.json(botLogs.slice(0, 100));
});

// Lista de produtos
app.get("/api/products", authMiddleware, (req, res) => {
  res.json(products.map((p) => ({
    ...p,
    affiliateLink: p.affiliateUrl || buildAffiliateLink(p.mlUrl, AFFILIATE_ID),
  })));
});

// Disparo manual
app.post("/api/send", authMiddleware, async (req, res) => {
  const { count } = req.body;
  log(`🖱️ Disparo manual via painel (${count || 1} produto(s))`, "info");
  runScheduledSend(count || 1).catch((e) => log(`❌ ${e.message}`, "error"));
  res.json({ ok: true, message: "Disparo iniciado!" });
});

// Enviar produto específico
app.post("/api/send/:id", authMiddleware, async (req, res) => {
  const product = products.find((p) => p.id === parseInt(req.params.id));
  if (!product) return res.status(404).json({ error: "Produto não encontrado" });
  log(`🖱️ Disparo manual do produto: ${product.title}`, "info");
  const msg = await sendProduct(product);
  res.json({ ok: true, message: msg });
});

// SSE — stream de logs em tempo real
app.get("/api/logs/stream", authMiddleware, (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.flushHeaders();

  // Envia ping a cada 25s para manter conexão viva
  const ping = setInterval(() => {
    try { res.write(`: ping\n\n`); } catch (_) {}
  }, 25000);

  sseClients.push(res);
  log(`👁️ Painel conectado (${sseClients.length} ativo(s))`, "info");

  req.on("close", () => {
    clearInterval(ping);
    sseClients = sseClients.filter((c) => c !== res);
  });
});

// ── Serve o painel HTML ───────────────────────────────────────
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ═══════════════════════════════════════════════════════════
//  START
// ═══════════════════════════════════════════════════════════

const port = PORT || 3000;
app.listen(port, () => {
  log(`🌐 Painel disponível em http://localhost:${port}`, "success");
  log(`🤖 MLBot iniciado com sucesso!`, "success");
});
