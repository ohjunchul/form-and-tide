#!/usr/bin/env node
/**
 * fetch-rss.mjs — FORM & TIDE 「Daily Wire」 수집기
 *
 * 유료 API 키 없이 공개 RSS/Atom 피드만 읽어 `data/insights.json` 을 갱신한다.
 * - Node 20+ 내장 fetch 사용 (추가 의존성 0개, 유지비 0원)
 * - 기사 전문은 저장하지 않는다: 제목 · 발행일 · 매체명 · 짧은 발췌(≤ 180자) · 원문 URL · 카테고리만 보관
 * - GitHub Actions(.github/workflows/rss-daily-wire.yml)에서 매일 05:00 KST 자동 실행
 *
 * 사용법:
 *   node scripts/fetch-rss.mjs
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_FILE = resolve(__dirname, "../data/insights.json");

const UA =
  "Mozilla/5.0 (compatible; FORMANDTIDEWire/1.0; +https://ohjunchul.github.io/form-and-tide/)";
const FETCH_TIMEOUT_MS = 25_000;
const TOTAL_LIMIT = 24;
const EXCERPT_LIMIT = 180;

/** 공개 피드 목록 — 건축 매체 중심 5개 */
const FEEDS = [
  { id: "archdaily", name: "ArchDaily", url: "https://www.archdaily.com/rss", perFeed: 8 },
  { id: "dezeen", name: "Dezeen", url: "https://www.dezeen.com/feed/", perFeed: 8 },
  { id: "designboom", name: "designboom", url: "https://www.designboom.com/feed/", perFeed: 8 },
  { id: "aecmag", name: "AEC Magazine", url: "https://aecmag.com/feed/", perFeed: 8 },
  { id: "rhino", name: "Rhino Blog", url: "https://blog.rhino3d.com/feeds/posts/default", perFeed: 8 },
];

/**
 * 카테고리 자동 매핑 — 위에서부터 먼저 걸리는 규칙 하나를 쓴다.
 * COMPETITION / MATERIAL / TIDE / ESSAY
 */
const CATEGORY_RULES = [
  {
    category: "COMPETITION",
    re: /\b(?:competitions?|contests?|open call|shortlist(?:ed)?|finalists?|winners?|winning|awards?|prizes?|biennale|triennale|pavilions?|exhibitions?|festivals?|commended|honou?rable mention)\b/i,
  },
  {
    category: "TIDE",
    re: /\b(?:tides?|tidal|coasts?|coastal|shoreline|shores?|seaside|waterfronts?|oceans?|sea level|waves?|beach(?:es)?|harbou?rs?|ports?|marinas?|bays?|islands?|erosion|floods?|flooding|rivers?|wetlands?|marine|mangroves?|coral|deltas?|canals?|lakes?)\b/i,
  },
  {
    category: "MATERIAL",
    re: /\b(?:basalt|volcanic|lava|concretes?|timber|wood(?:en)?|stones?|bricks?|steel|glass|fa[cç]ades?|cladding|rammed earth|terracotta|cork|bamboo|thatch|masonry|marble|granite|limestone?|lime|plaster|mortar|cement|slate|copper|aluminium|aluminum|zinc|terrazzo|hemp|mycelium|photovoltaics?|solar|materials?|insulation|recycl\w*|reus\w*|upcycl\w*|circular|mass timber|CLT|3d[- ]print\w*|earth)\b/i,
  },
];
const DEFAULT_CATEGORY = "ESSAY";

/* ------------------------------------------------------------------ */
/* XML helpers (의존성 없는 최소 파서)                                 */
/* ------------------------------------------------------------------ */

function decodeEntities(input) {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeChar(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeChar(parseInt(dec, 10)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function safeChar(code) {
  try {
    return Number.isFinite(code) ? String.fromCodePoint(code) : "";
  } catch {
    return "";
  }
}

function unwrapCdata(s) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

function getTag(block, names) {
  for (const name of names) {
    const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i");
    const m = block.match(re);
    if (m && m[1].trim()) return m[1].trim();
  }
  return "";
}

function getLink(block) {
  // RSS: <link>https://…</link>
  const rss = getTag(block, ["link"]);
  if (rss) {
    const clean = unwrapCdata(rss).trim();
    if (/^https?:\/\//i.test(clean)) return clean;
  }
  // Atom: <link rel="alternate" href="…"/> — rel 없는 link 우선
  const links = [...block.matchAll(/<link\b([^>]*?)\/?>/gi)].map((m) => m[1]);
  const parsed = links
    .map((attrs) => ({
      href: (attrs.match(/href\s*=\s*['"]([^'"]+)['"]/i) || [])[1] || "",
      rel: (attrs.match(/rel\s*=\s*['"]([^'"]+)['"]/i) || [])[1] || "alternate",
    }))
    .filter((l) => l.href);
  const alternate = parsed.find((l) => l.rel === "alternate");
  return alternate?.href || parsed[0]?.href || "";
}

/* ------------------------------------------------------------------ */
/* 텍스트 정리                                                          */
/* ------------------------------------------------------------------ */

function htmlToText(html) {
  // RSS CDATA 는 HTML 그대로, Atom type="html" 은 엔티티로 한 번 더 감싸여 있다.
  // → 먼저 풀어서 실제 HTML 로 만든 뒤 태그를 지운다.
  const raw = decodeEntities(unwrapCdata(html));
  return decodeEntities(
    raw
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<figure[\s\S]*?<\/figure>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
}

function cleanExcerpt(text) {
  const t = text
    // 매체가 자동으로 덧붙이는 안내 문장 제거
    .replace(/\s*The post\b[\s\S]*?appeared first on[\s\S]*$/i, "")
    .replace(/\s*Continue reading[\s\S]*$/i, "")
    .replace(/\s*Read more[\s\S]*$/i, "")
    .replace(/\s*The post\s+.*$/i, "")
    .replace(/\[…\]|\[\.\.\.\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length <= EXCERPT_LIMIT) return t;
  const cut = t.slice(0, EXCERPT_LIMIT);
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace > EXCERPT_LIMIT * 0.6 ? cut.slice(0, lastSpace) : cut;
  return base.replace(/[,.;:\s]+$/, "") + "…";
}

function parseDate(raw) {
  if (!raw) return null;
  const cleaned = decodeEntities(unwrapCdata(raw)).trim();
  const d = new Date(cleaned);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

/** 발행일을 KST(Asia/Seoul) 기준 YYYY.MM.DD 로 */
function kstDate(iso) {
  const d = new Date(new Date(iso).getTime() + 9 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${String(d.getUTCDate()).padStart(2, "0")}`;
}

function categoryFor(item) {
  const haystack = `${item.title} ${item.excerpt}`;
  for (const rule of CATEGORY_RULES) {
    if (rule.re.test(haystack)) return rule.category;
  }
  return DEFAULT_CATEGORY;
}

function shortId(url) {
  return createHash("sha1").update(url).digest("hex").slice(0, 12);
}

/* ------------------------------------------------------------------ */
/* 피드 수집                                                            */
/* ------------------------------------------------------------------ */

async function fetchText(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

function splitItems(xml) {
  const items = [...xml.matchAll(/<item\b[^>]*>[\s\S]*?<\/item>/gi)].map((m) => m[0]);
  if (items.length) return items;
  return [...xml.matchAll(/<entry\b[^>]*>[\s\S]*?<\/entry>/gi)].map((m) => m[0]);
}

function parseFeed(feed, xml) {
  const blocks = splitItems(xml);
  const out = [];
  for (const block of blocks) {
    const titleRaw = getTag(block, ["title"]);
    const linkRaw = getLink(block);
    const dateRaw = getTag(block, ["pubDate", "published", "updated", "dc:date"]);
    const descRaw = getTag(block, ["description", "summary", "content:encoded", "content"]);

    const title = htmlToText(titleRaw);
    const url = decodeEntities(unwrapCdata(linkRaw)).trim();
    const publishedAt = parseDate(dateRaw);
    if (!title || !url || !/^https?:\/\//i.test(url) || !publishedAt) continue;

    const excerpt = cleanExcerpt(htmlToText(descRaw)) || title;
    if (!excerpt) continue;

    const item = {
      id: `${feed.id}-${shortId(url)}`,
      title,
      source: feed.name,
      sourceUrl: feed.url,
      url,
      publishedAt,
      date: kstDate(publishedAt),
      category: "ESSAY",
      excerpt,
      tags: [],
    };
    item.category = categoryFor(item);
    out.push(item);
  }

  // 피드 하나에서 최신 perFeed개만 후보로 남긴다
  out.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  return out.slice(0, feed.perFeed);
}

async function main() {
  const settled = await Promise.allSettled(
    FEEDS.map(async (feed) => {
      const xml = await fetchText(feed.url);
      return { feed, items: parseFeed(feed, xml) };
    }),
  );

  const collected = [];
  const sourceReport = [];
  settled.forEach((result, i) => {
    const feed = FEEDS[i];
    if (result.status === "fulfilled") {
      collected.push(...result.value.items);
      sourceReport.push({ id: feed.id, name: feed.name, url: feed.url, ok: true, count: result.value.items.length });
    } else {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      console.warn(`[warn] ${feed.name}: ${reason}`);
      sourceReport.push({ id: feed.id, name: feed.name, url: feed.url, ok: false, count: 0, error: reason });
    }
  });

  if (collected.length === 0) {
    // 모든 피드 실패 — 기존 data/insights.json 을 그대로 둔다.
    console.warn("::warning::모든 피드 수집 실패 — 기존 data/insights.json 을 유지합니다.");
    return;
  }

  // 매체별 최신 항목을 번갈아 뽑아 한 매체가 목록을 독차지하지 않게 한다 → 전체 최신순 정렬 → 상한
  const queues = settled.map((result) =>
    result.status === "fulfilled" ? [...result.value.items] : [],
  );
  const seen = new Set();
  const merged = [];
  const deepest = Math.max(0, ...queues.map((q) => q.length));
  for (let round = 0; round < deepest && merged.length < TOTAL_LIMIT; round++) {
    for (const queue of queues) {
      const item = queue[round];
      if (!item) continue;
      const key = item.url.replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
      if (merged.length >= TOTAL_LIMIT) break;
    }
  }
  const items = merged.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));

  const payload = {
    generatedAt: new Date().toISOString(),
    notice:
      "제목·발행일·매체명·짧은 발췌·원문 링크만 공개 피드에서 수집합니다. 기사 전문은 저장하거나 복제하지 않습니다.",
    sources: sourceReport.map(({ id, name, url, ok, count }) => ({ id, name, url, ok, count })),
    items,
  };

  await mkdir(dirname(OUT_FILE), { recursive: true });
  const previous = await readFile(OUT_FILE, "utf8").catch(() => "");
  const next = JSON.stringify(payload, null, 2) + "\n";

  // generatedAt 제외하고 내용이 같으면 그대로 둔다 (불필요한 커밋 방지)
  let unchanged = false;
  if (previous) {
    try {
      const prev = JSON.parse(previous);
      const strip = (o) => JSON.stringify({ ...o, generatedAt: "" });
      unchanged = strip(prev) === strip(payload);
    } catch {
      unchanged = false;
    }
  }

  if (unchanged) {
    console.log(`[ok] 변경 없음 — ${items.length}개 기사 (${OUT_FILE})`);
  } else {
    await writeFile(OUT_FILE, next, "utf8");
    console.log(`[ok] ${items.length}개 기사 저장 — ${OUT_FILE}`);
  }
  for (const s of sourceReport) {
    console.log(`  - ${s.name}: ${s.ok ? `${s.count}건` : `실패 (${s.error})`}`);
  }
}

main().catch((err) => {
  console.error("[error]", err);
  process.exitCode = 1;
});
