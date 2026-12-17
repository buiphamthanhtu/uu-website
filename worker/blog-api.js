// Cloudflare Worker cho Portal blog ÚÙ — dán nguyên file này vào Worker "uu-blog-api".
//
// Worker là lớp gác cổng duy nhất giữa portal và GitHub:
//   1. Nhận Google access token từ portal, hỏi Google xem token có đúng là của
//      ứng dụng mình (aud = GOOGLE_CLIENT_ID) và email có nằm trong ALLOWED_EMAILS không.
//   2. Chỉ cho đọc/ghi đúng hai chỗ: posts/<slug>.md và assets/uploads/<tên-ảnh>.
//      Bài nháp (front matter `draft: true`) KHÔNG ghi vào GitHub (repo công khai) mà lưu trong
//      bảng `drafts` của D1. Chỉ khi đăng bài mới ghi file vào repo; gỡ bài về nháp thì xoá file khỏi repo.
//   3. Ghi bằng GITHUB_TOKEN (fine-grained, chỉ repo uu-website, quyền Contents) —
//      token này chỉ nằm trong Worker, trình duyệt không bao giờ thấy.
//
// Biến môi trường (Settings → Variables and Secrets):
//   GOOGLE_CLIENT_ID   Client ID của OAuth client Google (không bí mật)
//   ALLOWED_EMAILS     email được viết bài, cách nhau dấu phẩy: ban@example.com,dongnghiep@example.com
//   ALLOWED_ORIGINS    nơi đặt portal: https://uucreative.co
//   REPO               buiphamthanhtu/uu-website
//   BRANCH             main (bỏ trống cũng được)
//   GITHUB_TOKEN       (Secret) fine-grained token: chỉ repo uu-website, Contents = Read and write
//   STATS_READ_KEY     (Secret, không bắt buộc) khoá chỉ đọc số liệu cho dashboard: GET /export/stats
//
// Binding (Settings → Bindings):
//   STATS_DB           D1 database "uu-stats" — bộ đếm lượt xem và bản nháp. Bảng tự tạo ở lần dùng đầu.
//
// Đếm lượt xem (POST /hit, không cần đăng nhập): trình duyệt gửi trang + nguồn, Worker chỉ cộng 1
// vào ô (ngày, loại, khu vực, trang, nguồn). Không lưu IP, user-agent hay cookie.

const PATH_RULES = [
  /^posts\/[a-z0-9-]+\.md$/,
  /^assets\/uploads\/[a-z0-9-]+\.(png|jpe?g|webp|gif)$/,
];
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
// Commit qua Portal đứng tên chủ repo với email ẩn của GitHub, không lộ email người viết trong repo công khai.
const COMMITTER = { name: "Tú Bùi", email: "76416816+buiphamthanhtu@users.noreply.github.com" };
const D1_SHA = "d1:"; // sha giả cho bài nháp nằm trong D1
const tokenCache = new Map(); // access token -> { email, exp }

export default {
  async fetch(request, env) {
    // Xuất số liệu cho dashboard (gọi từ máy, không qua trình duyệt): chỉ đọc, cần khoá STATS_READ_KEY
    if (new URL(request.url).pathname === "/export/stats") return exportStats(request, env);

    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!cors["Access-Control-Allow-Origin"]) return json({ error: "Nguồn gọi không được phép" }, 403, cors);

    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/hit") {
      try { await recordHit(request, env); } catch (e) {}
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      const user = await authenticate(request, env);
      const route = `${request.method} ${url.pathname}`;

      if (route === "GET /me") return json({ email: user.email }, 200, cors);

      if (route === "GET /stats") {
        if (!env.STATS_DB) throw httpError(503, "Worker chưa nối kho D1 STATS_DB");
        const day = /^\d{4}-\d{2}-\d{2}$/;
        const from = url.searchParams.get("from"), to = url.searchParams.get("to");
        if (!day.test(from || "") || !day.test(to || "")) throw httpError(400, "Thiếu khoảng ngày");
        await ensureStatsTable(env);
        const { results } = await env.STATS_DB.prepare(
          "SELECT day, kind, area, page, src, n FROM stats WHERE day BETWEEN ? AND ? ORDER BY day").bind(from, to).all();
        return json({ rows: results, today: vnDay() }, 200, cors);
      }

      if (route === "GET /posts") {
        // Một truy vấn GraphQL lấy cả thư mục posts/ — không vướng giới hạn 50 lượt gọi/request của Workers
        const [owner, name] = String(env.REPO).split("/");
        const data = await githubGraphql(env, `query($owner:String!,$name:String!,$expr:String!){
          repository(owner:$owner,name:$name){ object(expression:$expr){ ... on Tree { entries { name type oid object { ... on Blob { text } } } } } } }`,
          { owner, name, expr: `${branch(env)}:posts` });
        const entries = data.repository?.object?.entries || [];
        const posts = entries
          .filter((e) => e.type === "blob" && e.name.endsWith(".md"))
          .map((e) => ({ path: `posts/${e.name}`, sha: e.oid, content: e.object?.text ?? "" }));
        const drafts = await listDrafts(env);
        const draftPaths = new Set(drafts.map((d) => d.path));
        return json({ posts: [...posts.filter((p) => !draftPaths.has(p.path)), ...drafts] }, 200, cors);
      }

      if (route === "PUT /file") {
        const body = await request.json();
        const path = checkPath(body.path);
        const isText = path.endsWith(".md");
        const sha = body.sha && !String(body.sha).startsWith(D1_SHA) ? String(body.sha) : "";
        if (isText && isDraft(body.content)) {
          // Lưu nháp vào D1; nếu bài đang nằm trên repo (gỡ bài về nháp) thì xoá file khỏi repo
          const saved = await saveDraft(env, path, String(body.content ?? ""), user.email);
          if (sha) await github(env, `contents/${path}`, { method: "DELETE",
            body: JSON.stringify({ message: `Gỡ ${path} về nháp (qua Portal)`, sha, branch: branch(env), committer: COMMITTER }) });
          return json({ path, sha: saved }, 200, cors);
        }
        const b64 = isText ? encodeBase64Utf8(String(body.content ?? "")) : String(body.base64 ?? "");
        if (!isText && b64.length * 0.75 > MAX_UPLOAD_BYTES) throw httpError(413, "Ảnh quá 4 MB");
        const payload = {
          message: `${String(body.message || "Cập nhật " + path).slice(0, 200)} (qua Portal)`,
          content: b64,
          branch: branch(env),
          committer: COMMITTER,
          ...(sha ? { sha } : {}),
        };
        const res = await github(env, `contents/${path}`, { method: "PUT", body: JSON.stringify(payload) });
        if (isText) await deleteDraft(env, path); // đăng xong thì bỏ bản nháp
        return json({ path, sha: res.content.sha }, 200, cors);
      }

      if (route === "DELETE /file") {
        const body = await request.json();
        const path = checkPath(body.path);
        if (!path.startsWith("posts/")) throw httpError(400, "Chỉ xoá được bài viết");
        await deleteDraft(env, path);
        if (body.sha && !String(body.sha).startsWith(D1_SHA)) {
          await github(env, `contents/${path}`, {
            method: "DELETE",
            body: JSON.stringify({ message: `Xoá ${path} (qua Portal)`, sha: body.sha, branch: branch(env), committer: COMMITTER }),
          });
        }
        return json({ ok: true }, 200, cors);
      }

      return json({ error: "Không có đường dẫn này" }, 404, cors);
    } catch (err) {
      const status = err.status || 500;
      return json({ error: status === 500 ? "Lỗi máy chủ, thử lại sau" : err.message }, status, cors);
    }
  },
};

async function authenticate(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) throw httpError(401, "Chưa đăng nhập");

  const cached = tokenCache.get(token);
  if (cached && cached.exp > Date.now()) return cached;

  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`);
  if (!res.ok) throw httpError(401, "Phiên đăng nhập đã hết, đăng nhập lại nhé");
  const info = await res.json();
  if (info.aud !== env.GOOGLE_CLIENT_ID) throw httpError(401, "Token không thuộc portal này");
  if (info.email_verified !== "true" && info.email_verified !== true) throw httpError(403, "Email Google chưa xác minh");

  const email = String(info.email || "").toLowerCase();
  const allowed = String(env.ALLOWED_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(email)) throw httpError(403, `${email} chưa được cấp quyền viết bài`);

  const user = { email, exp: Date.now() + Math.min(Number(info.expires_in || 300), 300) * 1000 };
  tokenCache.set(token, user);
  return user;
}

async function github(env, endpoint, init = {}) {
  const res = await fetch(`https://api.github.com/repos/${env.REPO}/${endpoint}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "uu-blog-portal",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (res.status === 409 || res.status === 422) throw httpError(409, "Bài vừa được sửa ở nơi khác. Tải lại trang rồi sửa tiếp nhé");
  if (res.status === 404) throw httpError(404, "Không tìm thấy file trên GitHub");
  if (!res.ok) throw httpError(502, `GitHub báo lỗi ${res.status}`);
  return res.json();
}

async function githubGraphql(env, query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, "User-Agent": "uu-blog-portal", "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.errors) throw httpError(502, "GitHub báo lỗi khi đọc danh sách bài");
  return body.data;
}

function checkPath(path) {
  const p = String(path || "");
  if (!PATH_RULES.some((re) => re.test(p))) throw httpError(400, "Đường dẫn không hợp lệ");
  return p;
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const headers = { "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type", Vary: "Origin" };
  if (allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

const branch = (env) => env.BRANCH || "main";
const httpError = (status, message) => Object.assign(new Error(message), { status });
const json = (data, status, headers) => new Response(JSON.stringify(data), { status, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });

function encodeBase64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// =====================================================================
// Bản nháp — lưu trong D1, không bao giờ lên repo công khai
// =====================================================================
let draftsReady = false;

function isDraft(content) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(content || ""));
  return !!fm && /^draft:\s*true\s*$/m.test(fm[1]);
}

async function ensureDraftsTable(env) {
  if (!env.STATS_DB) throw httpError(503, "Worker chưa nối kho D1 STATS_DB nên chưa lưu nháp được");
  if (draftsReady) return;
  await env.STATS_DB.prepare(`CREATE TABLE IF NOT EXISTS drafts (
    path TEXT PRIMARY KEY, content TEXT NOT NULL, updated INTEGER NOT NULL, email TEXT NOT NULL DEFAULT '')`).run();
  draftsReady = true;
}

async function listDrafts(env) {
  if (!env.STATS_DB) return [];
  await ensureDraftsTable(env);
  const { results } = await env.STATS_DB.prepare("SELECT path, content, updated FROM drafts").all();
  return results.map((r) => ({ path: r.path, sha: D1_SHA + r.updated, content: r.content }));
}

async function saveDraft(env, path, content, email) {
  if (content.length > 500000) throw httpError(413, "Bài nháp quá dài");
  await ensureDraftsTable(env);
  const updated = Date.now();
  await env.STATS_DB.prepare(
    "INSERT INTO drafts (path, content, updated, email) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT (path) DO UPDATE SET content = excluded.content, updated = excluded.updated, email = excluded.email")
    .bind(path, content, updated, email).run();
  return D1_SHA + updated;
}

async function deleteDraft(env, path) {
  if (!env.STATS_DB) return;
  await ensureDraftsTable(env);
  await env.STATS_DB.prepare("DELETE FROM drafts WHERE path = ?").bind(path).run();
}

// =====================================================================
// Đếm lượt xem
// =====================================================================
const BOT_RE = /bot|crawl|spider|slurp|preview|facebookexternalhit|headless|lighthouse|pingdom|monitor|chatgpt-user|claude-user|perplexity-user|google-inspectiontool|meta-external|bytespider|ccbot/i;
// Lượt của bot không cộng vào lượt xem mà ghi riêng (kind "bot"): page = tên bot, src = nhóm bot
const BOTS = [
  [/GPTBot|OAI-SearchBot|ChatGPT-User/i, "OpenAI (ChatGPT)", "AI"], [/ClaudeBot|Claude-User|Claude-SearchBot|anthropic/i, "Anthropic (Claude)", "AI"],
  [/PerplexityBot|Perplexity-User/i, "Perplexity", "AI"], [/meta-external/i, "Meta AI", "AI"], [/Bytespider/i, "ByteDance", "AI"],
  [/CCBot/i, "Common Crawl", "AI"], [/Amazonbot/i, "Amazon", "AI"], [/Google-InspectionTool|Googlebot|GoogleOther/i, "Googlebot", "Tìm kiếm"],
  [/bingbot/i, "Bingbot", "Tìm kiếm"], [/Applebot/i, "Applebot", "Tìm kiếm"], [/DuckDuckBot/i, "DuckDuckBot", "Tìm kiếm"],
  [/YandexBot/i, "YandexBot", "Tìm kiếm"], [/coccocbot/i, "Cốc Cốc", "Tìm kiếm"], [/facebookexternalhit/i, "Facebook", "Xem trước link"],
  [/LinkedInBot/i, "LinkedIn", "Xem trước link"], [/Twitterbot/i, "X", "Xem trước link"], [/Slackbot/i, "Slack", "Xem trước link"],
  [/Discordbot/i, "Discord", "Xem trước link"], [/TelegramBot/i, "Telegram", "Xem trước link"], [/Zalo/i, "Zalo", "Xem trước link"],
  [/lighthouse|PageSpeed/i, "Lighthouse", "Kiểm tra tốc độ"], [/HeadlessChrome|headless/i, "Trình duyệt tự động", "Tự động"],
];
function botOf(ua, automated) {
  for (const [re, name, group] of BOTS) if (re.test(ua)) return [name, group];
  return automated ? ["Trình duyệt tự động", "Tự động"] : ["Bot khác", "Khác"];
}
let statsReady = false;

async function ensureStatsTable(env) {
  if (statsReady) return;
  await env.STATS_DB.prepare(`CREATE TABLE IF NOT EXISTS stats (
    day TEXT NOT NULL, kind TEXT NOT NULL, area TEXT NOT NULL, page TEXT NOT NULL, src TEXT NOT NULL DEFAULT '',
    n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind, area, page, src))`).run();
  statsReady = true;
}

// Ngày theo giờ Việt Nam (UTC+7)
const vnDay = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);

// GET /export/stats?from=YYYY-MM-DD&to=YYYY-MM-DD, header "Authorization: Bearer <STATS_READ_KEY>".
// Chỉ đọc bảng stats; thiếu khoá trên Worker thì route coi như không có.
async function exportStats(request, env) {
  const key = env.STATS_READ_KEY || "";
  const sent = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (request.method !== "GET" || key.length < 24 || !(await sameSecret(sent, key))) return json({ error: "Không có quyền" }, 401, {});
  if (!env.STATS_DB) return json({ error: "Worker chưa nối kho D1 STATS_DB" }, 503, {});
  const url = new URL(request.url), day = /^\d{4}-\d{2}-\d{2}$/;
  const to = url.searchParams.get("to") || vnDay();
  const from = url.searchParams.get("from") || new Date(Date.parse(to) - 179 * 864e5).toISOString().slice(0, 10);
  if (!day.test(from) || !day.test(to)) return json({ error: "Khoảng ngày sai" }, 400, {});
  await ensureStatsTable(env);
  const { results } = await env.STATS_DB.prepare(
    "SELECT day, kind, area, page, src, n FROM stats WHERE day BETWEEN ? AND ? ORDER BY day").bind(from, to).all();
  return json({ rows: results, from, to, today: vnDay() }, 200, { "Cache-Control": "no-store" });
}

// So khoá theo thời gian không đổi (băm cả hai rồi so từng byte)
async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest("SHA-256", enc.encode(v))));
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < p.length; i++) d |= p[i] ^ q[i];
  return d === 0;
}

async function recordHit(request, env) {
  if (!env.STATS_DB) return;
  const text = await request.text();
  if (text.length > 2000) return;
  const b = JSON.parse(text);
  const ua = request.headers.get("User-Agent") || "";
  const isBot = BOT_RE.test(ua) || b.w === 1;
  if (isBot && (b.k === "c" || b.i)) return; // bot: chỉ đếm trang đầu, bỏ lượt bấm và chuyển trang trong Storybook
  const kind = isBot ? "bot" : b.k === "c" ? "click" : "view";
  const path = String(b.p || "/").slice(0, 300);
  let area, page;
  if (path.startsWith("/uu-ds")) {
    area = "story";
    page = String(b.sb || "").replace(/^\//, "").slice(0, 200) || "(trang đầu)";
  } else if (/^\/(en\/)?design-system/.test(path)) {
    area = "landing"; page = path.startsWith("/en/") ? "/en/design-system/" : "/design-system/";
  } else {
    area = "site"; page = path.replace(/index\.html$/, "") || "/";
  }
  let src = "";
  if (kind === "bot") {
    [page, src] = botOf(ua, b.w === 1);
  } else if (kind === "click") {
    page = String(b.l || "").trim().slice(0, 80);
    if (!page) return;
  } else {
    src = b.i ? "~" : sourceOf(String(b.u || ""), String(b.r || ""));
  }
  await ensureStatsTable(env);
  await env.STATS_DB.prepare(
    "INSERT INTO stats (day, kind, area, page, src, n) VALUES (?, ?, ?, ?, ?, 1) " +
    "ON CONFLICT (day, kind, area, page, src) DO UPDATE SET n = n + 1").bind(vnDay(), kind, area, page, src).run();
}

const UTM_NAMES = { zalo: "Zalo", facebook: "Facebook", fb: "Facebook", linkedin: "LinkedIn", threads: "Threads", email: "Email",
                    google: "Google", github: "GitHub", x: "X", twitter: "X", tiktok: "TikTok", youtube: "YouTube",
                    chatgpt: "ChatGPT", "chatgpt.com": "ChatGPT", openai: "ChatGPT", perplexity: "Perplexity", "perplexity.ai": "Perplexity",
                    claude: "Claude", "claude.ai": "Claude", gemini: "Gemini", copilot: "Copilot", deepseek: "DeepSeek", grok: "Grok" };
// Nguồn là trợ lý AI: dashboard gom các tên này thành "Từ AI"
const HOSTS = [[/^(gemini|bard)\.google\.com$/, "Gemini"], [/(^|\.)google\./, "Google"], [/(^|\.)bing\.com$/, "Bing"], [/(^|\.)duckduckgo\.com$/, "DuckDuckGo"],
               [/(^|\.)coccoc\.com$/, "Cốc Cốc"], [/(^|\.)(facebook\.com|fb\.com|fb\.me)$/, "Facebook"],
               [/(^|\.)(linkedin\.com|lnkd\.in)$/, "LinkedIn"], [/(^|\.)zalo\.(me|vn)$/, "Zalo"],
               [/(^|\.)threads\.(net|com)$/, "Threads"], [/(^|\.)github\.com$/, "GitHub"], [/(^|\.)(x\.com|twitter\.com|t\.co)$/, "X"],
               [/(^|\.)(chatgpt\.com|openai\.com)$/, "ChatGPT"], [/(^|\.)perplexity\.ai$/, "Perplexity"], [/(^|\.)claude\.ai$/, "Claude"],
               [/(^|\.)copilot\.(microsoft\.com|com)$/, "Copilot"], [/(^|\.)deepseek\.com$/, "DeepSeek"], [/(^|\.)grok\.com$/, "Grok"],
               [/^chat\.mistral\.ai$/, "Mistral"], [/(^|\.)meta\.ai$/, "Meta AI"], [/(^|\.)poe\.com$/, "Poe"], [/(^|\.)you\.com$/, "You.com"],
               [/(^|\.)youtube\.com$/, "YouTube"], [/(^|\.)tiktok\.com$/, "TikTok"], [/(^|\.)behance\.net$/, "Behance"],
               [/(^|\.)dribbble\.com$/, "Dribbble"], [/(^|\.)figma\.com$/, "Figma"]];

function sourceOf(utm, referrer) {
  const u = utm.trim().toLowerCase().slice(0, 40);
  if (u) return UTM_NAMES[u] || u;
  if (!referrer) return "Không rõ nguồn";
  let ref;
  try { ref = new URL(referrer); } catch { return "Không rõ nguồn"; }
  const host = ref.hostname.replace(/^www\./, "");
  if (host === "uucreative.co") {
    if (/^\/(en\/)?design-system/.test(ref.pathname)) return "Từ landing UU DS";
    if (ref.pathname.startsWith("/uu-ds")) return "Từ Storybook";
    return "Từ trang chủ & blog";
  }
  for (const [re, name] of HOSTS) if (re.test(host)) return name;
  return host.slice(0, 60);
}

