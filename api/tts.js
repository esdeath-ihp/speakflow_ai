/**
 * SpeakFlow AI — Secure Server-Side AI Voice (TTS) Proxy
 * Uses official Gemini 2.5 Flash TTS via server-side GEMINI_API_KEY (.env).
 * Returns standard audio/wav so HTML5 <audio> works reliably on iOS Safari,
 * Chrome on iOS, Android, and Desktop PCs without WebKit speechSynthesis bugs.
 */

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_REQUESTS = 50;
const MAX_TTS_CHARS = 650;
const ipBuckets = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  let bucket = ipBuckets.get(ip);
  if (!bucket || now - bucket.start > RATE_WINDOW_MS) {
    bucket = { start: now, count: 0 };
    ipBuckets.set(ip, bucket);
  }
  bucket.count += 1;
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

function pcmToWavBuffer(pcmBuffer, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // Linear PCM
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

function parseSampleRateFromMime(mimeType) {
  const m = String(mimeType || "").match(/rate=(\d+)/i);
  const parsed = m ? parseInt(m[1], 10) : 24000;
  return parsed >= 8000 && parsed <= 48000 ? parsed : 24000;
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body);

  return new Promise((resolve, reject) => {
    let raw = "";
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 16 * 1024) {
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

module.exports = async function ttsHandler(req, res) {
  const method = (req.method || "GET").toUpperCase();
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const ttsModel = (process.env.GEMINI_TTS_MODEL || "gemini-2.5-flash-preview-tts").trim().replace(/[^a-zA-Z0-9._-]/g, "");
  const voiceName = (process.env.GEMINI_TTS_VOICE || "Aoede").trim().replace(/[^a-zA-Z0-9_-]/g, "");

  if (method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("Allow", "GET, POST, OPTIONS");
    res.end();
    return;
  }

  if (method === "GET") {
    sendJson(res, 200, {
      ok: true,
      ttsAvailable: Boolean(apiKey),
      voice: voiceName || "Aoede"
    });
    return;
  }

  if (method !== "POST") {
    res.setHeader("Allow", "GET, POST, OPTIONS");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  if (isRateLimited(getClientIp(req))) {
    sendJson(res, 429, { error: "Too many voice requests. Please wait a moment." });
    return;
  }

  if (!apiKey) {
    sendJson(res, 503, { error: "Server TTS not configured (add GEMINI_API_KEY in .env).", ttsAvailable: false });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { error: err.message || "Invalid request" });
    return;
  }

  const rawText = typeof body?.text === "string" ? body.text.trim() : "";
  if (!rawText) {
    sendJson(res, 400, { error: "Missing text to synthesize." });
    return;
  }
  const text = rawText.slice(0, MAX_TTS_CHARS);

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(ttsModel || "gemini-2.5-flash-preview-tts")}:generateContent`;

  const payload = {
    contents: [
      {
        parts: [
          {
            text: `Speak the following English coaching line warmly, clearly, and naturally at a comfortable pace:\n${text}`
          }
        ]
      }
    ],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: voiceName || "Aoede"
          }
        }
      }
    }
  };

  try {
    const upstreamRes = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify(payload)
    });

    const data = await upstreamRes.json().catch(() => null);
    if (!upstreamRes.ok) {
      sendJson(res, upstreamRes.status >= 500 ? 502 : upstreamRes.status, {
        error: "Upstream TTS synthesis failed."
      });
      return;
    }

    const parts = data?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find((p) => p?.inlineData?.data);
    if (!audioPart) {
      sendJson(res, 502, { error: "No audio returned by TTS model." });
      return;
    }

    const mime = String(audioPart.inlineData.mimeType || "audio/L16;codec=pcm;rate=24000");
    const rawBuf = Buffer.from(audioPart.inlineData.data, "base64");

    let outBuf = rawBuf;
    let outMime = mime;
    if (/audio\/(l16|pcm)/i.test(mime) || !/^audio\/(wav|mpeg|mp3|mp4|ogg)/i.test(mime)) {
      const sampleRate = parseSampleRateFromMime(mime);
      outBuf = pcmToWavBuffer(rawBuf, sampleRate, 1, 16);
      outMime = "audio/wav";
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", outMime);
    res.setHeader("Content-Length", String(outBuf.length));
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(outBuf);
  } catch {
    sendJson(res, 502, { error: "Unable to reach TTS service." });
  }
};
