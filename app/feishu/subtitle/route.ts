import { after, NextRequest, NextResponse } from "next/server";
import { runSubtitleBridgeAudioSubtitle } from "@/lib/feishu/automation";
import { safeBackgroundError, subtitleBridgeAuth } from "@/lib/feishu/webhook-shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One in-flight transcription per row/field. Feishu's HTTP action re-sends a
// request it gave up on; a second paid Qwen call for the same dub is waste.
const state = globalThis as typeof globalThis & { __audioSubtitleInFlight?: Set<string> };
const inFlight = state.__audioSubtitleInFlight ||= new Set<string>();

/**
 * Drop-in replacement for the Aliyun subtitle service's POST /feishu/subtitle
 * — same request shape. Transcribes the employee-uploaded dub file itself
 * (audio_field); unrelated to TokScript, which only ever sees the original
 * TikTok video.
 *
 * Download + Qwen transcription + upload takes one to two minutes, far longer
 * than a Feishu workflow's HTTP action waits; it then reports "HTTP 请求超时"
 * even though the subtitle is written moments later. So the request is
 * validated and acknowledged at once, and the work finishes in the background
 * and writes its result (or a logged failure) to the row.
 */
export async function POST(request: NextRequest) {
  const auth = subtitleBridgeAuth(request);
  if (auth !== true) {
    return NextResponse.json({ ok: false, error: auth === null ? "subtitle bridge secret is not configured" : "invalid secret" }, { status: auth === null ? 503 : 401 });
  }
  try {
    const body = await request.json() as Record<string, unknown>;
    const appToken = String(body.app_token || "").trim();
    const tableId = String(body.table_id || "").trim();
    const recordId = String(body.record_id || "").trim();
    const audioField = String(body.audio_field || "").trim();
    const subtitleField = String(body.subtitle_field || "").trim();
    const targetLanguage = String(body.target_language || "").trim();
    if (!appToken || !tableId || !recordId || !audioField || !subtitleField) {
      return NextResponse.json({ ok: false, error: "缺少 app_token/table_id/record_id/audio_field/subtitle_field" }, { status: 400 });
    }
    const key = [appToken, tableId, recordId, audioField, subtitleField].join("\u0000");
    if (inFlight.has(key)) return NextResponse.json({ ok: true, accepted: true, status: "同一行的字幕正在生成" });
    inFlight.add(key);
    after(async () => {
      try {
        await runSubtitleBridgeAudioSubtitle({ appToken, tableId, recordId, audioField, subtitleField, targetLanguage });
      } catch (error) {
        console.warn(`[feishu-subtitle] 音频字幕生成失败 record=${recordId}: ${safeBackgroundError(error)}`);
      } finally {
        inFlight.delete(key);
      }
    });
    return NextResponse.json({ ok: true, accepted: true, status: "后台生成中" });
  } catch (error) {
    return NextResponse.json({ ok: false, error: safeBackgroundError(error) }, { status: 500 });
  }
}
