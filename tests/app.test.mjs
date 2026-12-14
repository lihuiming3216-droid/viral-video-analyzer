import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

test("database schema covers products, videos, providers, Feishu and search indexes", async () => {
  const database = await readFile(new URL("lib/db/schema.sql", root), "utf8");
  for (const table of ["products", "videos", "provider_settings", "feishu_settings", "feishu_documents"]) {
    assert.match(database, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
  }
  for (const index of ["idx_videos_product_created", "idx_videos_account_created", "idx_videos_status"]) {
    assert.match(database, new RegExp(index));
  }
});

test("new product insert keeps its columns and bound values aligned", async () => {
  const database = await readFile(new URL("lib/database.ts", root), "utf8");
  const statement = database.match(/INSERT INTO products\(([\s\S]*?)\) VALUES \(([\s\S]*?)\)`/);
  assert.ok(statement, "createProduct INSERT statement is present");
  const columns = statement[1].split(",").map((item) => item.trim()).filter(Boolean);
  const placeholders = statement[2].match(/\?/g) || [];
  assert.equal(placeholders.length, columns.length);
});

test("new video insert keeps its columns and bound values aligned", async () => {
  const database = await readFile(new URL("lib/database.ts", root), "utf8");
  const statement = database.match(/INSERT INTO videos\(([\s\S]*?)\) VALUES \(([\s\S]*?)\)`/);
  assert.ok(statement, "createVideo INSERT statement is present");
  const columns = statement[1].split(",").map((item) => item.trim()).filter(Boolean);
  const placeholders = statement[2].match(/\?/g) || [];
  assert.equal(placeholders.length, columns.length - 2, "status and stage are SQL literals; every other video column needs a bound value");
});

test("source tree contains no pasted API keys", async () => {
  const files = [
    "lib/provider-config.ts",
    "lib/providers/qwen.ts", "lib/providers/tokscript.ts", "README.md",
  ];
  const text = (await Promise.all(files.map((file) => readFile(new URL(file, root), "utf8")))).join("\n");
  assert.doesNotMatch(text, /sk-proj-[A-Za-z0-9_-]{20,}/);
  assert.doesNotMatch(text, /sk-ws-[A-Za-z0-9._-]{20,}/);
  assert.doesNotMatch(text, /sk_[a-f0-9]{32,}/i);
});

test("admin login retains independent Feishu callback authentication", async () => {
  const proxy = await readFile(new URL("proxy.ts", root), "utf8");
  assert.match(proxy, /checkAdminAuthorization/);
  assert.match(proxy, /publicMachineRoute/);
  assert.match(proxy, /status:.*401/);
  const [auth, compose] = await Promise.all([
    readFile(new URL("lib/feishu/webhook-shared.ts", root), "utf8"),
    readFile(new URL("docker-compose.yml", root), "utf8"),
  ]);
  assert.doesNotMatch(compose, /APP_BASIC_AUTH_USER|APP_BASIC_AUTH_PASSWORD/);
  assert.match(auth, /FEISHU_AUTOMATION_WEBHOOK_SECRET/);
  assert.match(auth, /DOUBAO_FEISHU_WEBHOOK_SECRET/);
  assert.match(auth, /x-doubao-feishu-secret/);
  assert.match(auth, /FEISHU_SUBTITLE_BRIDGE_SECRET/);
  assert.match(compose, /DOUBAO_FEISHU_WEBHOOK_SECRET/);
  assert.match(compose, /FEISHU_SUBTITLE_BRIDGE_SECRET/);
  assert.match(compose, /\/api\/health/);
});

test("TikTok inputs require HTTPS TikTok hosts and PID links do not invent a product slug", async () => {
  const links = await readFile(new URL("lib/tiktok-product.ts", root), "utf8");
  assert.match(links, /url\.protocol === "https:"/);
  assert.match(links, /hostname\.endsWith\("\.tiktok\.com"\)/);
  assert.match(links, /www\.tiktok\.com\/view\/product/);
  assert.doesNotMatch(links, /zhenmi-cordless-blender/);
});

test("Qwen uses bounded requests and outbound dependencies can use the macOS proxy", async () => {
  const [network, qwen] = await Promise.all([
    readFile(new URL("lib/network.ts", root), "utf8"),
    readFile(new URL("lib/providers/qwen.ts", root), "utf8"),
  ]);
  assert.match(network, /scutil/);
  assert.match(network, /ProxyAgent/);
  assert.match(network, /fetchWithProxy/);
  assert.match(qwen, /AbortSignal\.timeout/);
  assert.doesNotMatch(qwen, /OpenAI/);
});

test("queue runs two videos concurrently without enqueueing an active id twice", async () => {
  const queue = await readFile(new URL("lib/queue.ts", root), "utf8");
  assert.match(queue, /MAX_CONCURRENT_VIDEOS = 2/);
  assert.match(queue, /__viralQueueActiveIds/);
  assert.match(queue, /__viralQueueActiveIds!\.has\(id\)/);
  assert.match(queue, /VIDEO_TASK_TIMEOUT_MS = 30 \* 60 \* 1_000/);
  assert.match(queue, /AbortController/);
  assert.match(queue, /controller\.abort/);
});

