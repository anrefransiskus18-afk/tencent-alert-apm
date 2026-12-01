
require("dotenv").config();

const express = require("express");
const axios = require("axios");
const crypto = require("crypto");

const app = express();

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

// ======================================================
// 2. ENVIRONMENT VALIDATION
// ======================================================

if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID || !WEBHOOK_SECRET) {
  console.error("[CONFIG ERROR] Missing environment variables", {
    TELEGRAM_BOT_TOKEN: Boolean(TELEGRAM_BOT_TOKEN),
    TELEGRAM_CHAT_ID: Boolean(TELEGRAM_CHAT_ID),
    WEBHOOK_SECRET: Boolean(WEBHOOK_SECRET)
  });

  process.exit(1);
}

// ======================================================
// 3. JSON BODY PARSER
// ======================================================

app.use(
  express.json({
    limit: "2mb",
    strict: true,
    verify: (req, res, buffer) => {
      req.rawBody = buffer.toString("utf8");
    }
  })
);

// ======================================================
// 4. QUEUE & DEDUPLICATION
// ======================================================

const messageQueue = [];
const processedEvents = new Map();

let workerRunning = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
// 5. TEXT HELPERS
// ======================================================

function displayValue(value, fallback = "Tidak tersedia") {
  if (value === undefined || value === null) {
    return fallback;
  }

  if (typeof value === "object") {
    return JSON.stringify(value);
  }

  const result = String(value).trim();

  if (!result || result.toLowerCase() === "null") {
    return fallback;
  }

  return result;
}

function cleanText(value, fallback = "Tidak tersedia") {
  return displayValue(value, fallback)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

// ======================================================
// 6. PARSE TENCENT APM OBJECT
// ======================================================

function parseAlertObject(objectValue) {
  if (!objectValue) {
    return {};
  }

  // Tencent mengirim object JSON
  if (
    typeof objectValue === "object" &&
    !Array.isArray(objectValue)
  ) {
    return objectValue;
  }

  const result = {};
  const text = String(objectValue);

  // Format umum:
  // Workspace=xxx, Caller Role=server, Application=xxx
  //
  // Pemisah koma hanya dianggap pemisah field jika
  // setelahnya terdapat pola "key=".

  const parts = text.split(/,\s*(?=[^,=]+?=)/);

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
// 7. STATUS MAPPING
// ======================================================

function getAlertStatus(alert) {
  const rawStatus = displayValue(
    alert.status ||
    alert.status_raw ||
    alert.status_level_fmt ||
    alert.status_formatted,
    "UNKNOWN"
  );

  const status = rawStatus.toLowerCase();

  if (
    status.includes("recover") ||
    status.includes("resolved") ||
    status === "normal"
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
    status.includes("trigger") ||
    status.includes("firing") ||
    status.includes("alarm")
  ) {
    return "FIRING";
  }

  if (status.includes("continue")) {
    return "CONTINUE";
  }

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
// 8. FORMAT IT DT ALERT APM
// ======================================================

function formatAlert(payload) {
  const account = payload.account || {};
  const alert = payload.alert || {};

  const fields = parseAlertObject(alert.object);

  const status = getAlertStatus(alert);
  const statusIcon = getStatusIcon(status);

  // APM DETAILS
  const workspace = fields["Workspace"];
  const callerRole = fields["Caller Role"];
  const application = fields["Application"];
  const instance = fields["Instance"];
  const interfaceName = fields["Interface"];

  // KUBERNETES
  const clusterId = fields["K8s Cluster Id"];
  const deployment = fields["K8s Deployment"];

  // SERVICE DETAILS
  const peerService = fields["Peer Service"];
  const serviceVersion = fields["Service Version"];
  const statusCode = fields["Status Code"];
  const errorType = fields["Error Type"];

  // REGION FALLBACK
  const region =
    alert.region ||
    alert.region_formatted ||
    alert.region_fmt;

  // TIMING
  const triggeredTime =
    alert.triggered_time ||
    alert.first_trigger_time_fmt ||
    alert.trigger_time_fmt;

  const duration =
    alert.duration ||
    alert.duration_fmt;

  const recoveryTime =
    alert.recovery_time ||
    alert.recovery_time_fmt;

  const recoveryDisplay = recoveryTime
    ? cleanText(recoveryTime)
    : status === "RECOVERY"
      ? "Waktu recovery tidak tersedia"
      : "Belum recovery (alert masih aktif)";

  // METRIC
  const currentValue =
    alert.current_value ||
    alert.current_value_content;

  const lines = [
    `${statusIcon} IT DT ALERT APM`,
    "━━━━━━━━━━━━━━━━━━━━",
    "",
    `📌 ${status}  |  ${cleanText(
      alert.level || alert.current_level_fmt
    )}`,
    "",
    "🧭 ALERT INFORMATION",
    `• Name       : ${cleanText(alert.server_name)}`,
    `• Message    : ${cleanText(alert.content)}`,
    `• Policy     : ${cleanText(alert.policy_name)}`,
    `• Policy ID  : ${cleanText(alert.policy_id)}`,
    "",
    "🖥️ APPLICATION",
    `• Application: ${cleanText(application)}`,
    `• Workspace  : ${cleanText(workspace)}`,
    `• Instance   : ${cleanText(instance)}`,
    `• Interface  : ${cleanText(interfaceName)}`,
    `• Caller Role: ${cleanText(callerRole)}`,
    "",
    "☸️ KUBERNETES",
    `• Cluster    : ${cleanText(clusterId)}`,
    `• Deployment : ${cleanText(deployment)}`,
    "",
    "🔗 SERVICE DETAILS",
    `• Peer       : ${cleanText(peerService)}`,
    `• Version    : ${cleanText(
      serviceVersion,
      "Metadata service tidak tersedia"
    )}`,
    `• Status Code: ${cleanText(statusCode)}`,
    `• Error Type : ${cleanText(errorType)}`,
    "",
    "📊 METRIC",
    `• Current    : ${cleanText(currentValue)}`,
    "",
    "🌏 ENVIRONMENT",
    `• Account    : ${cleanText(account.uin)}`,
    `• Nickname   : ${cleanText(account.nickname)}`,
    `• Project    : ${cleanText(
      alert.project_name,
      "Tidak disediakan Tencent"
    )}`,
    `• Region     : ${cleanText(
      region,
      "Tidak disediakan Tencent"
    )}`,
    `• App ID     : ${cleanText(alert.app_id)}`,
    "",
    "⏱️ TIMELINE",
    `• Triggered  : ${cleanText(triggeredTime)}`,
    `• Duration   : ${cleanText(duration)}`,
    `• Recovery   : ${recoveryDisplay}`,
    "",
    "━━━━━━━━━━━━━━━━━━━━",
    `Source: ${cleanText(payload.source, "Tencent Cloud")}`,
    `Monitoring: ${cleanText(
      payload.monitoring_type,
      "Cloud Monitor"
    )}`
  ];

  // Additional information
  const tooltip = alert.tooltip || alert.tooltip_text;

  if (tooltip) {
    lines.push(
      "",
      "ℹ️ ADDITIONAL INFORMATION",
      cleanText(tooltip)
    );
  }

  // Raw object fallback
  if (Object.keys(fields).length === 0 && alert.object) {
    lines.push(
      "",
      "📋 RAW ALERT OBJECT",
      cleanText(alert.object)
    );
  }

  // Console URL
  const consoleLink = alert.console_link;

  if (
    typeof consoleLink === "string" &&
    /^https:\/\/\S+$/i.test(consoleLink)
  ) {
    lines.push(
      "",
      "🔎 OPEN ALERT DETAILS",
      consoleLink
    );
  }

  let message = lines.join("\n");

  if (message.length > MAX_TELEGRAM_LENGTH) {
    message =
      message.substring(0, MAX_TELEGRAM_LENGTH - 50) +
      "\n\n[Additional content truncated]";
  }

  return message;
}

// ======================================================
// 9. TELEGRAM SENDER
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

          // Tidak menggunakan parse_mode HTML/Markdown.
          // Mencegah error Unsupported start tag.
        },
        {
          timeout: 20000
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

      // Retry error lainnya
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
// 10. QUEUE SYSTEM
// ======================================================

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
    `[QUEUE] Message added. ID: ${id}. Queue size: ${messageQueue.length}`
  );

  setImmediate(processQueue);

  return true;
}

async function processQueue() {
  if (workerRunning) {
    return;
  }

  workerRunning = true;

  try {
    while (messageQueue.length > 0) {
      const item = messageQueue.shift();

      console.log(
        `[QUEUE] Sending ${item.id}. Remaining: ${messageQueue.length}`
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

    if (messageQueue.length > 0) {
      setImmediate(processQueue);
    }
  }
}

// ======================================================
// 11. HEALTH CHECK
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
// 12. TENCENT WEBHOOK
// ======================================================

app.post("/tencent-apm-alert", (req, res) => {
  console.log("[WEBHOOK] Tencent callback received");

  console.log(
    "[WEBHOOK] Content-Type:",
    req.headers["content-type"]
  );

  // Secret validation
  const receivedSecret = req.get("X-Webhook-Secret");

  if (receivedSecret !== WEBHOOK_SECRET) {
    console.warn("[WEBHOOK] Unauthorized request");

    return res.status(401).json({
      ok: false,
      message: "Unauthorized"
    });
  }

  const payload = req.body;
console.log("========== TENCENT APM RAW DATA ==========");

console.log(
  "[APM OBJECT]",
  JSON.stringify(payload?.alert?.object, null, 2)
);

console.log(
  "[APM PROJECT]",
  JSON.stringify(payload?.alert?.project_name)
);

console.log(
  "[APM ALERT FIELDS]",
  JSON.stringify(payload?.alert, null, 2)
);

console.log("==========================================");
  // Payload validation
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

  console.log(
    "[WEBHOOK] Alert fields:",
    Object.keys(payload.alert)
  );

  // Duplicate callback check
  if (isDuplicate(payload)) {
    console.log("[WEBHOOK] Duplicate callback ignored");

    return res.status(200).json({
      ok: true,
      duplicate: true,
      message: "Duplicate callback ignored"
    });
  }

  // Format Telegram message
  const telegramMessage = formatAlert(payload);

  // Queue message
  const accepted = enqueueMessage(telegramMessage);

  if (!accepted) {
    console.error("[QUEUE] Queue is full");

    return res.status(503).json({
      ok: false,
      message: "Message queue is full"
    });
  }

  // Mark as processed after accepted into queue
  markAsProcessed(payload);

  // Acknowledge Tencent immediately
  return res.status(200).json({
    ok: true,
    queued: true,
    queue_size: messageQueue.length,
    message: "Alert accepted for delivery"
  });
});

// ======================================================
// 13. JSON PARSING ERROR HANDLER
// ======================================================

app.use((error, req, res, next) => {
  if (error instanceof SyntaxError && error.status === 400) {
    console.error("[INVALID JSON]", {
      message: error.message,
      body_preview: req.rawBody
        ? req.rawBody.substring(0, 1000)
        : "Raw body unavailable"
    });

    return res.status(400).json({
      ok: false,
      message: "Invalid JSON payload from Tencent",
      detail: error.message
    });
  }

  next(error);
});

// ======================================================
// 14. ROUTE NOT FOUND
// ======================================================

app.use((req, res) => {
  res.status(404).json({
    ok: false,
    message: "Route not found"
  });
});

// ======================================================
// 15. GLOBAL ERROR HANDLER
// ======================================================

app.use((error, req, res, next) => {
  console.error("[SERVER ERROR]", error.message);

  if (!res.headersSent) {
    res.status(500).json({
      ok: false,
      message: "Internal server error"
    });
  }
});

// ======================================================
// 16. START SERVER
// ======================================================

app.listen(PORT, "0.0.0.0", () => {
  console.log("==========================================");
  console.log("          IT DT ALERT APM");
  console.log("==========================================");
  console.log(`Server running on port ${PORT}`);
  console.log("Webhook: /tencent-apm-alert");
  console.log("Health: /health");
  console.log("------------------------------------------");
  console.log("Queue system       : ENABLED");
  console.log("Automatic retry    : ENABLED");
  console.log("Duplicate filter   : ENABLED");
  console.log("Telegram HTML      : DISABLED");
  console.log("APM object parser  : ENABLED");
  console.log("==========================================");
});
