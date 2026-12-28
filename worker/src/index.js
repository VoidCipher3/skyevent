// src/index.js — skyevent worker
// 只做兩件事：
//   1. POST /                 → 驗密碼 → 觸發 GitHub workflow_dispatch（含 180s throttle）
//   2. GET  /api/subtitle-proxy → 官方 CDN .vtt 字幕 CORS 代理
// 其他一律 404 / 405，不再回網站內容（記得同時移除 wrangler.toml 的 [assets]）。

const THROTTLE_SECONDS = 180;

const SUBTITLE_ALLOWED_HOSTS = new Set(["video.cdn.thatgamecompany.com"]);
const SUBTITLE_ALLOWED_EXTENSIONS = [".vtt"];
const SUBTITLE_MAX_REDIRECTS = 3;

// CORS 只比對 origin（scheme + host + port），不含 path：
// /skyevent/tw、/skyevent/cn … 送出的 Origin 都是 https://voidcipher3.github.io
// 本機測試時可暫時加 "http://localhost:xxxx"
const ALLOWED_ORIGINS = new Set(["https://voidcipher3.github.io"]);

// 回傳值：true = 允許；false = 瀏覽器來自白名單外的網站，直接拒絕
// 沒帶 Origin（curl、伺服器端）→ 放行；CORS 本來就只管得到瀏覽器
function originAllowed(request) {
  const origin = request.headers.get("Origin");
  return origin === null || ALLOWED_ORIGINS.has(origin);
}

function withCors(response, request) {
  const origin = request.headers.get("Origin");
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    response.headers.set("Access-Control-Allow-Origin", origin);
    response.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    response.headers.set("Access-Control-Allow-Headers", "Content-Type");
    response.headers.set("Access-Control-Max-Age", "86400");
  }
  // 回應內容會依 Origin 不同而不同，避免快取把 A 站的 header 發給 B 站
  response.headers.append("Vary", "Origin");
  return response;
}

function text(body, status, extraHeaders = {}) {
  return new Response(body, { status, headers: extraHeaders });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------- 字幕代理 ----------

// 每一個要真的發出去的 URL（含每次 redirect 的目標）都必須通過這個檢查
function isAllowedSubtitleUrl(u) {
  if (u.protocol !== "https:") return false;
  if (!SUBTITLE_ALLOWED_HOSTS.has(u.hostname)) return false;
  if (u.port !== "") return false;                    // 擋 :8443 之類的非預設 port
  if (u.username !== "" || u.password !== "") return false; // 擋 https://user:pass@host
  const lowerPath = u.pathname.toLowerCase();
  return SUBTITLE_ALLOWED_EXTENSIONS.some((ext) => lowerPath.endsWith(ext));
}

async function handleSubtitleProxy(request) {
  const target = new URL(request.url).searchParams.get("url");
  if (!target) return text("missing url parameter", 400);

  let current;
  try {
    current = new URL(target);
  } catch {
    return text("invalid url", 400);
  }
  current.hash = "";

  if (!isAllowedSubtitleUrl(current)) return text("url not allowed", 403);

  // redirect: "manual" → 自己跟轉址，每一跳都重新過白名單，
  // 避免 fetch 預設 follow 時被帶到白名單外的 host（SSRF / open proxy）
  for (let hop = 0; hop <= SUBTITLE_MAX_REDIRECTS; hop++) {
    let upstream;
    try {
      upstream = await fetch(current.toString(), {
        redirect: "manual",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; skyevent-subtitle-proxy/1.0)" },
        cf: { cacheTtl: 3600, cacheEverything: true },
      });
    } catch (e) {
      console.log("subtitle upstream fetch failed:", current.toString(), e?.message);
      return text("upstream fetch failed", 502);
    }

    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get("Location");
      if (!location) return text("upstream redirect without location", 502);

      let next;
      try {
        next = new URL(location, current); // 相對路徑以目前 URL 為基準解析
      } catch {
        return text("upstream redirect invalid", 502);
      }
      next.hash = "";

      if (!isAllowedSubtitleUrl(next)) {
        console.log("subtitle redirect blocked:", current.toString(), "->", next.toString());
        return text("upstream redirect not allowed", 502);
      }
      current = next;
      continue;
    }

    if (!upstream.ok) {
      // 統一回 502：直接沿用上游 status 遇到 304 這類 null-body status 會讓 new Response 丟例外
      console.log("subtitle upstream status:", upstream.status, current.toString());
      return text(`upstream returned ${upstream.status}`, 502);
    }

    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      },
    });
  }

  return text("too many redirects", 502);
}

// ---------- 刷新觸發 ----------

function timingSafeEqual(a, b) {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

async function triggerGithubWorkflow(env) {
  const now = Date.now();
  let last = null;
  try {
    last = await env?.REFRESH_KV?.get("last_trigger");
  } catch (e) {
    console.log("KV error:", e);
  }
  if (last && now - Number(last) < THROTTLE_SECONDS * 1e3) {
    const retry_after = Math.ceil((THROTTLE_SECONDS * 1e3 - (now - Number(last))) / 1e3);
    return { ok: false, error: "too_soon", retry_after, status: 429 };
  }

  const url = `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/actions/workflows/${env.GH_WORKFLOW_FILE}/dispatches`;
  let ghResp;
  try {
    ghResp = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "sky-worker",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: env.GH_REF || "main" }),
    });
  } catch (e) {
    return { ok: false, error: "github_network_error", status: 502 };
  }

  if (ghResp.status !== 204) {
    const detail = await ghResp.text().catch(() => "");
    return { ok: false, error: "github_dispatch_failed", detail, status: 502 };
  }

  try {
    await env?.REFRESH_KV?.put("last_trigger", String(now));
  } catch (e) {
    console.log("KV write error:", e);
  }
  return { ok: true, triggered_at: now, status: 200 };
}

async function handleRefresh(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }

  const password = String(body?.password || "");
  const expected = String(env?.REFRESH_PASSWORD || "");
  if (!timingSafeEqual(password, expected)) {
    console.log("wrong_password from", request.headers.get("CF-Connecting-IP"));
    return json({ ok: false, error: "wrong_password" }, 401);
  }

  const result = await triggerGithubWorkflow(env);
  if (!result.ok) {
    if (result.error === "too_soon") {
      return json({ ok: false, error: "too_soon", retry_after: result.retry_after }, 429);
    }
    return json({ ok: false, error: result.error, detail: result.detail }, result.status);
  }
  return json({ ok: true, triggered_at: result.triggered_at });
}

// ---------- 路由 ----------

async function route(request, env) {
  const { pathname } = new URL(request.url);
  console.log("REQ:", request.method, pathname, request.headers.get("Origin") || "-");

  const known = pathname === "/" || pathname === "/api/subtitle-proxy";
  if (!known) return text("not found", 404);

  // 白名單外的網站一律擋（含 preflight），避免別人的網頁讓訪客瀏覽器替他猜密碼／盜用字幕代理
  if (!originAllowed(request)) return text("origin not allowed", 403);

  if (request.method === "OPTIONS") return new Response(null, { status: 204 });

  if (pathname === "/api/subtitle-proxy") {
    if (request.method !== "GET") return text("method not allowed", 405, { Allow: "GET, OPTIONS" });
    return handleSubtitleProxy(request);
  }

  if (request.method !== "POST") return text("method not allowed", 405, { Allow: "POST, OPTIONS" });
  return handleRefresh(request, env);
}

export default {
  async fetch(request, env, ctx) {
    return withCors(await route(request, env), request);
  },

  // Cron Trigger：由 wrangler.toml 的 [triggers] 設定（例如每 30 分鐘），
  // 比 GitHub 自己的 schedule: cron 準時，跟手動刷新走同一套觸發邏輯。
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      triggerGithubWorkflow(env).then((result) => {
        console.log("cron trigger result:", JSON.stringify(result));
      })
    );
  },
};