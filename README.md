# SpeakFlow AI — Impromptu Speaking Studio

Cross-platform English impromptu speaking studio for **PC, iOS, and Android** with Aria AI voice coaching, live speech-to-text, 60/120fps GPU-accelerated UI, and a secure server-side Gemini proxy.

## Secure API Key Setup (`.env`)

Your Gemini API key is kept strictly server-side and is never exposed in `index.html`, browser JavaScript, or `localStorage`.

### Local Development
1. Copy `.env.example` to `.env` (already ignored by `.gitignore`):
   ```bash
   cp .env.example .env
   ```
2. Add your real key inside `.env`:
   ```env
   GEMINI_API_KEY=your_real_gemini_api_key
   GEMINI_MODEL=gemini-2.5-flash
   PORT=3000
   ```
3. Start the server (Node.js 18+, zero npm dependencies required):
   ```bash
   npm start
   ```

### Deploying on Vercel
1. Push the repository to GitHub (`.env` is automatically ignored by `.gitignore`).
2. In your Vercel project dashboard, go to **Settings → Environment Variables** and add:
   - `GEMINI_API_KEY` = your Gemini API key
   - `GEMINI_MODEL` = `gemini-2.5-flash` (optional)
3. Redeploy. All requests from the app go securely through `/api/gemini`.