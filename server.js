
require("dotenv").config();

const express = require("express");
const axios = require("axios");

const app = express();

app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;

const {
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID,
  WEBHOOK_SECRET
} = process.env;

// Health check untuk Railway
app.get("/", (req, res) => {
  res.json({
    service: "Tencent APM Telegram Integration",
    status: "running"
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "healthy",
    uptime: process.uptime()
  });
});

// Format alert
function formatAlert(alert) {
  const name =
    alert.policyName ||
    alert.alarmName ||
    alert.policy_name ||
    "Tencent APM Alert";

  const status =
    alert.status ||
    alert.alarmStatus ||
    alert.alarm_status ||
    "FIRING";

  return [
    "🚨 <b>TENCENT CLOUD APM ALERT</b>",
    "",
    `📌 <b>Alert:</b> ${name}`,
    `⚠️ <b>Status:</b> ${status}`,
    `🕒 <b>Received:</b> ${new Date().toLocaleString("id-ID", {
      timeZone: "Asia/Jakarta"
    })}`,
    "",
    "<b>Payload:</b>",
    `<pre>${escapeHtml(JSON.stringify(alert, null, 2).slice(0, 3000))}</pre>`,
    "",
    "<i>COMET Production Monitoring</i>"
  ].join("\n");
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Webhook dari Tencent Cloud
app.post("/tencent-apm-alert", async (req, res) => {
  if (!WEBHOOK_SECRET ||
      req.query.key !== WEBHOOK_SECRET) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized"
    });
  }

  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    return res.status(500).json({
      success: false,
      message: "Telegram configuration missing"
    });
  }

  try {
    const response = await axios.post(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        chat_id: TELEGRAM_CHAT_ID,
        text: formatAlert(req.body),
        parse_mode: "HTML"
      },
      { timeout: 3500 }
    );

    return res.status(200).json({
      success: true,
      telegram_message_id: response.data.result.message_id
    });

  } catch (error) {
    console.error(
      "Telegram delivery error:",
      error.response?.data || error.message
    );

    return res.status(502).json({
      success: false,
      message: "Failed to deliver Telegram alert"
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`APM Telegram server running on port ${PORT}`);
});
