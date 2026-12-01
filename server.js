
require("dotenv").config();

const express = require("express");
const axios = require("axios");
const crypto = require("crypto");

const app = express();

app.use(express.json({ limit: "2mb" }));

// ======================================================
// 1. CONFIGURATION
// ======================================================

const PORT = process.env.PORT || 3000;

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

const TELEGRAM_API =
  `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

const MESSAGE_INTERVAL_MS = 3200;
const MAX_RETRIES = 5;
const MAX_QUEUE_SIZE = 500;
const DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const MAX_TELEGRAM_LENGTH = 3900;

// Validasi environment variables
if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID || !WEBHOOK_SECRET) {
  console.error("[CONFIG ERROR] Missing environment variables:");
  console.error({
    TELEGRAM_BOT_TOKEN: !!TELEGRAM_BOT_TOKEN,
    TELEGRAM_CHAT_ID: !!TELEGRAM_CHAT_ID,
    WEBHOOK_SECRET: !!WEBHOOK_SECRET
  });

  process.exit(1);
}

// ======================================================
// 2. GLOBAL QUEUE
// ======================================================

const messageQueue = [];
const processedEvents = new Map();

let workerRunning = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ======================================================
// 3. TEXT HELPERS
// ======================================================

function displayValue(value, fallback = "Tidak dikirim Tencent") {
  if (value === undefined || value === null) {
    return fallback;
  }

  const text = String(value).trim();

  if (!text || text.toLowerCase() === "null") {
    return fallback;
  }

  return text;
}

// Membersihkan karakter kontrol yang tidak diperlukan
function cleanText(value, fallback = "Tidak dikirim Tencent") {
  return displayValue(value, fallback)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

// ======================================================
// 4. PARSE TENCENT APM OBJECT
// ======================================================

function parseAlertObject(objectValue) {
  if (!objectValue) {
    return {};
  }

  // Jika Tencent mengirim object JSON
  if (
    typeof objectValue === "object" &&
    !Array.isArray(objectValue)
  ) {
    return objectValue;
  }

  const result = {};

  // Contoh:
  // Workspace=xxx, Caller Role=server, Application=xxx
  const parts = String(objectValue).split(/,\s*(?=[^,=]+?=)/);

  for (const part of parts) {
    const separator = part.indexOf("=");

    if (separator === -1) {
      continue;
    }

    const key = part.substring(0, separator).trim();
    const value = part.substring(separator + 1).trim();

    if (key) {
      result[key] = value;
    }
  }

  return result;
}

// ======================================================
// 5. ALERT STATUS MAPPING
// ======================================================

function getAlertStatus(alert) {
  const rawStatus = displayValue(
    alert.status || alert.status_level_fmt,
    "UNKNOWN"
  );

  const status = rawStatus.toLowerCase();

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

  if (status.includes("continue")) {
    return "CONTINUE";
  }

  // Pertahankan status asli dari Tencent
  return rawStatus.toUpperCase();
}

function getStatusIcon(status) {
  switch (status) {
    case "RECOVERY":
      return "✅";

    case "CONTINUE":
      return "🔄";

    case "LEVEL UPGRADE":
      return "🔺";

    case "LEVEL DOWNGRADE":
      return "🔻";

    default:
      return "🚨";
  }
}

// ======================================================
// 6. FORMAT TELEGRAM MESSAGE
// ======================================================

function formatAlert(payload) {
  const account = payload.account || {};
  const alert = payload.alert || {};

  const objectFields = parseAlertObject(alert.object);

  const status = getAlertStatus(alert);
  const statusIcon = getStatusIcon(status);

  const severity = cleanText(
    alert.level || alert.current_level_fmt
  );

  // APM fields
  const workspace = objectFields["Workspace"];
  const callerRole = objectFields["Caller Role"];
  const application = objectFields["Application"];
  const instance = objectFields["Instance"];
  const interfaceName = objectFields["Interface"];

  // Kubernetes fields
  const clusterId = objectFields["K8s Cluster Id"];
  const deployment = objectFields["K8s Deployment"];

  // Service fields
  const peerService = objectFields["Peer Service"];
  const serviceVersion = objectFields["Service Version"];
  const statusCode = objectFields["Status Code"];
  const errorType = objectFields["Error Type"];

  const currentValue =
    alert.current_value || alert.current_value_content;

  const triggeredTime =
    alert.triggered_time || alert.first_trigger_time_fmt;

  const duration =
    alert.duration || alert.duration_fmt;

  const recoveryTime =
    alert.recovery_time || alert.recovery_time_fmt;

  const region =
    alert.region || alert.region_fmt;

  const tooltip =
    alert.tooltip || alert.tooltip_text;

  const lines = [
    `${statusIcon} IT DT ALERT APM`,
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    "GENERAL",
    `Status       : ${status}`,
    `Severity     : ${cleanText(severity)}`,
    `Alert Name   : ${cleanText(alert.server_name)}`,
    `Content      : ${cleanText(alert.content)}`,
    "",
    "ACCOUNT",
    `Account ID   : ${cleanText(account.uin)}`,
    `Nickname     : ${cleanText(account.nickname)}`,
    "",
    "APM DETAILS",
    `Workspace    : ${cleanText(workspace)}`,
    `Caller Role  : ${cleanText(callerRole)}`,
    `Application  : ${cleanText(application)}`,
    `Instance     : ${cleanText(instance)}`,
    `Interface    : ${cleanText(interfaceName)}`,
    "",
    "KUBERNETES",
    `Cluster ID   : ${cleanText(clusterId)}`,
    `Deployment   : ${cleanText(deployment)}`,
    "",
    "SERVICE DETAILS",
    `Peer Service : ${cleanText(peerService)}`,
    `Version      : ${cleanText(serviceVersion)}`,
    `Status Code  : ${cleanText(statusCode)}`,
    `Error Type   : ${cleanText(errorType)}`,
    "",
    "METRIC",
    `Current Value: ${cleanText(currentValue)}`,
    "",
    "PROJECT",
    `Project      : ${cleanText(alert.project_name)}`,
    `Region       : ${cleanText(region)}`,
    `App ID       : ${cleanText(alert.app_id)}`,
    `Policy       : ${cleanText(alert.policy_name)}`,
    "",
    "TIMING",
    `Triggered    : ${cleanText(triggeredTime)}`,
    `Duration     : ${cleanText(duration)}`,
    `Recovery     : ${cleanText(recoveryTime)}`,
    "",
    "SOURCE",
    `Provider     : ${cleanText(payload.source, "Tencent Cloud")}`,
    `Monitoring   : ${cleanText(payload.monitoring_type, "Cloud Monitor")}`
  ];

  if (tooltip) {
    lines.push(
      "",
      "ADDITIONAL INFORMATION",
      cleanText(tooltip)
    );
  }

  // Console link
  const consoleLink = alert.console_link;

  if (
    typeof consoleLink === "string" &&
    /^https:\/\/\S+$/i.test(consoleLink)
  ) {
    lines.push(
      "",
      "CONSOLE",
      consoleLink
    );
  }

  // Informasi object asli sebagai fallback
  if (
    Object.keys(objectFields).length === 0 &&
    alert.object
  ) {
    lines.push(
      "",
      "RAW ALERT OBJECT",
      cleanText(alert.object)
    );
  }

  let message = lines.join("\n");

  // Telegram memiliki batas panjang pesan
  if (message.length > MAX_TELEGRAM_LENGTH) {
    message =
      message.substring(0, MAX_TELEGRAM_LENGTH - 40) +
      "\n\n[Pesan dipotong karena batas Telegram]";
  }

  return message;
}

// ======================================================
// 7. DEDUPLICATION
// ======================================================

function createPayloadHash(payload) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");
}

function cleanupProcessedEvents() {
  const now = Date.now();

  for (const [hash, timestamp] of processedEvents.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      processedEvents.delete(hash);
    }
  }
}

function isDuplicate(payload) {
  cleanupProcessedEvents();

  const hash = createPayloadHash(payload);

  return processedEvents.has(hash);
}

function markAsProcessed(payload) {
  const hash = createPayloadHash(payload);

  processedEvents.set(hash, Date.now());
}

// ======================================================
// 8. TELEGRAM SENDER WITH AUTOMATIC RETRY
// ======================================================

async function sendTelegramMessage(message) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await axios.post(
        TELEGRAM_API,
        {
          chat_id: TELEGRAM_CHAT_ID,
          text: message,
          disable_web_page_preview: true

          // Tidak menggunakan parse_mode.
          // Menghindari error Unsupported start tag.
        },
        {
          timeout: 15000
        }
      );

      if (response.data && response.data.ok) {
        console.log("[TELEGRAM] Message sent successfully");

        return true;
      }

      throw new Error(
        response.data?.description ||
        "Telegram returned an unknown error"
      );

    } catch (error) {
      const telegramError = error.response?.data;

      const errorCode = telegramError?.error_code;
      const retryAfter = telegramError?.parameters?.retry_after;

      console.error("[TELEGRAM ERROR]", {
        attempt,
        error_code: errorCode,
        description:
          telegramError?.description || error.message,
        retry_after: retryAfter
      });

      // Telegram rate limit
      if (errorCode === 429 && retryAfter) {
        const waitMs = (Number(retryAfter) + 2) * 1000;

        console.log(
          `[TELEGRAM] Rate limited. Waiting ${waitMs / 1000} seconds`
        );

        await sleep(waitMs);

        continue;
      }

      // Retry untuk error lainnya
      if (attempt < MAX_RETRIES) {
        const waitMs = Math.min(
          2000 * Math.pow(2, attempt - 1),
          30000
        );

        console.log(
          `[TELEGRAM] Retrying in ${waitMs / 1000} seconds`
        );

        await sleep(waitMs);
      }
    }
  }

  console.error(
    "[TELEGRAM] Message failed after maximum retries"
  );

  return false;
}

// ======================================================
// 9. QUEUE WORKER
// ======================================================

async function processQueue() {
  if (workerRunning) {
    return;
  }

  workerRunning = true;

  try {
    while (messageQueue.length > 0) {
      const item = messageQueue.shift();

      console.log(
        `[QUEUE] Sending message. Remaining: ${messageQueue.length}`
      );

      const success = await sendTelegramMessage(item.text);

      if (success) {
        console.log(`[QUEUE] Delivered: ${item.id}`);
      } else {
        console.error(`[QUEUE] Failed: ${item.id}`);
      }

      if (messageQueue.length > 0) {
        await sleep(MESSAGE_INTERVAL_MS);
      }
    }

  } catch (error) {
    console.error("[QUEUE WORKER ERROR]", error.message);

  } finally {
    workerRunning = false;

    // Memproses pesan yang masuk saat worker berhenti
    if (messageQueue.length > 0) {
      setImmediate(processQueue);
    }
  }
}

function enqueueMessage(text) {
  if (messageQueue.length >= MAX_QUEUE_SIZE) {
    return false;
  }

  const id = crypto.randomUUID();

  messageQueue.push({
    id,
    text,
    createdAt: Date.now()
  });

  console.log(
    `[QUEUE] Message added. ID: ${id}. Total: ${messageQueue.length}`
  );

  setImmediate(processQueue);

  return true;
}

// ======================================================
// 10. HEALTH CHECK
// ======================================================

app.get("/", (req, res) => {
  res.status(200).json({
    service: "IT DT Alert APM",
    provider: "Tencent Cloud",
    destination: "Telegram",
    status: "running"
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "healthy",
    service: "IT DT Alert APM",
    queue_size: messageQueue.length,
    worker_running: workerRunning,
    timestamp: new Date().toISOString()
  });
});

// ======================================================
// 11. TENCENT CLOUD WEBHOOK
// ======================================================

app.post("/tencent-apm-alert", (req, res) => {
  console.log("[WEBHOOK] Tencent callback received");

  console.log(
    "[WEBHOOK] Content-Type:",
    req.headers["content-type"]
  );

  // Validasi webhook secret
  const receivedSecret = req.get("X-Webhook-Secret");

  if (receivedSecret !== WEBHOOK_SECRET) {
    console.warn("[WEBHOOK] Unauthorized request");

    return res.status(401).json({
      ok: false,
      message: "Unauthorized"
    });
  }

  const payload = req.body;

  // Validasi payload
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    !payload.alert ||
    typeof payload.alert !== "object"
  ) {
    console.warn("[WEBHOOK] Invalid payload");

    return res.status(400).json({
      ok: false,
      message: "Invalid Tencent payload"
    });
  }

  console.log(
    "[WEBHOOK] Payload keys:",
    Object.keys(payload)
  );

  // Cek callback duplikat
  if (isDuplicate(payload)) {
    console.log("[WEBHOOK] Duplicate callback ignored");

    return res.status(200).json({
      ok: true,
      duplicate: true,
      message: "Duplicate callback ignored"
    });
  }

  // Format pesan
  const telegramMessage = formatAlert(payload);

  // Masukkan ke antrean
  const accepted = enqueueMessage(telegramMessage);

  if (!accepted) {
    console.error("[QUEUE] Queue is full");

    return res.status(503).json({
      ok: false,
      message: "Message queue is full"
    });
  }

  // Tandai hanya setelah pesan berhasil masuk antrean
  markAsProcessed(payload);

  // Langsung acknowledge callback Tencent
  return res.status(200).json({
    ok: true,
    queued: true,
    queue_size: messageQueue.length,
    message: "Alert accepted for delivery"
  });
});

// ======================================================
// 12. ERROR HANDLING
// ======================================================

// Route tidak ditemukan
app.use((req, res) => {
  res.status(404).json({
    ok: false,
    message: "Route not found"
  });
});

// Global error handler
app.use((error, req, res, next) => {
  console.error("[SERVER ERROR]", error.message);

  if (error.type === "entity.parse.failed") {
    return res.status(400).json({
      ok: false,
      message: "Invalid JSON request body"
    });
  }

  res.status(500).json({
    ok: false,
    message: "Internal server error"
  });
});

// ======================================================
// 13. START SERVER
// ======================================================

app.listen(PORT, "0.0.0.0", () => {
  console.log("==========================================");
  console.log("       IT DT ALERT APM");
  console.log("==========================================");
  console.log(`Server running on port ${PORT}`);
  console.log("Webhook: /tencent-apm-alert");
  console.log("Health: /health");
  console.log("------------------------------------------");
  console.log("Queue system       : ENABLED");
  console.log("Automatic retry    : ENABLED");
  console.log("Duplicate filter   : ENABLED");
  console.log("Telegram HTML      : DISABLED");
  console.log("==========================================");
});
