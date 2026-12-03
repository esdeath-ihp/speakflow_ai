/**
 * SpeakFlow AI — Secure Server-Side Gemini Proxy
 * Reads GEMINI_API_KEY exclusively from server environment (.env / hosting secrets).
 * Works on Vercel Serverless Functions (/api/gemini) and locally via server.js.
 */

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_REQUESTS = 45;
const MAX_AUDIO_BASE64_CHARS = 12 * 1024 * 1024; // ~9MB audio ceiling
const ALLOWED_AUDIO_MIMES = new Set([
  "audio/webm",
  "audio/mp4",
  "audio/mpeg",
  "audio/mp3",
  "audio/ogg",
  "audio/wav",
  "audio/aac",
  "audio/x-m4a",
  "audio/m4a"
]);

const ipBuckets = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  let bucket = ipBuckets.get(ip);
  if (!bucket || now - bucket.start > RATE_WINDOW_MS) {
    bucket = { start: now, count: 0 };
    ipBuckets.set(ip, bucket);
  }
  bucket.count += 1;

  // Periodic lightweight cleanup to keep memory bounded
  if (ipBuckets.size > 500) {
    for (const [k, v] of ipBuckets.entries()) {
      if (now - v.start > RATE_WINDOW_MS) ipBuckets.delete(k);
    }
  }
  return bucket.count > RATE_MAX_REQUESTS;
}

function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(JSON.stringify(payload));
}

function normalizeAudioMime(rawMime) {
  const base = String(rawMime || "audio/webm").split(";")[0].trim().toLowerCase();
  if (ALLOWED_AUDIO_MIMES.has(base)) return base;
  return "audio/webm";
}

async function readRequestBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body);

  return new Promise((resolve, reject) => {
    let raw = "";
    let size = 0;
    const maxBytes = 14 * 1024 * 1024;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", (err) => reject(err));
  });
}

module.exports = async function handler(req, res) {
  const method = (req.method || "GET").toUpperCase();
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim().replace(/[^a-zA-Z0-9._-]/g, "");

  if (method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("Allow", "GET, POST, OPTIONS");
    res.end();
    return;
  }

  // Health/status check — returns only a safe boolean, NEVER the API key
  if (method === "GET") {
    sendJson(res, 200, {
      ok: true,
      aiConfigured: Boolean(apiKey),
      model: model || "gemini-2.5-flash"
    });
    return;
  }

  if (method !== "POST") {
    res.setHeader("Allow", "GET, POST, OPTIONS");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  const clientIp = getClientIp(req);
  if (isRateLimited(clientIp)) {
    sendJson(res, 429, { error: "Too many requests. Please wait a moment and try again." });
    return;
  }

  if (!apiKey) {
    sendJson(res, 503, {
      error: "AI proxy not configured on server. Add GEMINI_API_KEY to .env.",
      aiConfigured: false
    });
    return;
  }

  let body;
  try {
    body = await readRequestBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message || "Invalid request body" });
    return;
  }

  let geminiPayload;
  const isTranscribeMode = body && body.mode === "transcribe";

  if (isTranscribeMode) {
    const audioBase64 = typeof body.audioBase64 === "string" ? body.audioBase64.trim() : "";
    if (!audioBase64 || audioBase64.length > MAX_AUDIO_BASE64_CHARS) {
      sendJson(res, 400, { error: "Missing or oversized audio payload." });
      return;
    }
    const mimeType = normalizeAudioMime(body.mimeType);
    geminiPayload = {
      contents: [
        {
          parts: [
            {
              text: "Transcribe the spoken English in this audio accurately and verbatim. Return ONLY the plain spoken transcript text with normal punctuation. If there is no intelligible speech, return an empty string."
            },
            {
              inlineData: {
                mimeType,
                data: audioBase64
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1
      }
    };
  } else {
    if (!body || !Array.isArray(body.contents) || body.contents.length === 0) {
      sendJson(res, 400, { error: "Request must include a valid contents array." });
      return;
    }
    // Strictly whitelist forwarded fields so arbitrary keys cannot be injected
    geminiPayload = { contents: body.contents };
    if (body.generationConfig && typeof body.generationConfig === "object") {
      geminiPayload.generationConfig = body.generationConfig;
    }
    if (body.systemInstruction && typeof body.systemInstruction === "object") {
      geminiPayload.systemInstruction = body.systemInstruction;
    }
    if (Array.isArray(body.safetySettings)) {
      geminiPayload.safetySettings = body.safetySettings;
    }
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model || "gemini-2.5-flash")}:generateContent`;

  try {
    const upstreamRes = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify(geminiPayload)
    });

    const data = await upstreamRes.json().catch(() => null);

    if (!upstreamRes.ok) {
      // Never forward upstream headers or raw secrets
      sendJson(res, upstreamRes.status >= 500 ? 502 : upstreamRes.status, {
        error: "Upstream AI request failed.",
        status: upstreamRes.status
      });
      return;
    }

    if (isTranscribeMode) {
      const transcript = (
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || "")
          .join(" ") || ""
      ).trim();
      sendJson(res, 200, { transcript });
      return;
    }

    sendJson(res, 200, data);
  } catch {
    sendJson(res, 502, { error: "Unable to reach AI service." });
  }
};
