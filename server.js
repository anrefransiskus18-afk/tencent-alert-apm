
require("dotenv").config();

const express = require("express");
const axios = require("axios");

const app = express();

const PORT = process.env.PORT || 3000;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

const TELEGRAM_API = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

app.use(express.json({ limit: "1mb" }));
app.use(express.text({ type: ["text/plain", "text/*"], limit: "1mb" }));

function cleanText(value, fallback = "-") {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  if (typeof value === "object") {
    return JSON.stringify(value);
  }

  return String(value)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u0000/g, "")
    .trim() || fallback;
}

function getValue(object, keys, fallback = "-") {
  for (const key of keys) {
    const value = object?.[key];

    if (value !== undefined && value !== null && value !== "") {
      return cleanText(value, fallback);
    }
  }

  return fallback;
}

function normalizeStatus(value) {
  const status = String(value || "").toLowerCase();

  if (
    status.includes("recover") ||
    status.includes("resolved") ||
    status.includes("normal")
  ) {
    return "RECOVERY";
  }

  if (status.includes("upgrade")) {
    return "LEVEL UPGRADE";
  }

  if (status.includes("downgrade")) {
    return "LEVEL DOWNGRADE";
  }

  if (
    status.includes("alarm") ||
    status.includes("firing") ||
    status.includes("trigger")
  ) {
    return "FIRING";
  }

  return value ? String(value).toUpperCase() : "UNKNOWN";
}

function getPayload(req) {
  if (req.body && typeof req.body === "object") {
    return req.body;
  }

  if (typeof req.body === "string") {
    return { raw_message: req.body };
  }

  return {};
}

function formatAlert(payload) {
  // Mendukung payload JSON yang menggunakan struktur account dan alert.
  // Juga mendukung beberapa field jika Tencent mengirimkannya di root.
  const account = payload.account || payload.Account || {};
  const alert = payload.alert || payload.Alert || payload.data || payload;

  const statusValue = getValue(alert, [
    "status",
    "status_level_fmt",
    "status_level"
  ], "UNKNOWN");

  const severity = getValue(alert, [
    "level",
    "current_level_fmt",
    "current_level"
  ]);

  const status = normalizeStatus(statusValue);

  const accountId = getValue(account, ["uin"], getValue(payload, ["uin"]));
  const nickname = getValue(account, ["nickname"], getValue(payload, ["nickname"]));

  const serverName = getValue(alert, ["server_name"]);
  const content = getValue(alert, ["content", "message", "alarm_content"]);
  const alarmObject = getValue(alert, ["object", "alarm_object"]);
  const currentValue = getValue(alert, [
    "current_value",
    "current_value_content"
  ]);

  const project = getValue(alert, ["project_name"]);
  const region = getValue(alert, ["region", "region_fmt"]);
  const appId = getValue(alert, ["app_id"]);
  const policy = getValue(alert, ["policy_name"]);

  const triggeredTime = getValue(alert, [
    "triggered_time",
    "first_trigger_time_fmt",
    "first_trigger_time"
  ]);

  const duration = getValue(alert, ["duration", "duration_fmt"]);
  const recoveryTime = getValue(alert, [
    "recovery_time",
    "recovery_time_fmt"
  ]);

  const tooltip = getValue(alert, ["tooltip", "tooltip_text"]);
  const consoleLink = getValue(alert, ["console_link"], "");

  const lines = [
    "🚨 COMET PRODUCTION ALERT",
    "━━━━━━━━━━━━━━━━━━━━",
    `Status       : ${status}`,
    `Severity     : ${severity}`,
    "",
    "ACCOUNT",
    `Account ID   : ${accountId}`,
    `Nickname     : ${nickname}`,
    "",
    "ALERT DETAILS",
    `Server       : ${serverName}`,
    `Content      : ${content}`,
    `Object       : ${alarmObject}`,
    `Current Value: ${currentValue}`,
    "",
    "PROJECT",
    `Project      : ${project}`,
    `Region       : ${region}`,
    `App ID       : ${appId}`,
    `Policy       : ${policy}`,
    "",
    "TIMING",
    `Triggered    : ${triggeredTime}`,
    `Duration     : ${duration}`,
    `Recovery     : ${recoveryTime}`
  ];

  if (tooltip !== "-") {
    lines.push("", "ADDITIONAL INFO", tooltip);
  }

  if (consoleLink && consoleLink !== "-") {
    lines.push("", `Console: ${consoleLink}`);
  }

  lines.push("", "Source: Tencent Cloud");

  // Telegram sendMessage membatasi pesan hingga 4096 karakter.
  // Sisakan ruang aman agar payload panjang tidak gagal.
  return lines.join("\n").slice(0, 3900);
}

async function sendTelegramMessage(message) {
  const response = await axios.post(
    TELEGRAM_API,
    {
      chat_id: TELEGRAM_CHAT_ID,
      text: message,
      disable_web_page_preview: true
      // Sengaja tidak memakai parse_mode HTML atau Markdown.
    },
    {
      timeout: 10000
    }
  );

  return response.data;
}

app.get("/", (req, res) => {
  res.status(200).send("Tencent Cloud to Telegram Webhook is running.");
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "tencent-telegram-webhook"
  });
});

app.post("/tencent-apm-alert", async (req, res) => {
  try {
    // Validasi secret dari Tencent Callback Header.
    const incomingSecret = req.get("X-Webhook-Secret");

    if (!WEBHOOK_SECRET || incomingSecret !== WEBHOOK_SECRET) {
      console.warn("[WEBHOOK] Unauthorized request");
      return res.status(401).json({
        success: false,
        message: "Unauthorized"
      });
    }

    const payload = getPayload(req);

    console.log("[WEBHOOK] Tencent callback received");
    console.log("[WEBHOOK] Content-Type:", req.get("content-type"));
    console.log(
      "[WEBHOOK] Payload keys:",
      Object.keys(payload)
    );

    if (!Object.keys(payload).length) {
      return res.status(400).json({
        success: false,
        message: "Empty request body"
      });
    }

    // Jika Tencent mengirim plain text, teruskan sebagai pesan teks.
    const message = payload.raw_message
      ? `🚨 TENCENT CLOUD ALERT\n\n${cleanText(payload.raw_message)}`
      : formatAlert(payload);

    const telegramResult = await sendTelegramMessage(message);

    console.log("[TELEGRAM] Message sent successfully");

    return res.status(200).json({
      success: true,
      message: "Alert forwarded to Telegram",
      telegram_message_id: telegramResult?.result?.message_id
    });
  } catch (error) {
    console.error("[WEBHOOK ERROR]", {
      message: error.message,
      status: error.response?.status,
      telegram: error.response?.data
    });

    return res.status(502).json({
      success: false,
      message: "Failed to forward alert to Telegram",
      error: error.response?.data?.description || error.message
    });
  }
});

// Menangani body JSON yang tidak valid.
app.use((error, req, res, next) => {
  if (error instanceof SyntaxError && error.status === 400) {
    console.error("[JSON PARSE ERROR]", error.message);

    return res.status(400).json({
      success: false,
      message: "Invalid JSON request body"
    });
  }

  console.error("[SERVER ERROR]", error.message);

  return res.status(500).json({
    success: false,
    message: "Internal server error"
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Webhook server running on port ${PORT}`);
});
