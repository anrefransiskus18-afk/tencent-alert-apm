
require("dotenv").config();

const express = require("express");
const axios = require("axios");

const app = express();

// ============================================
// CONFIGURATION
// ============================================

const PORT = process.env.PORT || 3000;

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

const TELEGRAM_API =
  `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;

// ============================================
// MIDDLEWARE
// ============================================

app.use(express.json({
  limit: "1mb",
  strict: true
}));

// ============================================
// UTILITY FUNCTIONS
// ============================================

function escapeHtml(value) {
  return String(value ?? "-")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getText(value, fallback = "-") {
  if (
    value === undefined ||
    value === null ||
    String(value).trim() === ""
  ) {
    return fallback;
  }

  return String(value);
}

function normalizeStatus(status) {
  const value = String(status || "")
    .trim()
    .toLowerCase();

  if (
    ["recovery", "recovered", "resolved", "normal"].includes(value)
  ) {
    return {
      label: "RECOVERY",
      emoji: "✅",
      color: "SUCCESS"
    };
  }

  if (value === "upgrade") {
    return {
      label: "LEVEL UPGRADE",
      emoji: "🔺",
      color: "WARNING"
    };
  }

  if (value === "downgrade") {
    return {
      label: "LEVEL DOWNGRADE",
      emoji: "🔻",
      color: "INFO"
    };
  }

  if (
    ["alarm", "firing", "alert", "triggered"].includes(value)
  ) {
    return {
      label: "FIRING",
      emoji: "🚨",
      color: "DANGER"
    };
  }

  return {
    label: getText(status, "UNKNOWN"),
    emoji: "⚠️",
    color: "UNKNOWN"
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
// PAYLOAD VALIDATION
// ============================================

function validatePayload(payload) {
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return false;
  }

  if (
    !payload.account &&
    !payload.alert &&
    !payload.source
  ) {
    return false;
  }

  return true;
}

// ============================================
// FORMAT TELEGRAM MESSAGE
// ============================================

function formatAlert(payload) {
  const account = payload.account || {};
  const alert = payload.alert || {};

  const status = normalizeStatus(alert.status);

  const level = getText(alert.level);

  const alertName = getText(
    alert.policy_name,
    "Tencent Cloud Monitoring Alert"
  );

  const serverName = getText(alert.server_name);
  const content = getText(alert.content);
  const alarmObject = getText(alert.object);

  const project = getText(alert.project_name);
  const region = getText(alert.region);

  const appId = getText(alert.app_id);
  const policy = getText(alert.policy_name);

  const triggeredTime = formatTimestamp(
    alert.triggered_time
  );

  const duration = getText(alert.duration, "");
  const recoveryTime = getText(alert.recovery_time, "");

  const currentValue = getText(
    alert.current_value,
    ""
  );

  const previousLevel = getText(
    alert.previous_level,
    ""
  );

  const tooltip = getText(
    alert.tooltip,
    ""
  );

  const consoleLink = getText(
    alert.console_link,
    ""
  );

  const lines = [
    `${status.emoji} <b>COMET PRODUCTION ALERT</b>`,
    "",
    `🔔 <b>Status:</b> ${escapeHtml(status.label)}`,
    `⚠️ <b>Severity:</b> ${escapeHtml(level)}`,
    "",
    "👤 <b>ACCOUNT INFORMATION</b>",
    `Account ID: <code>${escapeHtml(getText(account.uin))}</code>`,
    `Nickname: ${escapeHtml(getText(account.nickname))}`,
    "",
    "🚨 <b>ALERT INFORMATION</b>",
    `Alert: ${escapeHtml(alertName)}`,
    `Server: ${escapeHtml(serverName)}`,
    `Content: ${escapeHtml(content)}`,
    `Alarm Object: ${escapeHtml(alarmObject)}`
  ];

  if (currentValue) {
    lines.push(
      `Current Value: ${escapeHtml(currentValue)}`
    );
  }

  if (
    previousLevel &&
    ["upgrade", "downgrade"].includes(
      String(alert.status || "").toLowerCase()
    )
  ) {
    lines.push(
      `Level Change: ${escapeHtml(previousLevel)} → ${escapeHtml(level)}`
    );
  }

  lines.push(
    "",
    "🌐 <b>PROJECT INFORMATION</b>",
    `Project: ${escapeHtml(project)}`,
    `Region: ${escapeHtml(region)}`,
    `APPID: <code>${escapeHtml(appId)}</code>`,
    `Alarm Policy: ${escapeHtml(policy)}`,
    "",
    "🕒 <b>TIME INFORMATION</b>",
    `Triggered Time: ${escapeHtml(triggeredTime)}`
  );

  if (duration) {
    lines.push(
      `Duration: ${escapeHtml(duration)}`
    );
  }

  if (recoveryTime) {
    lines.push(
      `Recovery Time: ${escapeHtml(recoveryTime)}`
    );
  }

  if (tooltip) {
    lines.push(
      "",
      "ℹ️ <b>Additional Information</b>",
      escapeHtml(tooltip)
    );
  }

  if (
    consoleLink &&
    /^https:\/\/[^\s<>]+$/i.test(consoleLink)
  ) {
    lines.push(
      "",
      `🔗 <a href="${escapeHtml(consoleLink)}">Open Tencent Cloud Console</a>`
    );
  }

  lines.push(
    "",
    "━━━━━━━━━━━━━━━━━━",
    "<i>COMET Centralized Monitoring</i>",
    "<i>Powered by Tencent Cloud + Railway</i>"
  );

  let message = lines.join("\n");

  // Telegram message limit: 4096 characters.
  if (message.length > 3900) {
    message =
      message.slice(0, 3800) +
      "\n\n<i>Message truncated.</i>";
  }

  return message;
}

// ============================================
// TELEGRAM SERVICE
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
    service: "COMET Tencent APM Telegram Integration",
    status: "running",
    environment: process.env.NODE_ENV || "production",
    timestamp: new Date().toISOString()
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "healthy",
    uptime: process.uptime(),
    timezone: "Asia/Jakarta",
    timestamp: new Date().toISOString()
  });
});

// ============================================
// TENCENT CLOUD WEBHOOK
// ============================================

app.post("/tencent-apm-alert", async (req, res) => {

  // 1. Validate webhook secret.

  if (
    !WEBHOOK_SECRET ||
    req.get("X-Webhook-Secret") !== WEBHOOK_SECRET
  ) {
    console.warn(
      "[SECURITY] Unauthorized webhook request"
    );

    return res.status(401).json({
      success: false,
      message: "Unauthorized"
    });
  }

  // 2. Validate Telegram configuration.

  if (
    !TELEGRAM_BOT_TOKEN ||
    !TELEGRAM_CHAT_ID
  ) {
    console.error(
      "[CONFIG] Telegram configuration missing"
    );

    return res.status(500).json({
      success: false,
      message: "Telegram configuration missing"
    });
  }

  // 3. Validate payload.

  const payload = req.body;

  if (!validatePayload(payload)) {
    console.warn(
      "[WEBHOOK] Invalid payload received"
    );

    return res.status(400).json({
      success: false,
      message: "Invalid Tencent Cloud payload"
    });
  }

  // 4. Process alert.

  console.log(
    "[APM] Alert received",
    {
      source: payload.source,
      status: payload.alert?.status,
      policy: payload.alert?.policy_name
    }
  );

  try {
    const message = formatAlert(payload);

    // 5. Send Telegram notification.

    const result = await sendTelegramMessage(message);

    console.log(
      "[TELEGRAM] Message successfully delivered",
      {
        messageId: result.result.message_id,
        chatId: result.result.chat.id
      }
    );

    return res.status(200).json({
      success: true,
      message: "Alert delivered successfully",
      message_id: result.result.message_id
    });

  } catch (error) {

    console.error(
      "[TELEGRAM ERROR]",
      error.response?.data || error.message
    );

    return res.status(502).json({
      success: false,
      message: "Telegram delivery failed"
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
  console.error(
    "[SERVER ERROR]",
    error.message
  );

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
  console.log("====================================");
  console.log("COMET APM TELEGRAM INTEGRATION");
  console.log("====================================");
  console.log(`Server running on port ${PORT}`);
  console.log("Health endpoint: /health");
  console.log("Webhook endpoint: /tencent-apm-alert");
  console.log("Timezone: Asia/Jakarta");
  console.log("====================================");
});
