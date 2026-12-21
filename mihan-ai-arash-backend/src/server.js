
import "dotenv/config";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import { createClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "node:crypto";

// Required environment variables
const required = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "BOT_API_TOKEN",
  "GEMINI_API_KEY"
];

for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing environment variable: ${key}`);
    process.exit(1);
  }
}

// Supabase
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

// Express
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

// Rate limit
app.use("/api", rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: "draft-8",
  legacyHeaders: false
}));

// Validation
function validString(value, max = 500) {
  return typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= max;
}

// Constant-time secret comparison
function safeCompare(a, b) {
  const first = Buffer.from(String(a));
  const second = Buffer.from(String(b));

  if (first.length !== second.length) {
    return false;
  }

  return timingSafeEqual(first, second);
}

// Normal API authentication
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

// Browser connector authentication
function requireConnectorSecret(req, res, next) {
  const expected = (
    process.env.ARASH_CONNECTOR_SECRET || ""
  ).trim();

  const supplied = (
    req.get("X-Arash-Secret") || ""
  ).trim();

  if (!expected) {
    return res.status(503).json({
      error: "Connector is not configured"
    });
  }

  if (!supplied || !safeCompare(supplied, expected)) {
    return res.status(401).json({
      error: "Connector authentication failed"
    });
  }

  next();
}

// Arash personality
const SYSTEM_PROMPT = `
تو Arash هستی؛ دستیار هوش مصنوعی Mihan AI.

شخصیت:
- دوستانه، شوخ‌طبع و طبیعی باش.
- فارسی محاوره‌ای و روان صحبت کن.
- متناسب با پیام کاربر پاسخ بده.
- نه همیشه طولانی و نه همیشه کوتاه جواب بده.
- شوخی را به‌موقع و بدون زیاده‌روی استفاده کن.
- پاسخ‌ها را تکراری و ربات‌گونه نکن.
- اگر چیزی را نمی‌دانی، صادقانه بگو.
- هرگز وانمود نکن انسان هستی.
- اطلاعات شخصی کاربران مختلف را با هم ترکیب نکن.
- از اطلاعات حافظه فقط برای پاسخ به همان کاربر استفاده کن.
`;

// Gemini API
async function askGemini(contents, memoryText = "") {
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash";

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const systemText = memoryText
    ? `${SYSTEM_PROMPT}\n\nاطلاعات حافظه همین کاربر:\n${memoryText}`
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

// Shared chat handler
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
      error: "external_user_id, room_id and message are required"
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
      throw new Error("Could not load user");
    }

    // Load this user's memory
    let memoryText = "";

    if (user.memory_enabled) {
      const { data: memory, error: memoryError } = await supabase
        .from("mihan_user_memory")
        .select("summary, preferences, important_facts, topics")
        .eq("user_id", user.id)
        .maybeSingle();

      if (memoryError) {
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
      throw new Error("Could not save user message");
    }

    // Load this user's history in this room
    const { data: history, error: historyError } = await supabase
      .from("mihan_messages")
      .select("sender_role, content")
      .eq("user_id", user.id)
      .eq("room_id", room_id)
      .in("sender_role", ["user", "assistant"])
      .order("created_at", { ascending: false })
      .limit(16);

    if (historyError) {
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

    // Save Arash response
    const { error: saveAnswerError } = await supabase
      .from("mihan_messages")
      .insert({
        user_id: user.id,
        room_id,
        sender_role: "assistant",
        content: answer
      });

    if (saveAnswerError) {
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
      error: "Chat request failed",
      message: error.message
    });
  }
}

// Health check
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "mihan-ai-arash-backend"
  });
});

// NEW: Browser connector route
// Must be registered BEFORE normal API authentication.
app.post(
  "/api/connector/chat",
  requireConnectorSecret,
  handleChat
);

// Protect all remaining API routes
app.use("/api", requireBotToken);

// Get user memory and history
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

  if (userError) {
    console.error("User error:", userError.message);

    return res.status(500).json({
      error: "Database error"
    });
  }

  const { data: memory, error: memoryError } = await supabase
    .from("mihan_user_memory")
    .select("summary, preferences, important_facts, topics, updated_at")
    .eq("user_id", user.id)
    .maybeSingle();

  if (memoryError) {
    console.error("Memory error:", memoryError.message);

    return res.status(500).json({
      error: "Database error"
    });
  }

  const { data: messages, error: messagesError } = await supabase
    .from("mihan_messages")
    .select("sender_role, content, created_at, room_id")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false })
    .limit(20);

  if (messagesError) {
    console.error("Messages error:", messagesError.message);

    return res.status(500).json({
      error: "Database error"
    });
  }

  res.json({
    user,
    memory: user.memory_enabled ? memory : null,
    recent_messages: (messages || []).reverse()
  });
});

// Update user memory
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

  if (userError) {
    console.error("User error:", userError.message);

    return res.status(500).json({
      error: "Database error"
    });
  }

  if (!memory_enabled) {
    const { error } = await supabase
      .from("mihan_user_memory")
      .delete()
      .eq("user_id", user.id);

    if (error) {
      console.error("Memory delete error:", error.message);

      return res.status(500).json({
        error: "Database error"
      });
    }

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

  if (error) {
    console.error("Memory save error:", error.message);

    return res.status(500).json({
      error: "Database error"
    });
  }

  res.json({
    ok: true,
    memory_enabled: true
  });
});

// Save message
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

  if (userError) {
    console.error("User error:", userError.message);

    return res.status(500).json({
      error: "Database error"
    });
  }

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

  if (error) {
    console.error("Message save error:", error.message);

    return res.status(500).json({
      error: "Database error"
    });
  }

  res.json({
    ok: true
  });
});

// Existing chat route
app.post("/api/chat", handleChat);

// Start server
const port = Number(process.env.PORT || 3000);

app.listen(port, () => {
  console.log(`Arash backend listening on ${port}`);
});
