
require("dotenv").config();

const express = require("express");
const axios = require("axios");

const app = express();

app.use(express.json({
  limit: "1mb",
  strict: true
}));

// ============================================
// CONFIGURATION
// ============================================

const PORT = process.env.PORT || 3000;

const TELEGRAM_BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN;

const TELEGRAM_CHAT_ID =
  process.env.TELEGRAM_CHAT_ID;

const WEBHOOK_SECRET =
  process.env.WEBHOOK_SECRET;

const TELEGRAM_API =
  `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;

// ============================================
// UTILITY FUNCTIONS
// ============================================

function escapeHtml(value) {
  return String(value ?? "-")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getValue(obj, paths, fallback = "-") {
  for (const path of paths) {
    const value = path
      .split(".")
      .reduce((current, key) => current?.[key], obj);

    if (
      value !== undefined &&
      value !== null &&
      value !== ""
    ) {
      return value;
    }
  }

  return fallback;
}

function normalizeStatus(value) {
  const status = String(value ?? "").toUpperCase();

  if (
    ["OK", "NORMAL", "RECOVERY", "RECOVERED", "RESOLVED"].includes(status)
  ) {
    return {
      label: "RECOVERY",
      emoji: "✅"
    };
  }

  if (
    ["FIRING", "ALARM", "ALERT", "CRITICAL", "WARNING"].includes(status)
  ) {
    return {
      label: "FIRING",
      emoji: "🚨"
    };
  }

  return {
    label: status || "UNKNOWN",
    emoji: "⚠️"
  };
}

function formatTimestamp(value) {
  if (!value || value === "-") {
    return new Date().toLocaleString("id-ID", {
      timeZone: "Asia/Jakarta"
    });
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return String(value);
  }

  return date.toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
    dateStyle: "medium",
    timeStyle: "medium"
  });
}

// ============================================
// FORMAT TELEGRAM MESSAGE
// ============================================

function formatAlert(payload) {
  const alertName = getValue(payload, [
    "alert_name",
    "alarm_name",
    "policy_name",
    "policyName",
    "alarmName",
    "alarm_policy_name"
  ], "Tencent Cloud APM Alert");

  const alertContent = getValue(payload, [
    "alert_content",
    "content",
    "alarm_content",
    "description",
    "message"
  ], "No alert description provided");

  const application = getValue(payload, [
    "application",
    "app_name",
    "application_name",
    "service_name",
    "serviceName"
  ]);

  const appId = getValue(payload, [
    "app_id",
    "appId"
  ]);

  const level = getValue(payload, [
    "current_level_text",
    "current_level_fmt",
    "current_level",
    "alarm_level",
    "severity",
    "level"
  ]);

  const statusValue = getValue(payload, [
    "status",
    "alarm_status",
    "alarmStatus",
    "alert_status",
    "event_status"
  ], "FIRING");

  const status = normalizeStatus(statusValue);

  const timestamp = formatTimestamp(
    getValue(payload, [
      "timestamp",
      "time",
      "alarm_time",
      "start_time",
      "event_time"
    ], null)
  );

  const consoleLink = getValue(payload, [
    "console_link",
    "consoleLink",
    "alarm_url",
    "detail_url"
  ], null);

  const templateName = getValue(payload, [
    "template_name",
    "content_tmpl_name"
  ]);

  const lines = [
    `${status.emoji} <b>Alert Apm IT DT </b>`,
    "",
    `📌 <b>Alert:</b> ${escapeHtml(alertName)}`,
    `📊 <b>Application:</b> ${escapeHtml(application)}`,
    `🆔 <b>App ID:</b> ${escapeHtml(appId)}`,
    `⚠️ <b>Severity:</b> ${escapeHtml(level)}`,
    `🔔 <b>Status:</b> ${escapeHtml(status.label)}`,
    `🕒 <b>Time (WIB):</b> ${escapeHtml(timestamp)}`,
    "",
    "📝 <b>Alert Details</b>",
    escapeHtml(alertContent)
  ];

  if (consoleLink && consoleLink !== "-") {
    const safeUrl = String(consoleLink);

    if (/^https:\/\/[^\s<>]+$/i.test(safeUrl)) {
      lines.push("");
      lines.push(
        `🔗 <a href="${escapeHtml(safeUrl)}">Open Tencent Cloud Console</a>`
      );
    }
  }

  lines.push("");
  lines.push(
    `🏷 <b>Source:</b> Tencent Cloud APM`
  );
  lines.push(
    `📋 <b>Template:</b> ${escapeHtml(templateName)}`
  );
  lines.push("");
  lines.push(
    "<i>Tencent APM Centralized Monitoring</i>"
  );

  let message = lines.join("\n");

  // Telegram maximum message length: 4096 characters.
  if (message.length > 3900) {
    message = message.slice(0, 3850) +
      "\n\n<i>Message truncated.</i>";
  }

  return message;
}

// ============================================
// TELEGRAM SENDER
// ============================================

async function sendTelegramMessage(message) {
  const response = await axios.post(
    `${TELEGRAM_API}/sendMessage`,
    {
      chat_id: TELEGRAM_CHAT_ID,
      text: message,
      parse_mode: "HTML",
      disable_web_page_preview: true
    },
    {
      timeout: 3500
    }
  );

  return response.data;
}

// ============================================
// HEALTH CHECK
// ============================================

app.get("/", (req, res) => {
  res.status(200).json({
    service: "Tencent Cloud APM Telegram Integration",
    status: "running",
    environment: process.env.NODE_ENV || "production",
    timestamp: new Date().toISOString()
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "healthy",
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

// ============================================
// WEBHOOK ENDPOINT
// ============================================

app.post("/tencent-apm-alert", async (req, res) => {

  // Validate webhook secret from Tencent headers.
  if (
    !WEBHOOK_SECRET ||
    req.get("X-Webhook-Secret") !== WEBHOOK_SECRET
  ) {
    console.warn("[SECURITY] Unauthorized webhook request");

    return res.status(401).json({
      success: false,
      message: "Unauthorized"
    });
  }

  // Validate Telegram configuration.
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.error("[CONFIG] Telegram configuration missing");

    return res.status(500).json({
      success: false,
      message: "Telegram configuration missing"
    });
  }

  const payload = req.body;

  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return res.status(400).json({
      success: false,
      message: "Invalid JSON payload"
    });
  }

  console.log("[APM] Incoming alert received");

  try {
    const telegramMessage = formatAlert(payload);

    const telegramResult = await sendTelegramMessage(
      telegramMessage
    );

    console.log(
      "[TELEGRAM] Message delivered:",
      telegramResult.result.message_id
    );

    return res.status(200).json({
      success: true,
      message: "Alert successfully delivered to Telegram",
      message_id: telegramResult.result.message_id
    });

  } catch (error) {

    console.error(
      "[TELEGRAM ERROR]",
      error.response?.data || error.message
    );

    return res.status(502).json({
      success: false,
      message: "Failed to deliver alert to Telegram"
    });
  }
});

// ============================================
// UNKNOWN ROUTE
// ============================================

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Endpoint not found"
  });
});

// ============================================
// GLOBAL ERROR HANDLER
// ============================================

app.use((error, req, res, next) => {
  console.error("[SERVER ERROR]", error.message);

  if (res.headersSent) {
    return next(error);
  }

  res.status(error.status || 500).json({
    success: false,
    message: "Internal server error"
  });
});

// ============================================
// START SERVER
// ============================================

app.listen(PORT, "0.0.0.0", () => {

  console.log("------------------------------------");
  console.log("Alert DT APM TELEGRAM INTEGRATION");
  console.log("------------------------------------");
  console.log(`Server running on port ${PORT}`);
  console.log("Health check: /health");
  console.log("Webhook: /tencent-apm-alert");
  console.log("Timezone: Asia/Jakarta");
  console.log("------------------------------------");

});
