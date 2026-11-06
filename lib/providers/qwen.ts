import "server-only";

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { getPromptTemplate, getQwenPurposeModel, type QwenPurpose } from "@/lib/database";
import { parseJsonLoose } from "@/lib/json-utils";
import { requireProvider } from "@/lib/provider-config";
import { requireAiRuntime } from "@/lib/ai/settings";
import { fetchQwen } from "@/lib/providers/qwen-transport";

export const TRANSCRIPT_TRANSLATION_PROMPT_SLUG = "transcript_translation";
export const DEFAULT_TRANSCRIPT_TRANSLATION_TEMPLATE = '把下面 TokScript 提供的完整口播原文翻译成自然、准确、完整的简体中文。只返回 JSON，不要解释：{"translationZh":""}。不要删减、总结、补写。原文：{{TRANSCRIPT_JSON}}';

export const SEGMENT_TRANSLATION_PROMPT_SLUG = "segment_translation";
/** Fallback used only when the editable template's plain list comes back with the wrong count. */
const KEYED_SEGMENT_TRANSLATION_TEMPLATE = '下面是按时间顺序切开的口播字幕片段，每段有编号 id。很多片段只是半句话，请逐段单独翻译成自然、准确的简体中文：每个 id 都必须返回一条，不要合并、拆分或跳过；半句话就只翻译这半句，可以不成完整句子。只返回 JSON，不要解释：{"translations":[{"id":1,"zh":"第1段中文"},{"id":2,"zh":"第2段中文"}]}。字幕片段（JSON数组）：{{SEGMENTS_JSON}}';
export const DEFAULT_SEGMENT_TRANSLATION_TEMPLATE = '把下面 TokScript 提供的分段口播原文逐段翻译成自然、准确的简体中文，用于生成双语字幕。严格保持原有分段顺序和数量，不要合并、拆分或跳过任何一段。只返回 JSON，不要解释：{"translations":["第1段中文", "第2段中文"]}。分段原文（JSON数组，每一项是一段的原文文本，按顺序排列）：{{SEGMENTS_JSON}}';

const MAX_INLINE_VIDEO_BYTES = 6 * 1024 * 1024;
const QWEN_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;
const QWEN_TRANSLATION_TIMEOUT_MS = 60 * 1_000;
const MAX_CONCURRENT_QWEN_REQUESTS = 2;

type QwenRequestPriority = "video" | "translation";
type QwenSchedulerGlobal = typeof globalThis & {
  __qwenRequestActive?: number;
  __qwenVideoWaiters?: Array<() => void>;
  __qwenTranslationWaiters?: Array<() => void>;
};

const qwenScheduler = globalThis as QwenSchedulerGlobal;
qwenScheduler.__qwenRequestActive ??= 0;
qwenScheduler.__qwenVideoWaiters ??= [];
qwenScheduler.__qwenTranslationWaiters ??= [];

function drainQwenRequests() {
  while (qwenScheduler.__qwenRequestActive! < MAX_CONCURRENT_QWEN_REQUESTS) {
    const grant = qwenScheduler.__qwenVideoWaiters!.shift()
      || qwenScheduler.__qwenTranslationWaiters!.shift();
    if (!grant) return;
    qwenScheduler.__qwenRequestActive! += 1;
    grant();
  }
}

function acquireQwenRequestSlot(priority: QwenRequestPriority, signal?: AbortSignal) {
  return new Promise<() => void>((resolve, reject) => {
    const waiters = priority === "video"
      ? qwenScheduler.__qwenVideoWaiters!
      : qwenScheduler.__qwenTranslationWaiters!;
    let granted = false;
    const grant = () => {
      granted = true;
      signal?.removeEventListener("abort", onAbort);
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        qwenScheduler.__qwenRequestActive = Math.max(0, qwenScheduler.__qwenRequestActive! - 1);
        drainQwenRequests();
      });
    };
    const onAbort = () => {
      if (granted) return;
      const index = waiters.indexOf(grant);
      if (index >= 0) waiters.splice(index, 1);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Qwen 请求已停止"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    waiters.push(grant);
    signal?.addEventListener("abort", onAbort, { once: true });
    drainQwenRequests();
  });
}

export type QwenRequestErrorCode = "timeout" | "network_error" | "http_error" | "invalid_response";

export class QwenRequestError extends Error {
  override readonly name = "QwenRequestError";

  constructor(
    readonly code: QwenRequestErrorCode,
    readonly retryable: boolean,
    message: string,
    readonly httpStatus: number | null = null,
  ) {
    super(message);
  }
}

export type QwenModelSource = "env" | "override" | "default" | "hardcoded";

/** Legacy full-report/dubbing callers remain intact; never skip a configured name. */
export async function resolveQwenModel(purpose: QwenPurpose, configuredModel = ""): Promise<{ value: string; source: QwenModelSource }> {
  const dbOverride = ((await getQwenPurposeModel(purpose)) || "").trim();
  if (purpose === "translation") {
    if (dbOverride) return { value: dbOverride, source: "override" };
    return { value: "qwen-plus", source: "hardcoded" };
  }
  const envValue = (process.env.QWEN_VIDEO_MODEL || "").trim();
  const candidates: Array<[string, QwenModelSource]> = [
    [envValue, "env"],
    [dbOverride, "override"],
    [configuredModel.trim(), "default"],
  ];
  const found = candidates.find(([value]) => value);
  return found ? { value: found[0], source: found[1] } : { value: "qwen3.5-omni-plus", source: "hardcoded" };
}

async function qwenVideoModel(purpose: "full" | "product_doc", configuredModel = "") {
  return (await resolveQwenModel(purpose, configuredModel)).value;
}

function videoMimeType(videoPath: string) {
  switch (path.extname(videoPath).toLowerCase()) {
    case ".avi": return "video/x-msvideo";
    case ".mkv": return "video/x-matroska";
    case ".mov": return "video/quicktime";
    case ".webm": return "video/webm";
    case ".mp3": return "audio/mpeg";
    case ".wav": return "audio/wav";
    case ".m4a": return "audio/mp4";
    case ".aac": return "audio/aac";
    case ".ogg": return "audio/ogg";
    default: return "video/mp4";
  }
}

function streamedText(payload: Record<string, unknown>) {
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const delta = choices[0] && typeof choices[0] === "object"
    ? (choices[0] as Record<string, unknown>).delta
    : undefined;
  if (!delta || typeof delta !== "object") return "";
  const content = (delta as Record<string, unknown>).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => item && typeof item === "object" ? String((item as Record<string, unknown>).text || "") : "")
    .join("");
}

function safeResponseRequestId(response: Response) {
  return response.headers.get("x-request-id")
    || response.headers.get("x-dashscope-request-id")
    || response.headers.get("request-id")
    || "";
}

async function parseOmniStream(response: Response, onFirstToken: (requestId: string) => void) {
  if (!response.ok) {
    const body = await response.text();
    let message = "";
    try {
      const payload = JSON.parse(body) as Record<string, unknown>;
      const error = payload.error as Record<string, unknown> | undefined;
      message = String(error?.message || "");
    } catch {
      // Some gateway failures return HTML or an empty body.
    }
    throw new Error(message || `Qwen 全模态分析失败（${response.status}）`);
  }
  if (!response.body) throw new Error("Qwen 全模态模型没有返回流式响应");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let requestId = safeResponseRequestId(response);
  let firstTokenSeen = false;
  const consume = (line: string) => {
    if (!line.startsWith("data:")) return;
    const raw = line.slice(5).trim();
    if (!raw || raw === "[DONE]") return;
    const payload = JSON.parse(raw) as Record<string, unknown>;
    if (!requestId && typeof payload.id === "string") requestId = payload.id;
    const chunk = streamedText(payload);
    if (!chunk) return;
    if (!firstTokenSeen) {
      firstTokenSeen = true;
      onFirstToken(requestId);
    }
    text += chunk;
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      lines.forEach(consume);
      if (done) break;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (buffer) consume(buffer);
  text = text.trim();
  if (!text) throw new Error("Qwen 全模态模型没有返回视频分析内容");
  return {
    result: parseJsonLoose<Record<string, unknown>>(text),
    requestId,
    responseSha256: createHash("sha256").update(text).digest("hex"),
  };
}

export async function testQwenConnection() {
  const config = await requireProvider("qwen");
  const response = await fetch(`${config.baseUrl}/models`, {
    headers: { Authorization: `Bearer ${config.apiKey}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Qwen 连接失败（${response.status}），请确认 Base URL 所在地域与 Key 一致`);
  const sharedEndpoint = (() => {
    try {
      return new URL(config.baseUrl).hostname === "dashscope.aliyuncs.com";
    } catch {
      return false;
    }
  })();
  const fullModel = await qwenVideoModel("full", config.model);
  return {
    ok: true,
    message: `连接成功，视频模型 ${fullModel}${sharedEndpoint ? "；建议改用与当前 Key 同地域的 Workspace 专属地址" : ""}`,
  };
}

export interface QwenTranscribedSegment {
  start: number;
  end: number;
  text: string;
  translated: string;
}

// DashScope's Qwen-Omni "input_audio" content type only documents these
// formats (help.aliyun.com/model-studio/qwen-omni): AMR, WAV, 3GP/3GPP, AAC,
// MP3. Anything else (.m4a, .ogg, ...) has no confirmed mapping, so it's
// deliberately left out rather than guessed at — see the throw below.
const AUDIO_FORMAT_BY_EXTENSION: Record<string, string> = {
  ".mp3": "mp3", ".wav": "wav", ".aac": "aac", ".amr": "amr", ".3gp": "3gp", ".3gpp": "3gpp",
};

/**
 * Transcribe (and translate) an arbitrary local audio/video file by actually
 * listening to it — for media that never goes through TokScript (e.g. an
 * employee-recorded dub track uploaded straight into a Base attachment
 * field, which has no TikTok URL for TokScript to fetch). Reuses the same
 * base64-inline multimodal channel for video
 * files. A pure audio file needs the "input_audio" content type, confirmed
 * against Alibaba Cloud's own Qwen-Omni docs after two real DashScope 400s
 * on the same test .mp3 ruled out guessing: {data: <raw base64>, format}
 * ("provided URL does not appear to be valid" — data must be a data: URI,
 * just with no MIME type before the semicolon, unlike video_url/image_url),
 * and a made-up "audio_url" type ("Unexpected item type in content").
 */
// A real request against the live account confirmed qwen3.7-plus (this
// deployment's configured "full" video-analysis model) rejects audio-only
// input outright: "An incorrect modal `audio` was entered, which may not be
// supported by the model...". qwen3.5-omni-plus/qwen3.5-omni-flash/
// qwen3-omni-flash all accepted the same request and returned 200 — so
// audio-only transcription intentionally does NOT reuse whatever model an
// admin has configured for "full" (that's tuned for video, not this), and
// instead pins one of the confirmed-working Omni models directly.
const AUDIO_TRANSCRIPTION_MODEL = "qwen3.5-omni-plus";

export async function transcribeMediaWithQwen(input: {
  localMediaPath: string;
  targetLanguage: string;
  signal?: AbortSignal;
}): Promise<QwenTranscribedSegment[]> {
  const config = await requireProvider("qwen");
  const size = statSync(input.localMediaPath).size;
  if (size > MAX_INLINE_VIDEO_BYTES) {
    throw new Error("音频/视频文件超过 Qwen Base64 直传限制，请先压缩后重试");
  }
  const bytes = readFileSync(input.localMediaPath);
  const ext = path.extname(input.localMediaPath).toLowerCase();
  const audioFormat = AUDIO_FORMAT_BY_EXTENSION[ext];
  const isLikelyAudioExt = [".m4a", ".ogg", ".flac", ".wma"].includes(ext);
  if (!audioFormat && isLikelyAudioExt) {
    throw new Error(`Qwen 音频转写暂不支持 ${ext} 格式（官方仅确认支持 mp3/wav/aac/amr/3gp/3gpp），请先转成其中一种格式再重试`);
  }
  const model = audioFormat ? AUDIO_TRANSCRIPTION_MODEL : await qwenVideoModel("full", config.model);
  const content: Array<Record<string, unknown>> = [
    audioFormat
      ? { type: "input_audio", input_audio: { data: `data:;base64,${bytes.toString("base64")}`, format: audioFormat } }
      : { type: "video_url", video_url: { url: `data:${videoMimeType(input.localMediaPath)};base64,${bytes.toString("base64")}` } },
    {
      type: "text",
      text: `你收到一段完整的音频/视频文件。请逐句听写原始语音内容（不要假设另有外部转写），并把每一句翻译成${input.targetLanguage || "简体中文"}。`
        + '严格按以下 JSON 结构返回，不要使用 Markdown 代码块，不要新增外层包装：'
        + '{"segments":[{"start":0.0,"end":2.5,"text":"原文","translated":"译文"}]}。'
        + 'start/end 是这一句在音频里的起止秒数（数字，支持小数）；如果整段没有可听写的人声，返回 {"segments":[]}。',
    },
  ];
  let releaseSlot: (() => void) | undefined;
  try {
    releaseSlot = await acquireQwenRequestSlot("video", input.signal);
    const response = await fetchQwen(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content }],
        modalities: ["text"],
        enable_thinking: false,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: 4_500,
      }),
      signal: input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(QWEN_REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(QWEN_REQUEST_TIMEOUT_MS),
    });
    const parsed = await parseOmniStream(response, () => undefined);
    const rawSegments = Array.isArray((parsed.result as { segments?: unknown[] })?.segments)
      ? (parsed.result as { segments: unknown[] }).segments
      : [];
    const segments = rawSegments.map((item) => {
      const row = item as Record<string, unknown>;
      return {
        start: Number(row.start),
        end: Number(row.end),
        text: String(row.text || "").trim(),
        translated: String(row.translated || "").trim(),
      };
    }).filter((segment) => segment.text);
    if (segments.some(segment => !Number.isFinite(segment.start) || !Number.isFinite(segment.end)
      || segment.start < 0 || segment.end < segment.start)) {
      throw new Error("Qwen 返回了无效字幕时间，不会写回错位字幕");
    }
    return segments;
  } finally {
    releaseSlot?.();
  }
}

/**
 * Translate TokScript's transcript without sending the video to Qwen. This is
 * intentionally independent from the full-video analysis request so a slow or
 * failed multimodal call cannot erase an otherwise valid translation.
 */
async function requestTranslation<T>(prompt: string, maxTokens: number, validate: (raw: Record<string, unknown>) => T, signal?: AbortSignal, beforeRequest?: () => Promise<void>): Promise<T> {
  const config = await requireAiRuntime("translation");
  for (let attempt = 0; attempt <= config.retries; attempt++) {
    let releaseSlot: (() => void) | undefined;
    let response: Response | undefined;
    let requestStarted = false;
    try {
      releaseSlot = await acquireQwenRequestSlot("translation", signal);
      await beforeRequest?.();
      requestStarted = true;
      const timeout = AbortSignal.timeout(QWEN_TRANSLATION_TIMEOUT_MS);
      response = await fetchQwen(`${config.baseUrl}/chat/completions`, {
        method: "POST", headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: config.model, messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          ...(config.provider === "qwen" ? { enable_thinking: false } : {}),
          stream: true, max_tokens: maxTokens,
        }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const parsed = await parseOmniStream(response, () => undefined);
      return validate(parsed.result);
    } catch (error) {
      if (!requestStarted) throw error;
      if (signal?.aborted) throw signal.reason;
      const retryable = !response || response.ok || response.status === 408 || response.status === 429 || response.status >= 500;
      if (attempt >= config.retries || !retryable) {
        // Say which failure it was so the log is actionable. Provider error
        // bodies are never echoed; only our own validation messages are.
        const reason = !response ? "（网络超时或连接失败）"
          : !response.ok ? `（HTTP ${response.status}）`
          : `（返回内容无效：${Array.from(error instanceof Error ? error.message : "未知").slice(0, 80).join("")}）`;
        throw new Error(`中文翻译失败${reason}，已请求${attempt + 1}次；不影响视频文件和视频分析`);
      }
    } finally { releaseSlot?.(); }
  }
  throw new Error("中文翻译已达到请求次数上限");
}

export async function translateTranscriptWithQwen(input: {
  transcript: string;
  signal?: AbortSignal;
  /** Admin prompt preview only; ordinary tasks use the saved template. */
  promptTemplate?: string;
}) {
  const transcript = input.transcript.trim();
  if (!transcript) return "";
  const template = input.promptTemplate?.trim() || (await getPromptTemplate(
      TRANSCRIPT_TRANSLATION_PROMPT_SLUG,
      "口播翻译",
      DEFAULT_TRANSCRIPT_TRANSLATION_TEMPLATE,
    )).template;
  const promptText = template.replaceAll("{{TRANSCRIPT_JSON}}", JSON.stringify(transcript));
  return requestTranslation(promptText, 4_500, result => {
    const translation = String(result.translationZh || result.translation_zh || result.translation || "").trim();
    if (!translation) throw new Error("Qwen 未返回口播中文翻译");
    return translation;
  }, input.signal);
}

/**
 * Translate TokScript's timestamped segments one-for-one, preserving order and
 * count so each translation can be re-attached to its original start/end for
 * a bilingual subtitle file. A count mismatch is treated as a hard failure —
 * silently misaligning a translation with the wrong timestamp is worse than
 * skipping the subtitle for this attempt.
 */
export async function translateSegmentsWithQwen(input: {
  segments: Array<{ start: number; end: number; text: string }>;
  signal?: AbortSignal;
  /** Durable per-task billing budget, claimed before every actual request. */
  beforeRequest?: () => Promise<void>;
}): Promise<string[]> {
  const segments = input.segments.filter((segment) => segment.text.trim());
  if (!segments.length) return [];
  const templateRow = await getPromptTemplate(
      SEGMENT_TRANSLATION_PROMPT_SLUG,
      "分段口播翻译（字幕用）",
      DEFAULT_SEGMENT_TRANSLATION_TEMPLATE,
    );
    const promptText = templateRow.template.replaceAll(
      "{{SEGMENTS_JSON}}",
      JSON.stringify(segments.map((segment) => segment.text)),
    );
  const first = await requestTranslation(promptText, 8_000, result => {
    if (!Array.isArray(result.translations)) throw new Error("没有 translations 数组");
    return result.translations.map((value) => String(value ?? "").trim());
  }, input.signal, input.beforeRequest);
  if (first.length === segments.length && first.every(Boolean)) return first;

  // TokScript often cuts one sentence into several segments, and the model
  // tends to merge those fragments, so the plain list comes back shorter and
  // cannot be re-attached to timestamps. Ask once more with explicit ids and
  // map each answer back by id. Anything still missing is a hard failure:
  // a misaligned or invented subtitle line is worse than no subtitle.
  const keyedPrompt = KEYED_SEGMENT_TRANSLATION_TEMPLATE.replace(
    "{{SEGMENTS_JSON}}",
    JSON.stringify(segments.map((segment, index) => ({ id: index + 1, text: segment.text }))),
  );
  return requestTranslation(keyedPrompt, 8_000, result => {
    const byId = new Map<number, string>();
    for (const item of Array.isArray(result.translations) ? result.translations : []) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const id = Number(row.id);
      const text = String(row.zh ?? row.translation ?? "").trim();
      if (Number.isInteger(id) && text && !byId.has(id)) byId.set(id, text);
    }
    const translations = segments.map((_, index) => byId.get(index + 1) || "");
    const missing = translations.filter(value => !value).length;
    if (missing) {
      throw new Error(`分段数量不一致（首次 ${first.length}/${segments.length}），按编号补译仍缺 ${missing} 段`);
    }
    return translations;
  }, input.signal, input.beforeRequest);
}
