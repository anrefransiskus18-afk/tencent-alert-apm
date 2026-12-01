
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

if (
  !TELEGRAM_BOT_TOKEN ||
  !TELEGRAM_CHAT_ID ||
  !WEBHOOK_SECRET
) {
  console.error("[CONFIG ERROR] Missing environment variables");

  process.exit(1);
}

// ======================================================
// 3. EXPRESS JSON PARSER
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
  return new Promise(resolve => setTimeout(resolve, ms));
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

  if (
    !result ||
    result.toLowerCase() === "null" ||
    result.toLowerCase() === "undefined" ||
    result === "-"
  ) {
    return fallback;
  }

  return result;
}

function cleanText(value, fallback = "Tidak tersedia") {
  return displayValue(value, fallback)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

function isAvailableValue(value) {
  if (value === undefined || value === null) {
    return false;
  }

  const normalized = String(value).trim().toLowerCase();

  return (
    normalized !== "" &&
    normalized !== "null" &&
    normalized !== "undefined" &&
    normalized !== "-"
  );
}

// ======================================================
// 6. NORMALIZE APM FIELD NAMES
// ======================================================

function normalizeKey(key) {
  return String(key)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

// ======================================================
// 7. PARSE TENCENT APM OBJECT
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
    const normalized = {};

    for (const [key, value] of Object.entries(objectValue)) {
      normalized[normalizeKey(key)] = value;
    }

    return normalized;
  }

  const text = String(objectValue).trim();
  const result = {};

  // Key metadata yang diketahui dari Tencent APM
  const knownKeys = [
    "Workspace",
    "Caller Role",
    "Application",
    "Instance",
    "Interface",

    "K8s Cluster Id",
    "K8s Cluster ID",
    "K8s Deployment",

    "Kubernetes Cluster",
    "Kubernetes Deployment",

    "Cluster ID",
    "Deployment Name",
    "Deployment",

    "Peer Service",
    "Peer Service Name",

    "Service Version",
    "Version",

    "Status Code",
    "Error Type"
  ];

  const escapedKeys = knownKeys
    .sort((a, b) => b.length - a.length)
    .map(key =>
      key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    );

  const pattern = escapedKeys.join("|");

  const regex = new RegExp(
    `(?:^|,\\s*)(${pattern})\\s*=\\s*([\\s\\S]*?)(?=,\\s*(?:${pattern})\\s*=|$)`,
    "gi"
  );

  let match;

  while ((match = regex.exec(text)) !== null) {
    const key = normalizeKey(match[1]);
    const value = match[2].trim();

    result[key] = value;
  }

  return result;
}

// ======================================================
// 8. GET APM FIELD WITH ALIASES
// ======================================================

function getAlertField(alert, fields, aliases) {
  for (const alias of aliases) {
    const key = normalizeKey(alias);

    const candidates = [
      fields[key],
      alert[alias],
      alert[key]
    ];

    for (const value of candidates) {
      if (isAvailableValue(value)) {
        return String(value).trim();
      }
    }
  }

  return "";
}

// ======================================================
// 9. ADD TELEGRAM LINE
// ======================================================

function addLine(lines, label, value) {
  if (!isAvailableValue(value)) {
    return;
  }

  lines.push(
    `• ${label.padEnd(14)}: ${cleanText(value)}`
  );
}

// ======================================================
// 10. ALERT STATUS MAPPING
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

// ======================================================
// 11. STATUS ICON
// ======================================================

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
// 12. FORMAT TELEGRAM ALERT
// ======================================================

function formatAlert(payload) {
  const account = payload.account || {};
  const alert = payload.alert || {};

  const fields = parseAlertObject(alert.object);

  const status = getAlertStatus(alert);
  const icon = getStatusIcon(status);

  // --------------------------------------------------
  // APPLICATION
  // --------------------------------------------------

  const application = getAlertField(alert, fields, [
    "Application"
  ]);

  const workspace = getAlertField(alert, fields, [
    "Workspace"
  ]);

  const instance = getAlertField(alert, fields, [
    "Instance"
  ]);

  const interfaceName = getAlertField(alert, fields, [
    "Interface"
  ]);

  const callerRole = getAlertField(alert, fields, [
    "Caller Role"
  ]);

  // --------------------------------------------------
  // KUBERNETES
  // --------------------------------------------------

  const clusterId = getAlertField(alert, fields, [
    "K8s Cluster Id",
    "K8s Cluster ID",
    "Kubernetes Cluster",
    "Cluster ID"
  ]);

  const deployment = getAlertField(alert, fields, [
    "K8s Deployment",
    "Kubernetes Deployment",
    "Deployment Name",
    "Deployment"
  ]);

  // --------------------------------------------------
  // SERVICE DETAILS
  // --------------------------------------------------

  const peerService = getAlertField(alert, fields, [
    "Peer Service",
    "Peer Service Name"
  ]);

  const serviceVersion = getAlertField(alert, fields, [
    "Service Version",
    "Version"
  ]);

  const statusCode = getAlertField(alert, fields, [
    "Status Code"
  ]);

  const errorType = getAlertField(alert, fields, [
    "Error Type"
  ]);

  // --------------------------------------------------
  // ALERT INFORMATION
  // --------------------------------------------------

  const alertName = alert.server_name;
  const message = alert.content;
  const policy = alert.policy_name;
  const policyId = alert.policy_id;

  // --------------------------------------------------
  // METRIC
  // --------------------------------------------------

  const metricValue =
    alert.current_value ||
    alert.current_value_content;

  // --------------------------------------------------
  // ENVIRONMENT
  // --------------------------------------------------

  const region =
    alert.region ||
    alert.region_formatted ||
    alert.region_fmt;

  // --------------------------------------------------
  // TIMELINE
  // --------------------------------------------------

  const triggeredTime =
    alert.triggered_time ||
    alert.first_trigger_time_fmt ||
    alert.current_trigger_time ||
    alert.trigger_time_fmt;

  const duration =
    alert.duration ||
    alert.duration_fmt;

  const recoveryTime =
    alert.recovery_time ||
    alert.recovery_time_fmt;

  // --------------------------------------------------
  // BUILD MESSAGE
  // --------------------------------------------------

  const lines = [
    `${icon} IT DT ALERT APM`,
    "━━━━━━━━━━━━━━━━━━━━━━━━",
    "",
    `📌 ${status}  |  ${cleanText(
      alert.level || alert.current_level_fmt,
      "Severity tidak tersedia"
    )}`,
    "",
    "🧭 ALERT INFORMATION"
  ];

  addLine(lines, "Name", alertName);
  addLine(lines, "Message", message);
  addLine(lines, "Policy", policy);
  addLine(lines, "Policy ID", policyId);

  // --------------------------------------------------
  // APPLICATION
  // --------------------------------------------------

  lines.push("", "🖥️ APPLICATION");

  addLine(lines, "Application", application);
  addLine(lines, "Workspace", workspace);
  addLine(lines, "Instance", instance);
  addLine(lines, "Interface", interfaceName);
  addLine(lines, "Caller Role", callerRole);

  // --------------------------------------------------
  // KUBERNETES
  // --------------------------------------------------

  if (clusterId || deployment) {
    lines.push("", "☸️ KUBERNETES");

    addLine(lines, "Cluster ID", clusterId);
    addLine(lines, "Deployment", deployment);
  }

  // --------------------------------------------------
  // SERVICE DETAILS
  // --------------------------------------------------

  if (
    peerService ||
    serviceVersion ||
    statusCode ||
    errorType
  ) {
    lines.push("", "🔗 SERVICE DETAILS");

    addLine(lines, "Peer Service", peerService);
    addLine(lines, "Version", serviceVersion);
    addLine(lines, "Status Code", statusCode);
    addLine(lines, "Error Type", errorType);
  }

  // --------------------------------------------------
  // METRIC
  // --------------------------------------------------

  if (isAvailableValue(metricValue)) {
    lines.push("", "📊 METRIC");

    addLine(lines, "Current Value", metricValue);
  }

  // --------------------------------------------------
  // ENVIRONMENT
  // --------------------------------------------------

  lines.push("", "🌏 ENVIRONMENT");

  addLine(lines, "Account", account.uin);
  addLine(lines, "Nickname", account.nickname);
  addLine(lines, "Project", alert.project_name);
  addLine(lines, "Region", region);
  addLine(lines, "App ID", alert.app_id);

  // --------------------------------------------------
  // TIMELINE
  // --------------------------------------------------

  lines.push("", "⏱️ TIMELINE");

  addLine(lines, "Triggered", triggeredTime);
  addLine(lines, "Duration", duration);

  if (isAvailableValue(recoveryTime)) {
    addLine(lines, "Recovery", recoveryTime);
  } else if (
    status === "CONTINUE" ||
    status === "FIRING"
  ) {
    addLine(lines, "Recovery", "Alert masih aktif");
  } else if (status === "RECOVERY") {
    addLine(lines, "Recovery", "Waktu tidak tersedia");
  }

  // --------------------------------------------------
  // ADDITIONAL INFORMATION
  // --------------------------------------------------

  const tooltip =
    alert.tooltip ||
    alert.tooltip_text;

  if (isAvailableValue(tooltip)) {
    lines.push(
      "",
      "ℹ️ ADDITIONAL INFORMATION",
      cleanText(tooltip)
    );
  }

  // --------------------------------------------------
  // FOOTER
  // --------------------------------------------------

  lines.push(
    "",
    "━━━━━━━━━━━━━━━━━━━━━━━━",
    `Source: ${cleanText(payload.source, "Tencent Cloud")}`,
    `Monitoring: ${cleanText(
      payload.monitoring_type,
      "Cloud Monitor"
    )}`
  );

  // --------------------------------------------------
  // CONSOLE LINK
  // --------------------------------------------------

  if (
    typeof alert.console_link === "string" &&
    /^https:\/\/\S+$/i.test(alert.console_link)
  ) {
    lines.push(
      "",
      "🔎 OPEN ALERT DETAILS",
      alert.console_link
    );
  }

  let messageText = lines.join("\n");

  if (messageText.length > MAX_TELEGRAM_LENGTH) {
    messageText =
      messageText.substring(0, 3850) +
      "\n\n[Additional content truncated]";
  }

  return messageText;
}

// ======================================================
// 13. TELEGRAM SENDER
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

          // Jangan aktifkan parse_mode.
          // Pesan dikirim sebagai plain text.
        },
        {
          timeout: 20000
        }
      );

      if (response.data && response.data.ok) {
        console.log(
          "[TELEGRAM] Message sent successfully"
        );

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

      // Retry other errors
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
// 14. QUEUE SYSTEM
// ======================================================

function enqueueMessage(message) {
  if (messageQueue.length >= MAX_QUEUE_SIZE) {
    return false;
  }

  const id = crypto.randomUUID();

  messageQueue.push({
    id,
    text: message,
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
    console.error(
      "[QUEUE WORKER ERROR]",
      error.message
    );

  } finally {
    workerRunning = false;

    if (messageQueue.length > 0) {
      setImmediate(processQueue);
    }
  }
}

// ======================================================
// 15. HEALTH CHECK
// ======================================================

app.get("/", (req, res) => {
  res.status(200).json({
    service: "IT DT Alert APM",
    provider: "Tencent Cloud",
    destination: "Telegram",
    status: "running",
    timestamp: new Date().toISOString()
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
// 16. TENCENT APM WEBHOOK
// ======================================================

app.post("/tencent-apm-alert", (req, res) => {
  console.log("[WEBHOOK] Tencent callback received");

  console.log(
    "[WEBHOOK] Content-Type:",
    req.headers["content-type"]
  );

  // --------------------------------------------------
  // SECRET VALIDATION
  // --------------------------------------------------

  const receivedSecret = req.get("X-Webhook-Secret");

  if (receivedSecret !== WEBHOOK_SECRET) {
    console.warn("[WEBHOOK] Unauthorized request");

    return res.status(401).json({
      ok: false,
      message: "Unauthorized"
    });
  }

  // --------------------------------------------------
  // PAYLOAD VALIDATION
  // --------------------------------------------------

  const payload = req.body;

  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    !payload.alert ||
    typeof payload.alert !== "object" ||
    Array.isArray(payload.alert)
  ) {
    console.warn("[WEBHOOK] Invalid payload");

    return res.status(400).json({
      ok: false,
      message: "Invalid Tencent payload"
    });
  }

  // --------------------------------------------------
  // DIAGNOSTIC LOG
  // --------------------------------------------------

  console.log(
    "========== TENCENT APM RAW DATA =========="
  );

  console.log(
    "[APM OBJECT]",
    JSON.stringify(payload.alert.object, null, 2)
  );

  console.log(
    "[APM PROJECT]",
    JSON.stringify(payload.alert.project_name)
  );

  console.log(
    "[APM ALERT FIELDS]",
    JSON.stringify(payload.alert, null, 2)
  );

  console.log(
    "=========================================="
  );

  // --------------------------------------------------
  // PARSED METADATA LOG
  // --------------------------------------------------

  const parsedFields = parseAlertObject(
    payload.alert.object
  );

  console.log(
    "[APM PARSED METADATA]",
    JSON.stringify(parsedFields, null, 2)
  );

  // --------------------------------------------------
  // DUPLICATE CHECK
  // --------------------------------------------------

  if (isDuplicate(payload)) {
    console.log(
      "[WEBHOOK] Duplicate callback ignored"
    );

    return res.status(200).json({
      ok: true,
      duplicate: true,
      message: "Duplicate callback ignored"
    });
  }

  // --------------------------------------------------
  // FORMAT TELEGRAM MESSAGE
  // --------------------------------------------------

  const telegramMessage = formatAlert(payload);

  // --------------------------------------------------
  // ADD TO QUEUE
  // --------------------------------------------------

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

  // --------------------------------------------------
  // RESPONSE TO TENCENT
  // --------------------------------------------------

  return res.status(200).json({
    ok: true,
    queued: true,
    queue_size: messageQueue.length,
    message: "Alert accepted for Telegram delivery"
  });
});

// ======================================================
// 17. JSON PARSING ERROR HANDLER
// ======================================================

app.use((error, req, res, next) => {
  if (
    error instanceof SyntaxError &&
    error.status === 400 &&
    "body" in error
  ) {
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
// 18. ROUTE NOT FOUND
// ======================================================

app.use((req, res) => {
  res.status(404).json({
    ok: false,
    message: "Route not found"
  });
});

// ======================================================
// 19. GLOBAL ERROR HANDLER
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
// 20. START SERVER
// ======================================================

app.listen(PORT, "0.0.0.0", () => {
  console.log("==========================================");
  console.log("             IT DT ALERT APM");
  console.log("==========================================");

  console.log(`Server running on port ${PORT}`);
  console.log("Webhook: /tencent-apm-alert");
  console.log("Health : /health");

  console.log("------------------------------------------");

  console.log("Tencent APM Parser : ENABLED");
  console.log("Metadata Mapping   : ENABLED");
  console.log("Queue System       : ENABLED");
  console.log("Automatic Retry    : ENABLED");
  console.log("Duplicate Filter   : ENABLED");
  console.log("Telegram HTML      : DISABLED");
  console.log("Empty Field Filter : ENABLED");

  console.log("==========================================");
});
