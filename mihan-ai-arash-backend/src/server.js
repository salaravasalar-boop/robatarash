import "dotenv/config";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import { createClient } from "@supabase/supabase-js";

const required = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "BOT_API_TOKEN"];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

const app = express();
app.disable("x-powered-by");
app.use(helmet());
app.use(express.json({ limit: "32kb" }));

const allowedOrigin = process.env.CORS_ORIGIN || "*";
app.use(cors({
  origin: allowedOrigin === "*" ? true : allowedOrigin.split(",").map(s => s.trim()),
  methods: ["GET", "POST", "PUT"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));

app.use("/api", rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: "draft-8",
  legacyHeaders: false
}));

function requireBotToken(req, res, next) {
  const header = req.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token || token !== process.env.BOT_API_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function validString(value, max = 500) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "mihan-ai-arash-backend" });
});

app.use("/api", requireBotToken);

// Get or create a user record, then return their memory.
app.get("/api/memory/:externalUserId", async (req, res) => {
  const externalUserId = req.params.externalUserId;
  const platform = String(req.query.platform || "mihan_chat");
  if (!validString(externalUserId, 200) || !validString(platform, 40)) {
    return res.status(400).json({ error: "Invalid user or platform identifier" });
  }

  const { data: user, error: userError } = await supabase
    .from("mihan_users")
    .upsert(
      { platform, external_user_id: externalUserId },
      { onConflict: "platform,external_user_id", ignoreDuplicates: false }
    )
    .select("id, username, memory_enabled")
    .single();

  if (userError) return res.status(500).json({ error: "Database error", detail: userError.message });

  const { data: memory, error: memoryError } = await supabase
    .from("mihan_user_memory")
    .select("summary, preferences, important_facts, topics, updated_at")
    .eq("user_id", user.id)
    .maybeSingle();

  if (memoryError) return res.status(500).json({ error: "Database error", detail: memoryError.message });

  const { data: recentMessages, error: messagesError } = await supabase
    .from("mihan_messages")
    .select("sender_role, content, created_at, room_id")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false })
    .limit(20);

  if (messagesError) return res.status(500).json({ error: "Database error", detail: messagesError.message });

  res.json({
    user,
    memory: memory || null,
    recent_messages: (recentMessages || []).reverse()
  });
});

// Save/update memory. The caller must only store information the user agreed to retain.
app.put("/api/memory/:externalUserId", async (req, res) => {
  const externalUserId = req.params.externalUserId;
  const platform = String(req.body.platform || "mihan_chat");
  const { summary = "", preferences = {}, important_facts = [], topics = [], memory_enabled = true } = req.body;

  if (!validString(externalUserId, 200) || !validString(platform, 40)) {
    return res.status(400).json({ error: "Invalid user or platform identifier" });
  }
  if (typeof summary !== "string" || summary.length > 5000 ||
      !preferences || typeof preferences !== "object" || Array.isArray(preferences) ||
      !Array.isArray(important_facts) || !Array.isArray(topics) ||
      important_facts.length > 100 || topics.length > 100 ||
      typeof memory_enabled !== "boolean") {
    return res.status(400).json({ error: "Invalid memory payload" });
  }

  const { data: user, error: userError } = await supabase
    .from("mihan_users")
    .upsert(
      { platform, external_user_id: externalUserId, memory_enabled },
      { onConflict: "platform,external_user_id" }
    )
    .select("id")
    .single();

  if (userError) return res.status(500).json({ error: "Database error", detail: userError.message });

  if (!memory_enabled) {
    const { error: deleteError } = await supabase
      .from("mihan_user_memory").delete().eq("user_id", user.id);
    if (deleteError) return res.status(500).json({ error: "Database error", detail: deleteError.message });
    return res.json({ ok: true, memory_enabled: false });
  }

  const { error } = await supabase.from("mihan_user_memory").upsert({
    user_id: user.id, summary, preferences, important_facts, topics
  }, { onConflict: "user_id" });

  if (error) return res.status(500).json({ error: "Database error", detail: error.message });
  res.json({ ok: true, memory_enabled: true });
});

// Append a message to the user's history. Message IDs make retries idempotent.
app.post("/api/messages", async (req, res) => {
  const { external_user_id, platform = "mihan_chat", room_id, external_message_id = null, sender_role, content } = req.body;

  if (!validString(external_user_id, 200) || !validString(platform, 40) ||
      !validString(room_id, 200) || !validString(content, 8000) ||
      !["user", "assistant", "system"].includes(sender_role) ||
      (external_message_id !== null && !validString(external_message_id, 200))) {
    return res.status(400).json({ error: "Invalid message payload" });
  }

  const { data: user, error: userError } = await supabase
    .from("mihan_users")
    .upsert(
      { platform, external_user_id },
      { onConflict: "platform,external_user_id" }
    )
    .select("id")
    .single();

  if (userError) return res.status(500).json({ error: "Database error", detail: userError.message });

  const { data, error } = await supabase.from("mihan_messages").upsert({
    user_id: user.id,
    room_id,
    external_message_id,
    sender_role,
    content
  }, {
    onConflict: "room_id,external_message_id",
    ignoreDuplicates: true
  }).select("id").maybeSingle();

  if (error) return res.status(500).json({ error: "Database error", detail: error.message });
  res.json({ ok: true, message_id: data?.id || null });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`Arash backend listening on ${port}`));
