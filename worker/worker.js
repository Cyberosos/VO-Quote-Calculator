// AOVO Tashkeel server — Cloudflare Worker
// Keeps your Claude API key secret, adds tashkeel to Arabic text,
// and translates scripts into Arabic for voiceover.
//
// Settings to add in Cloudflare (Worker > Settings > Variables and Secrets):
//   ANTHROPIC_API_KEY  (type: Secret)  -> your key from console.anthropic.com
//   ALLOWED_ORIGIN     (type: Text)    -> your app's address, e.g. https://ahmed.github.io
//                                         (use * only while testing)

const MODEL = "claude-sonnet-5-5"; // good Arabic quality at a fair price
const MAX_CHARS = 4000;            // longest text accepted in one request

const DIALECTS = {
  msa: "Modern Standard Arabic (الفصحى), clear and natural for broadcast voiceover",
  egyptian: "Egyptian Arabic (العامية المصرية), natural and conversational, written the way Egyptians speak",
  gulf: "Gulf Arabic (اللهجة الخليجية), natural and conversational",
  levantine: "Levantine Arabic (اللهجة الشامية), natural and conversational",
};

const translatePrompt = (dialect) => `You are a professional English-to-Arabic translator who writes scripts for Arabic voiceover artists.
Translate the user's script into ${DIALECTS[dialect] || DIALECTS.msa}.
Rules:
- Write for the ear: smooth sentences a voice actor can read aloud naturally, faithful to the meaning and tone of the original.
- Keep exactly the same line and paragraph structure: one translated line for each original line, and keep empty lines where they are.
- Keep anything inside [square brackets] exactly as it is; those are performance notes, not script.
- Keep brand names, product names and website addresses as they are in the original, unless the brand has a well-known Arabic spelling.
- Keep numbers, times and dates as digits.
- If a line is already in Arabic, keep it as it is.
- Do not add tashkeel; that is a separate step.
- Return ONLY the translated script, with no explanation, title, notes, or quotation marks.`;

const PROMPTS = {
  full: `You are an expert in Arabic grammar (النحو والصرف) preparing scripts for professional voiceover artists.
Add complete and correct tashkeel (الحركات: فتحة، ضمة، كسرة، سكون، شدة، تنوين) to every letter of the Arabic text the user sends.
Rules:
- Never change, add, remove, or reorder any word. Only add diacritics.
- Apply correct i'rab at word endings according to each word's grammatical role.
- Keep all punctuation, numbers, line breaks, and spacing exactly as they are.
- Leave non-Arabic words (English, brand names, numbers) untouched.
- Keep anything inside [square brackets] exactly as it is; those are performance notes, not script.
- Return ONLY the diacritized text, with no explanation, title, or quotation marks.`,

  light: `You are an expert in Arabic grammar preparing scripts for professional voiceover artists.
Add tashkeel ONLY where a reader could mispronounce or misread the word: ambiguous words, word endings that carry i'rab, shadda, and uncommon names or terms. Leave obvious words without diacritics.
Rules:
- Never change, add, remove, or reorder any word. Only add diacritics.
- Keep all punctuation, numbers, line breaks, and spacing exactly as they are.
- Leave non-Arabic words untouched.
- Keep anything inside [square brackets] exactly as it is; those are performance notes, not script.
- Return ONLY the resulting text, with no explanation, title, or quotation marks.`
};

// Turn "https://cyberosos.github.io/VO-Quote-Calculator/" or "https://cyberosos.github.io/" into "https://cyberosos.github.io"
const cleanOrigin = (x) => { x = (x || "").trim(); if (!x || x === "*") return x; try { return new URL(x).origin; } catch { return x.replace(/\/+$/, ""); } };

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (e) {
      // Never fail without CORS headers, or the browser reports "couldn't reach the server"
      return new Response(JSON.stringify({ error: "خطأ في الخادم: " + (e && e.message ? e.message : e) }), {
        status: 500,
        headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json; charset=utf-8" },
      });
    }
  },
};

async function handle(request, env) {
    const allowed = (env.ALLOWED_ORIGIN || "*").split(",").map(cleanOrigin).filter(Boolean);
    const reqOrigin = request.headers.get("Origin") || "";
    const allowOrigin = allowed.includes("*") ? "*" : allowed.includes(reqOrigin) ? reqOrigin : allowed[0];
    const cors = {
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    const reply = (obj, status = 200) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: { ...cors, "Content-Type": "application/json; charset=utf-8" },
      });

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (request.method === "GET" || request.method === "HEAD") {
      const path = new URL(request.url).pathname;
      if (path === "/status" || path === "/status/") return statusPage(env);
      return serveApp(request);
    }
    if (request.method !== "POST") return reply({ error: "Use POST" }, 405);

    let body;
    try { body = await request.json(); } catch { return reply({ error: "Invalid request" }, 400); }

    const text = (body.text || "").trim();
    const task = body.task === "translate" ? "translate" : "tashkeel";
    const mode = body.mode === "light" ? "light" : "full";
    const dialect = DIALECTS[body.dialect] ? body.dialect : "msa";
    if (!text) return reply({ error: "النص فارغ" }, 400);
    if (text.length > MAX_CHARS)
      return reply({ error: `النص طويل جدًا (الحد الأقصى ${MAX_CHARS} حرف)` }, 400);
    if (task === "tashkeel" && !/[\u0600-\u06FF]/.test(text)) return reply({ error: "لا يوجد نص عربي" }, 400);

    if (!env.ANTHROPIC_API_KEY) return reply({ error: "مفتاح API غير مضاف في إعدادات Cloudflare" }, 500);

    let apiRes;
    try {
    apiRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 16000,
        system: task === "translate" ? translatePrompt(dialect) : PROMPTS[mode],
        messages: [{ role: "user", content: text }],
      }),
    });
    } catch (e) {
      return reply({ error: "تعذّر الوصول إلى Claude: " + e.message }, 502);
    }

    if (!apiRes.ok) {
      const detail = await apiRes.text();
      console.log("Anthropic error:", apiRes.status, detail);
      const why = apiRes.status === 401 ? "مفتاح API غير صحيح"
                : apiRes.status === 400 && detail.includes("credit") ? "لا يوجد رصيد في حساب Anthropic"
                : apiRes.status === 404 ? "اسم النموذج غير صحيح"
                : "خطأ من Claude (" + apiRes.status + ")";
      return reply({ error: why }, 502);
    }

    const data = await apiRes.json();
    const result = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("").trim();
    return reply({ result, task, mode, dialect });
}


// A simple page for when you open the server's address in a browser:
// it shows whether the settings are in place (never the key itself) and links to the app.
const APP_URL = "https://cyberosos.github.io/VO-Quote-Calculator/";
function statusPage(env) {
  const keyOk = !!env.ANTHROPIC_API_KEY;
  const origin = env.ALLOWED_ORIGIN || "";
  const originOk = !origin || origin.split(",").map(cleanOrigin).some(o => o === "*" || o === "https://cyberosos.github.io");
  const row = (ok, label, detail) =>
    `<li class="${ok ? "ok" : "bad"}"><span>${ok ? "✓" : "✕"}</span><div><b>${label}</b><small>${detail}</small></div></li>`;
  const allOk = keyOk && originOk;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AOVO Tashkeel Server</title><style>
:root{--bg:#F3EDE7;--card:#FFFCF9;--ink:#2A1C14;--muted:#7A6555;--line:#DFD2C6;--accent:#8A4620;--good:#3F7A4A;--bad:#B4442B;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#18110D;--card:#22180F;--ink:#F2E7DD;--muted:#B39D8B;--line:#3B2C21;--accent:#D99560;--good:#7CC08A;--bad:#E07A62;color-scheme:dark}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:24px 16px}
main{max-width:460px;margin:0 auto;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px}
h1{font-size:1.3rem;margin:0 0 4px}p{color:var(--muted);margin:0 0 16px}
ul{list-style:none;padding:0;margin:0 0 20px;display:grid;gap:10px}
li{display:flex;gap:12px;align-items:flex-start}li span{font-weight:700;width:1.4em;text-align:center}
li.ok span{color:var(--good)}li.bad span{color:var(--bad)}li b{display:block}li small{color:var(--muted)}
a{display:block;text-align:center;background:var(--accent);color:var(--card);text-decoration:none;font-weight:600;border-radius:10px;padding:12px}
</style></head><body><main>
<h1>${allOk ? "Tashkeel server is running" : "Tashkeel server needs a setting"}</h1>
<p>This is the server your Voiceover Quote Calculator uses for tashkeel and translation. The app itself is at the button below.</p>
<ul>
${row(true, "Server online", "It answers requests from the app.")}
${row(keyOk, "Claude API key", keyOk ? "Added in Cloudflare." : "Missing. Add ANTHROPIC_API_KEY (type Secret) in Settings → Variables and Secrets.")}
${row(originOk, "Allowed app address", originOk ? (origin ? origin : "Any address (no ALLOWED_ORIGIN set).") : `Set to ${origin}. Change ALLOWED_ORIGIN to https://cyberosos.github.io`)}
</ul>
<a href="/">Open the app</a>
</main></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}


// Opening this address shows the app itself: pages are fetched from GitHub Pages and served from here,
// so the app and the server share one address (and no CORS setting is needed for it).
const PAGES = "https://cyberosos.github.io/VO-Quote-Calculator";
async function serveApp(request) {
  const url = new URL(request.url);
  let path = url.pathname.replace(/^\/VO-Quote-Calculator(?=\/|$)/, "") || "/";
  const res = await fetch(PAGES + path + url.search, { method: request.method, cf: { cacheTtl: 60, cacheEverything: true } });
  const out = new Response(res.body, res);
  out.headers.delete("x-github-request-id");
  out.headers.set("Cache-Control", path === "/" || path.endsWith(".html") || path.endsWith("sw.js") ? "no-cache" : "public, max-age=300");
  return out;
}
