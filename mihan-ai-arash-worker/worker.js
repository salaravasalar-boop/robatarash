import { chromium } from "playwright";

const CONFIG = {
  siteUrl: process.env.MIHAN_CHAT_URL || "https://barf.ferranti.ch/chat/",
  username: process.env.ARASH_USERNAME,
  password: process.env.ARASH_PASSWORD,
  connectorUrl: process.env.ARASH_CONNECTOR_URL ||
    "https://mihan-ai-arash.onrender.com/api/connector/chat",
  connectorSecret: process.env.ARASH_CONNECTOR_SECRET,
  botUsername: "arash22",
  botUserId: "19620208",
  platform: "mihan_chat",
  timezone: "Asia/Tehran",
  pollMs: 1800,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isWithinSchedule() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: CONFIG.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());

  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  return hour >= 8 && hour < 23;
}

function validateConfig() {
  const missing = [];
  if (!CONFIG.username) missing.push("ARASH_USERNAME");
  if (!CONFIG.password) missing.push("ARASH_PASSWORD");
  if (!CONFIG.connectorSecret) missing.push("ARASH_CONNECTOR_SECRET");
  if (missing.length) {
    throw new Error(`Missing environment variables: ${missing.join(", ")}`);
  }
}

async function isLoggedIn(page) {
  return page.locator("#chat_logs_container").count().then((n) => n > 0);
}

async function login(page) {
  await page.goto(CONFIG.siteUrl, { waitUntil: "domcontentloaded", timeout: 60000 });

  if (await isLoggedIn(page)) {
    console.log("[Arash Worker] Existing authenticated page detected.");
    return;
  }

  // The site's own login modal is opened through its public page function.
  await page.evaluate(() => {
    if (typeof window.getLogin === "function") window.getLogin();
  });

  await page.locator("#user_username").waitFor({ state: "visible", timeout: 20000 });
  await page.locator("#user_username").fill(CONFIG.username);
  await page.locator("#user_password").fill(CONFIG.password);

  const loginButton = page.locator('button[onclick*="sendLogin"]');
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().includes("/system/action/login.php") && r.request().method() === "POST",
      { timeout: 30000 }
    ),
    loginButton.click(),
  ]);

  const responseText = (await response.text()).trim();
  if (response.status() !== 200 || responseText !== "3") {
    if (responseText === "17") {
      throw new Error("MihanChat requires CAPTCHA/verification. Worker stopped; no bypass attempted.");
    }
    throw new Error(`MihanChat login was not accepted (HTTP ${response.status()}, response code ${responseText || "empty"}).`);
  }

  await page.waitForFunction(
    () => !!document.querySelector("#chat_logs_container"),
    { timeout: 30000 }
  );
  console.log("[Arash Worker] Login succeeded; chat page is ready.");
}

function mentionIsForArash(message) {
  return /(^|\s)@?arash22\b/i.test(message);
}

async function askBackend({ userId, message }) {
  const response = await fetch(CONFIG.connectorUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Arash-Secret": CONFIG.connectorSecret,
    },
    body: JSON.stringify({
      external_user_id: userId,
      platform: CONFIG.platform,
      room_id: "public",
      message,
    }),
    signal: AbortSignal.timeout(45000),
  });

  if (!response.ok) {
    throw new Error(`Arash backend returned HTTP ${response.status}`);
  }

  const data = await response.json();
  if (typeof data.reply !== "string" || !data.reply.trim()) {
    throw new Error("Backend response did not contain a non-empty 'reply' field.");
  }
  return data.reply.trim();
}

async function sendPublicReply(page, username, reply) {
  const prefix = username ? `${username}: ` : "";
  const message = `${prefix}${reply}`.slice(0, 100);

  const input = page.locator("#content");
  const sendButton = page.locator("#submit_button");

  await input.fill(message);
  await sendButton.click();
  await sleep(700);
}

async function readPublicMessages(page) {
  return page.locator("#chat_logs_container li.chat_log").evaluateAll((items) =>
    items.map((li) => {
      const username = (li.querySelector(".username")?.textContent || "").trim();
      const message = (li.querySelector(".chat_message")?.textContent || "").trim();
      const avatar = li.querySelector(".chat_avatar");
      const userId =
        avatar?.getAttribute("data") ||
        avatar?.getAttribute("data-id") ||
        avatar?.getAttribute("data-user") ||
        avatar?.dataset?.id ||
        "";
      const id =
        li.id ||
        li.getAttribute("data-id") ||
        `${username}|${userId}|${message}`;
      return { id, username, userId, message };
    }).filter((x) => x.username && x.message)
  );
}

async function runActiveSession() {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  const context = await browser.newContext({
    locale: "fa-IR",
    timezoneId: CONFIG.timezone,
  });

  const page = await context.newPage();
  page.setDefaultTimeout(20000);

  try {
    await login(page);

    // Mark existing chat history as seen so the worker does not answer old messages.
    const seen = new Set((await readPublicMessages(page)).map((m) => m.id));
    console.log(`[Arash Worker] Monitoring public chat; baseline=${seen.size}.`);

    while (isWithinSchedule()) {
      const messages = await readPublicMessages(page);

      for (const item of messages) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);

        if (!item.message || item.username.toLowerCase() === CONFIG.botUsername) continue;
        if (!mentionIsForArash(item.message)) continue;

        if (!item.userId) {
          console.warn("[Arash Worker] Skipped a mentioned message: sender ID was not found in the chat DOM.");
          continue;
        }

        try {
          const reply = await askBackend({
            userId: String(item.userId),
            message: item.message,
          });
          await sendPublicReply(page, item.username, reply);
          console.log(`[Arash Worker] Replied in public chat to ${item.username}.`);
        } catch (error) {
          console.error("[Arash Worker] Message handling failed:", error.message);
        }
      }

      if (seen.size > 5000) {
        const keep = [...seen].slice(-2500);
        seen.clear();
        keep.forEach((id) => seen.add(id));
      }

      await sleep(CONFIG.pollMs);
    }
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

async function main() {
  validateConfig();
  console.log("[Arash Worker] Started. Schedule: daily 08:00–23:00 Asia/Tehran.");

  while (true) {
    if (!isWithinSchedule()) {
      await sleep(30000);
      continue;
    }

    try {
      await runActiveSession();
    } catch (error) {
      console.error("[Arash Worker] Session stopped:", error.message);
      await sleep(15000);
    }
  }
}

main().catch((error) => {
  console.error("[Arash Worker] Fatal error:", error.message);
  process.exit(1);
});
