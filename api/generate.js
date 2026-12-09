// Vercel serverless function: POST /api/generate
//
// The console's front-end calls this endpoint for every AI section. It POSTs
// { prompt, max_tokens } and expects back the Anthropic Messages API response
// shape ({ content: [{ type: "text", text: "..." }], ... }). This function is a
// thin, secure proxy to Anthropic: it keeps the real API key on the server (an
// environment variable Vercel injects at runtime) instead of ever shipping it
// to the browser.
//
// Setup (unchanged):
//   1. ANTHROPIC_API_KEY in Vercel -> Project Settings -> Environment Variables.
//   2. This file lives at api/generate.js alongside index.html.
//
// Optional environment variables:
//   ANTHROPIC_MODEL    pin a different Claude model than the default below.
//   TEAM_ACCESS_CODE   when set, any request that turns on web search must send
//                      a matching "x-team-code" header. Web search costs extra,
//                      and this keeps a stranger who finds the site address from
//                      running it on your account. Leave it unset to skip the
//                      check (not recommended once web search is on).
//
// NEW: web search. When the request body includes { web_search: true }, this
// function gives Claude Anthropic's web search tool and returns a normal
// response plus a "sources" list. Requests without that flag behave exactly as
// they always have, so the Broadcast, Digital and Proposal sections are
// unaffected.

const DEFAULT_MODEL = "claude-sonnet-4-5-20250929";

const MAX_TOKENS_CAP = 8000;     // never let a request ask for more than this
const MAX_SEARCHES_CAP = 8;      // upper limit on searches per request
const DEFAULT_SEARCHES = 6;
const MAX_CONTINUATIONS = 3;     // Anthropic may pause a long search turn; resume it a few times

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed. POST only." });
    return;
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    res.status(500).json({
      error:
        "Server is missing ANTHROPIC_API_KEY. Add it in Vercel -> Project Settings -> Environment Variables, then redeploy.",
    });
    return;
  }

  let body = req.body;
  // Vercel usually parses JSON bodies automatically, but guard in case it
  // arrives as a raw string (e.g. a different runtime/config).
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch (e) {
      res.status(400).json({ error: "Invalid JSON body." });
      return;
    }
  }

  const prompt = body && body.prompt;
  const maxTokens = Math.min(Number(body && body.max_tokens) || 1000, MAX_TOKENS_CAP);
  const wantsSearch = !!(body && body.web_search === true);

  if (!prompt || typeof prompt !== "string") {
    res.status(400).json({ error: "Missing required field: prompt (string)." });
    return;
  }

  if (wantsSearch) {
    const required = process.env.TEAM_ACCESS_CODE;
    if (required && req.headers["x-team-code"] !== required) {
      res.status(401).json({ error: "Team access code is missing or incorrect." });
      return;
    }
  }

  const model = process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;

  async function callAnthropic(messages) {
    const payload = { model, max_tokens: maxTokens, messages };
    if (wantsSearch) {
      payload.tools = [
        {
          type: "web_search_20250305",
          name: "web_search",
          max_uses: Math.min(Number(body.max_searches) || DEFAULT_SEARCHES, MAX_SEARCHES_CAP),
          user_location: { type: "approximate", country: "US" },
        },
      ];
    }
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(payload),
    });
    const data = await r.json();
    return { ok: r.ok, status: r.status, data };
  }

  function fail(out) {
    // Surface Anthropic's own error message (bad key, rate limit, web search
    // not enabled, invalid model) rather than a bare status code.
    const message = (out.data && out.data.error && out.data.error.message) || "Unknown error from Anthropic API.";
    res.status(out.status).json({ error: message });
  }

  try {
    // ---- Ordinary request: pass the Anthropic response straight through. ----
    if (!wantsSearch) {
      const out = await callAnthropic([{ role: "user", content: prompt }]);
      if (!out.ok) return fail(out);
      res.status(200).json(out.data);
      return;
    }

    // ---- Web search request ----
    // A search turn can pause ("pause_turn") before it is finished. When that
    // happens, hand the work so far back to Anthropic and let it continue.
    const first = { role: "user", content: prompt };
    let blocks = [];
    let last = null;
    for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
      const messages = blocks.length ? [first, { role: "assistant", content: blocks }] : [first];
      const out = await callAnthropic(messages);
      if (!out.ok) return fail(out);
      last = out.data;
      blocks = blocks.concat(last.content || []);
      if (last.stop_reason !== "pause_turn") break;
    }

    // The answer is the text that comes AFTER the last search result. Anything
    // before it is the model narrating its searches, which we drop.
    let lastResultIdx = -1;
    blocks.forEach((b, idx) => {
      if (b.type === "web_search_tool_result") lastResultIdx = idx;
    });
    const answer = blocks
      .slice(lastResultIdx + 1)
      .filter((b) => b.type === "text")
      .map((b) => b.text || "")
      .join("");

    // Every page the search returned, de-duplicated, so the console can show
    // sources and only link addresses that were really found.
    const seen = new Set();
    const sources = [];
    const addSource = (url, title) => {
      if (url && !seen.has(url)) {
        seen.add(url);
        sources.push({ url, title: title || url });
      }
    };
    blocks.forEach((b) => {
      if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
        b.content.forEach((item) => addSource(item.url, item.title));
      }
      if (b.type === "text" && Array.isArray(b.citations)) {
        b.citations.forEach((c) => addSource(c.url, c.title));
      }
    });
    const searches = blocks.filter((b) => b.type === "server_tool_use").length;

    res.status(200).json({
      content: [{ type: "text", text: answer }],
      sources,
      searches,
      stop_reason: last && last.stop_reason,
    });
  } catch (err) {
    res.status(502).json({ error: "Could not reach Anthropic API: " + (err.message || String(err)) });
  }
};
