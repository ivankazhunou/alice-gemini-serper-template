const DEFAULT_MODEL = "openrouter/free";
const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_MEMORY_MESSAGES = 4;
const MAX_MEMORY_MESSAGE_CHARS = 180;
const MAX_ALICE_TEXT = 1024;
const TOTAL_RESPONSE_BUDGET_MS = 3600;
const MODEL_TIMEOUT_MS = 2700;

const SYSTEM_PROMPT = [
  "Ты — полезный голосовой помощник в навыке Яндекс Алисы.",
  "Отвечай естественно, по-русски, кратко и так, чтобы ответ было удобно слушать.",
  "Обычно используй 1–3 коротких предложения. Не используй Markdown, таблицы, списки с символами или длинные вступления.",
  "Учитывай переданную историю разговора, если она относится к вопросу.",
  "Если не знаешь ответа, честно скажи об этом. Не выдумывай факты."
].join(" ");

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\\r\\n\\t]+/g, " ")
    .replace(/\\s{2,}/g, " ")
    .trim();
  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить ответ.";
  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(candidate.lastIndexOf(". "), candidate.lastIndexOf("! "), candidate.lastIndexOf("? "));
  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();
  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === "user" || item.role === "assistant") && typeof item.text === "string")
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({ role: item.role, text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }));
}

function persistentHistory(history) {
  return safeHistory(history).slice(-MAX_MEMORY_MESSAGES).map(item => ({
    role: item.role,
    text: item.text.slice(0, MAX_MEMORY_MESSAGE_CHARS)
  }));
}

function aliceResponse(text, endSession = false, history = [], memory = null) {
  const result = {
    version: "1.0",
    response: { text: fitAliceText(text), end_session: endSession },
    session_state: { history: safeHistory(history) }
  };
  if (memory) result.user_state_update = { history: persistentHistory(memory) };
  return result;
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

async function askModel(text, history, timeoutMs) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("MISSING_OPENROUTER_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");

  const model = String(process.env.OPENROUTER_MODEL || DEFAULT_MODEL).trim();
  if (!/^[A-Za-z0-9._:/-]+$/.test(model)) throw new Error("INVALID_MODEL_NAME");

  const messages = [{ role: "system", content: SYSTEM_PROMPT }];
  for (const item of safeHistory(history)) {
    messages.push({ role: item.role, content: item.text });
  }
  messages.push({ role: "user", content: text });

  const { response, data } = await fetchJson(
    "https://openrouter.ai/api/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${key}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://vercel.com",
        "X-Title": "Alice voice assistant"
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.5,
        max_tokens: 220
      })
    },
    Math.min(MODEL_TIMEOUT_MS, timeoutMs)
  );

  if (!response.ok) {
    console.warn("OpenRouter request failed with HTTP", response.status);
    if (response.status === 401 || response.status === 403) throw new Error("OPENROUTER_KEY_REJECTED");
    if (response.status === 429) throw new Error("OPENROUTER_LIMIT");
    throw new Error("OPENROUTER_REQUEST_FAILED");
  }

  const answer = data?.choices?.[0]?.message?.content;
  if (typeof answer !== "string" || !answer.trim()) throw new Error("OPENROUTER_EMPTY_RESPONSE");
  return answer.trim();
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_OPENROUTER_KEY":
      return "Сервер пока не настроен. Нужен ключ OpenRouter в настройках Vercel.";
    case "OPENROUTER_KEY_REJECTED":
      return "Не удалось авторизоваться в сервисе нейросети. Проверьте API-ключ.";
    case "OPENROUTER_LIMIT":
      return "Бесплатный лимит нейросети временно исчерпан. Попробуйте позже.";
    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Не успела подготовить ответ. Попробуйте задать вопрос ещё раз.";
    default:
      return "Не получилось получить ответ от нейросети. Попробуйте ещё раз чуть позже.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-openrouter",
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
    });
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const startedAt = Date.now();
  const remainingMs = () => TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim();
  const sessionHistory = safeHistory(body?.state?.session?.history);
  const savedHistory = safeHistory(body?.state?.user?.history);
  const oldHistory = sessionHistory.length ? sessionHistory : savedHistory;

  if (!text) {
    return res.status(200).json(aliceResponse(
      "Привет! Я могу ответить на вопрос. Что хочешь узнать?",
      false,
      oldHistory,
      savedHistory
    ));
  }

  try {
    const answer = await askModel(
      text,
      oldHistory,
      Math.max(0, Math.min(MODEL_TIMEOUT_MS, remainingMs() - 500))
    );
    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "assistant", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);

    return res.status(200).json(aliceResponse(answer, false, history, history));
  } catch (error) {
    const safeError = error?.message === "AbortError" ? "TIME_BUDGET_EXHAUSTED" : error;
    console.warn("Alice webhook returned a fallback response:", safeError?.message || "unknown error");
    return res.status(200).json(aliceResponse(errorForUser(safeError), false, oldHistory, savedHistory));
  }
}

export {
  aliceResponse,
  fitAliceText,
  safeHistory,
  persistentHistory
};
