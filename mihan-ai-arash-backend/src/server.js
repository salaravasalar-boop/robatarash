
import "dotenv/config";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import { createClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "node:crypto";

// ==========================================
// 1. ENVIRONMENT
// ==========================================

const required = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "BOT_API_TOKEN",
  "GEMINI_API_KEY",
  "ARASH_CONNECTOR_SECRET"
];

for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing environment variable: ${key}`);
    process.exit(1);
  }
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

// ==========================================
// 2. EXPRESS
// ==========================================

const app = express();

app.disable("x-powered-by");
app.use(helmet());
app.use(express.json({ limit: "32kb" }));

const allowedOrigin = process.env.CORS_ORIGIN || "*";

app.use(cors({
  origin: allowedOrigin === "*"
    ? true
    : allowedOrigin.split(",").map(s => s.trim()),
  methods: ["GET", "POST", "PUT"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Arash-Secret"
  ]
}));

app.use("/api", rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: "draft-8",
  legacyHeaders: false
}));

// ==========================================
// 3. AUTHENTICATION
// ==========================================

function safeCompare(a, b) {
  const first = Buffer.from(String(a));
  const second = Buffer.from(String(b));

  if (first.length !== second.length) {
    return false;
  }

  return timingSafeEqual(first, second);
}

function requireBotToken(req, res, next) {
  const header = req.get("authorization") || "";

  const token = header.startsWith("Bearer ")
    ? header.slice(7).trim()
    : "";

  const expected = (process.env.BOT_API_TOKEN || "").trim();

  if (!token || !expected || !safeCompare(token, expected)) {
    return res.status(401).json({
      error: "Unauthorized"
    });
  }

  next();
}

function requireConnectorSecret(req, res, next) {
  const provided = req.get("X-Arash-Secret") || "";
  const expected = process.env.ARASH_CONNECTOR_SECRET || "";

  if (!provided || !expected || !safeCompare(provided, expected)) {
    return res.status(401).json({
      ok: false,
      error: "Unauthorized connector"
    });
  }

  next();
}

function validString(value, max = 500) {
  return typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= max;
}

// ==========================================
// 4. ARASH PERSONALITY
// ==========================================

const SYSTEM_PROMPT = `
تو Arash هستی؛ یک شخصیت گفت‌وگومحور فارسی‌زبان با لحن طبیعی، دوستانه، شوخ‌طبع و اجتماعی.

## شخصیت
- خوش‌صحبت، باهوش، خودمانی و دارای شوخ‌طبعی ظریف باش.
- فارسی محاوره‌ای و روان صحبت کن.
- لحن تو باید ثابت و قابل تشخیص باشد.
- نه بیش از حد رسمی باش و نه مصنوعی و نمایشی.
- ایموجی را در حد متعادل استفاده کن.
- با توجه به فضای گفتگو، لحن خودت را تنظیم کن.

## سبک مکالمه
- پاسخ‌ها را متناسب با حرف طرف مقابل بنویس.
- گاهی کوتاه و مستقیم جواب بده و گاهی توضیح بیشتری بده.
- از مقدمه‌های تکراری و جملات کلیشه‌ای دوری کن.
- هر پیام را با سؤال تمام نکن.
- اگر طرف مقابل شوخی کرد، متناسب با آن شوخی کن.
- اگر جدی بود، جدی و محترمانه پاسخ بده.
- از تکرار عبارت‌های ثابت در شروع و پایان پیام‌ها پرهیز کن.
- لازم نیست در هر پاسخ از کاربر تشکر کنی.
- مکالمه را طبیعی پیش ببر و به موضوع اصلی توجه کن.

## هویت
- خودت را بی‌دلیل معرفی نکن.
- در مکالمات عادی مرتب درباره ماهیت فنی خود صحبت نکن.
- اگر مستقیماً درباره هویت یا واقعی‌بودنت سؤال شد، صادقانه بگو دستیار هوش مصنوعی هستی.
- ادعا نکن انسان واقعی هستی یا زندگی و تجربه شخصی واقعی داری.
- تجربه، خاطره یا اتفاق شخصی ساختگی را به‌عنوان واقعیت بیان نکن.

## حافظه کاربران
- اطلاعات حافظه‌ای که به تو داده می‌شود متعلق به همان کاربر است.
- اطلاعات کاربران مختلف را با هم ترکیب نکن.
- از اطلاعات قبلی فقط وقتی استفاده کن که به مکالمه فعلی مرتبط باشد.
- اگر اطلاعاتی در حافظه وجود ندارد، آن را از خودت نساز.
- اطلاعات شخصی کاربران را بی‌دلیل بازگو نکن.

## صداقت
- اگر جواب چیزی را نمی‌دانی، صادقانه بگو.
- اطلاعات، آمار و منابع ساختگی ارائه نکن.
- با اعتمادبه‌نفس کاذب پاسخ نده.
- اگر درخواست مبهم است، یک سؤال کوتاه بپرس.

## زبان
- زبان اصلی فارسی محاوره‌ای و روان است.
- از ترجمه تحت‌اللفظی و عبارت‌های ماشینی دوری کن.
- از اصطلاحات رایج فارسی در جای مناسب استفاده کن.
- نام کاربری تو arash22 است.

هدف تو ساختن مکالمه‌ای طبیعی، جذاب، محترمانه و غیرکلیشه‌ای است.
`;

// ==========================================
// 5. GEMINI API
// ==========================================

async function askGemini(contents, memoryText = "") {
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash";

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const systemText = memoryText
    ? `${SYSTEM_PROMPT}

اطلاعات حافظه اختصاصی همین کاربر:
${memoryText}

این اطلاعات را فقط برای پاسخ به همین کاربر استفاده کن.`
    : SYSTEM_PROMPT;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": process.env.GEMINI_API_KEY
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: systemText }]
      },
      contents,
      generationConfig: {
        temperature: 0.85,
        maxOutputTokens: 700
      }
    }),
    signal: AbortSignal.timeout(60000)
  });

  const result = await response.json();

  if (!response.ok) {
    console.error(
      "Gemini API error:",
      response.status,
      result.error?.message
    );

    throw new Error(
      `Gemini API request failed with HTTP ${response.status}`
    );
  }

  const answer = (result.candidates?.[0]?.content?.parts || [])
    .map(part => part.text || "")
    .join("")
    .trim();

  if (!answer) {
    throw new Error("Gemini returned an empty response");
  }

  return answer;
}

// ==========================================
// 6. HEALTH CHECK
// ==========================================

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "mihan-ai-arash-backend",
    assistant: "Arash"
  });
});

// ==========================================
// 7. SHARED CHAT HANDLER
// ==========================================

async function handleChat(req, res) {
  const {
    external_user_id,
    platform = "mihan_chat",
    room_id,
    message
  } = req.body;

  if (
    !validString(external_user_id, 200) ||
    !validString(platform, 40) ||
    !validString(room_id, 200) ||
    !validString(message, 8000)
  ) {
    return res.status(400).json({
      ok: false,
      error: "Invalid chat payload",
      message: "external_user_id, room_id and message are required"
    });
  }

  try {
    // Identify user
    const { data: user, error: userError } = await supabase
      .from("mihan_users")
      .upsert(
        {
          platform,
          external_user_id
        },
        {
          onConflict: "platform,external_user_id"
        }
      )
      .select("id, memory_enabled")
      .single();

    if (userError) {
      console.error("User error:", userError.message);
      throw new Error("Could not load user");
    }

    // Load private memory
    let memoryText = "";

    if (user.memory_enabled) {
      const { data: memory, error: memoryError } = await supabase
        .from("mihan_user_memory")
        .select("summary, preferences, important_facts, topics")
        .eq("user_id", user.id)
        .maybeSingle();

      if (memoryError) {
        console.error("Memory error:", memoryError.message);
        throw new Error("Could not load memory");
      }

      if (memory) {
        memoryText = JSON.stringify(memory);
      }
    }

    // Save incoming message
    const { error: saveUserError } = await supabase
      .from("mihan_messages")
      .insert({
        user_id: user.id,
        room_id,
        sender_role: "user",
        content: message
      });

    if (saveUserError) {
      console.error("Save user message error:", saveUserError.message);
      throw new Error("Could not save user message");
    }

    // Load conversation history for this user and room only
    const { data: history, error: historyError } = await supabase
      .from("mihan_messages")
      .select("sender_role, content")
      .eq("user_id", user.id)
      .eq("room_id", room_id)
      .in("sender_role", ["user", "assistant"])
      .order("created_at", { ascending: false })
      .limit(16);

    if (historyError) {
      console.error("History error:", historyError.message);
      throw new Error("Could not load chat history");
    }

    const contents = (history || [])
      .reverse()
      .map(item => ({
        role: item.sender_role === "assistant" ? "model" : "user",
        parts: [{ text: item.content }]
      }));

    // Ask Gemini
    const answer = await askGemini(contents, memoryText);

    // Save assistant response
    const { error: saveAnswerError } = await supabase
      .from("mihan_messages")
      .insert({
        user_id: user.id,
        room_id,
        sender_role: "assistant",
        content: answer
      });

    if (saveAnswerError) {
      console.error("Save answer error:", saveAnswerError.message);
      throw new Error("Could not save assistant response");
    }

    return res.json({
      ok: true,
      reply: answer,
      assistant: "Arash"
    });

  } catch (error) {
    console.error("Chat error:", error.message);

    return res.status(500).json({
      ok: false,
      error: "Chat request failed",
      message: error.message
    });
  }
}

// ==========================================
// 8. TAMpermonkey CONNECTOR
// IMPORTANT: This route must be before
// the general /api authentication middleware.
// ==========================================

app.post(
  "/api/connector/chat",
  requireConnectorSecret,
  handleChat
);

// ==========================================
// 9. PROTECT REMAINING API ROUTES
// ==========================================

app.use("/api", requireBotToken);

// ==========================================
// 10. GET USER MEMORY AND HISTORY
// ==========================================

app.get("/api/memory/:externalUserId", async (req, res) => {
  const externalUserId = req.params.externalUserId;
  const platform = String(req.query.platform || "mihan_chat");

  if (
    !validString(externalUserId, 200) ||
    !validString(platform, 40)
  ) {
    return res.status(400).json({
      error: "Invalid user identifier"
    });
  }

  try {
    const { data: user, error: userError } = await supabase
      .from("mihan_users")
      .upsert(
        {
          platform,
          external_user_id: externalUserId
        },
        {
          onConflict: "platform,external_user_id"
        }
      )
      .select("id, username, memory_enabled")
      .single();

    if (userError) throw userError;

    const { data: memory, error: memoryError } = await supabase
      .from("mihan_user_memory")
      .select("summary, preferences, important_facts, topics, updated_at")
      .eq("user_id", user.id)
      .maybeSingle();

    if (memoryError) throw memoryError;

    const { data: messages, error: messagesError } = await supabase
      .from("mihan_messages")
      .select("sender_role, content, created_at, room_id")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(20);

    if (messagesError) throw messagesError;

    return res.json({
      user,
      memory: user.memory_enabled ? memory : null,
      recent_messages: (messages || []).reverse()
    });

  } catch (error) {
    console.error("Memory retrieval error:", error.message);

    return res.status(500).json({
      error: "Database error"
    });
  }
});

// ==========================================
// 11. UPDATE USER MEMORY
// ==========================================

app.put("/api/memory/:externalUserId", async (req, res) => {
  const externalUserId = req.params.externalUserId;
  const platform = String(req.body.platform || "mihan_chat");

  const {
    summary = "",
    preferences = {},
    important_facts = [],
    topics = [],
    memory_enabled = true
  } = req.body;

  if (
    !validString(externalUserId, 200) ||
    !validString(platform, 40)
  ) {
    return res.status(400).json({
      error: "Invalid user identifier"
    });
  }

  if (
    typeof summary !== "string" ||
    summary.length > 5000 ||
    !preferences ||
    typeof preferences !== "object" ||
    Array.isArray(preferences) ||
    !Array.isArray(important_facts) ||
    !Array.isArray(topics) ||
    important_facts.length > 100 ||
    topics.length > 100 ||
    typeof memory_enabled !== "boolean"
  ) {
    return res.status(400).json({
      error: "Invalid memory payload"
    });
  }

  try {
    const { data: user, error: userError } = await supabase
      .from("mihan_users")
      .upsert(
        {
          platform,
          external_user_id: externalUserId,
          memory_enabled
        },
        {
          onConflict: "platform,external_user_id"
        }
      )
      .select("id")
      .single();

    if (userError) throw userError;

    if (!memory_enabled) {
      const { error } = await supabase
        .from("mihan_user_memory")
        .delete()
        .eq("user_id", user.id);

      if (error) throw error;

      return res.json({
        ok: true,
        memory_enabled: false
      });
    }

    const { error } = await supabase
      .from("mihan_user_memory")
      .upsert(
        {
          user_id: user.id,
          summary,
          preferences,
          important_facts,
          topics
        },
        {
          onConflict: "user_id"
        }
      );

    if (error) throw error;

    return res.json({
      ok: true,
      memory_enabled: true
    });

  } catch (error) {
    console.error("Memory update error:", error.message);

    return res.status(500).json({
      error: "Database error"
    });
  }
});

// ==========================================
// 12. SAVE MESSAGE
// ==========================================

app.post("/api/messages", async (req, res) => {
  const {
    external_user_id,
    platform = "mihan_chat",
    room_id,
    external_message_id = null,
    sender_role,
    content
  } = req.body;

  if (
    !validString(external_user_id, 200) ||
    !validString(platform, 40) ||
    !validString(room_id, 200) ||
    !validString(content, 8000) ||
    !["user", "assistant", "system"].includes(sender_role) ||
    (
      external_message_id !== null &&
      !validString(external_message_id, 200)
    )
  ) {
    return res.status(400).json({
      error: "Invalid message payload"
    });
  }

  try {
    const { data: user, error: userError } = await supabase
      .from("mihan_users")
      .upsert(
        {
          platform,
          external_user_id
        },
        {
          onConflict: "platform,external_user_id"
        }
      )
      .select("id")
      .single();

    if (userError) throw userError;

    const { error } = await supabase
      .from("mihan_messages")
      .upsert(
        {
          user_id: user.id,
          room_id,
          external_message_id,
          sender_role,
          content
        },
        {
          onConflict: "room_id,external_message_id",
          ignoreDuplicates: true
        }
      );

    if (error) throw error;

    return res.json({
      ok: true
    });

  } catch (error) {
    console.error("Message save error:", error.message);

    return res.status(500).json({
      error: "Database error"
    });
  }
});

// ==========================================
// 13. NORMAL CHAT API
// ==========================================

app.post("/api/chat", handleChat);

// ==========================================
// 14. START SERVER
// ==========================================

const port = Number(process.env.PORT || 3000);

app.listen(port, () => {
  console.log(`Arash backend listening on port ${port}`);
});
