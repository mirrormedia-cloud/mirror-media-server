/**
 * YouTube Auto Post — "re-post a viral Creative-Commons video" pipeline.
 *
 *   1. find_viral_cc_videos()   search.list (videoLicense=creativeCommon,
 *                               videoDuration=short, order=viewCount) in the
 *                               topic's query, widening the date window
 *                               (7d → 30d → 180d → any) until something is
 *                               found; then videos.list to re-verify the
 *                               licence and rank by views/hour ("viral
 *                               velocity").
 *   2. download_youtube_video() yt-dlp → temp MP4 (YouTube Data API has no
 *                               download endpoint). Binary from
 *                               YT_DLP_PATH (default "yt-dlp" on PATH);
 *                               optional YT_DLP_COOKIES cookie file for
 *                               servers YouTube bot-checks.
 *   3. generate_youtube_metadata()  Gemini writes title/description/tags;
 *                               falls back to the source title if AI fails.
 *                               A CC BY credit block is ALWAYS appended —
 *                               the licence requires attribution.
 *   4. upload via upload_video_to_youtube() (local file branch).
 *
 * Quota (per post, project-wide): search 100 × (1–4 windows) + videos.list 1
 * + videos.insert 1600.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import axios from "axios";
import { SocialAccount } from "../../db/models";
import { build_youtube_client } from "./youtube_upload.service";
import { gemini_json } from "./auto_post_generator.service";
import { resolve_ffmpeg_bin } from "../../utils/ffmpeg";

export interface YtAutoPostTopic {
    id: string;
    label: string;
    emoji: string;
    /** search.list `q`. */
    query: string;
    /** YouTube category id used for the re-upload. */
    category_id: string;
}

/**
 * Fixed topic list — niches that have a healthy pool of Creative-Commons
 * uploads AND regularly go viral as Shorts.
 */
export const YT_AUTO_POST_TOPICS: YtAutoPostTopic[] = [
    { id: "funny_animals", label: "Funny Animals & Pets", emoji: "🐶", query: "funny animals pets", category_id: "15" },
    { id: "wildlife", label: "Nature & Wildlife", emoji: "🦁", query: "wildlife animals nature", category_id: "15" },
    { id: "space", label: "Space & Rockets", emoji: "🚀", query: "space rocket launch nasa", category_id: "28" },
    { id: "science", label: "Science Experiments", emoji: "🧪", query: "science experiment", category_id: "28" },
    { id: "satisfying", label: "Oddly Satisfying", emoji: "🌀", query: "oddly satisfying", category_id: "24" },
    { id: "cooking", label: "Cooking & Street Food", emoji: "🍳", query: "street food cooking recipe", category_id: "26" },
    { id: "travel_drone", label: "Travel & Drone Views", emoji: "🌍", query: "drone 4k travel scenery", category_id: "19" },
    { id: "diy_hacks", label: "DIY & Life Hacks", emoji: "🛠️", query: "diy life hacks", category_id: "26" },
    { id: "fitness", label: "Fitness & Workout", emoji: "💪", query: "workout exercise fitness", category_id: "17" },
    { id: "cars", label: "Cars & Supercars", emoji: "🏎️", query: "supercar cars", category_id: "2" },
    { id: "relaxing", label: "Relaxing Nature & Ambience", emoji: "🌊", query: "relaxing nature sounds rain ocean", category_id: "10" },
];

/** YouTube upload categories offered for custom topics. */
export const YT_CATEGORIES: { id: string; label: string }[] = [
    { id: "22", label: "People & Blogs" },
    { id: "24", label: "Entertainment" },
    { id: "23", label: "Comedy" },
    { id: "27", label: "Education" },
    { id: "28", label: "Science & Technology" },
    { id: "26", label: "Howto & Style" },
    { id: "15", label: "Pets & Animals" },
    { id: "17", label: "Sports" },
    { id: "19", label: "Travel & Events" },
    { id: "2", label: "Autos & Vehicles" },
    { id: "10", label: "Music" },
    { id: "20", label: "Gaming" },
    { id: "1", label: "Film & Animation" },
    { id: "25", label: "News & Politics" },
];

/** Built-in topic by id, or one of the user's `custom` topics. */
export function get_yt_topic(id: string | null | undefined, custom: YtAutoPostTopic[] = []): YtAutoPostTopic | null {
    if (!id) return null;
    return YT_AUTO_POST_TOPICS.find(t => t.id === id) ?? custom.find(t => t.id === id) ?? null;
}

export interface CcVideoCandidate {
    video_id: string;
    title: string;
    description: string;
    channel_id: string;
    channel_title: string;
    published_at: string;
    duration_sec: number;
    view_count: number;
    like_count: number;
    views_per_hour: number;
    thumbnail_url: string | null;
    url: string;
    /** From videos.list status.license: "creativeCommon" | "youtube". */
    license: string;
}

export interface YtGeneratedMetadata {
    title: string;
    description: string;
    tags: string[];
}

const SEARCH_WINDOWS_DAYS: (number | null)[] = [7, 30, 180, null];
const MAX_DURATION_SEC = 240; // videoDuration=short is "< 4 min"
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

function dlog(step: string, data?: Record<string, any>) {
    console.log(`[yt-auto-post] ${step}${data ? " " + JSON.stringify(data) : ""}`);
}

/** ISO-8601 duration (PT1M5S) → seconds. */
function parse_duration(iso: string | null | undefined): number {
    const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso ?? "");
    if (!m) return 0;
    return (Number(m[1] ?? 0) * 86400) + (Number(m[2] ?? 0) * 3600) + (Number(m[3] ?? 0) * 60) + Number(m[4] ?? 0);
}

/**
 * Viral videos in `topic`, best (highest views/hour) first. With
 * `cc_only` (default) only Creative-Commons videos are returned (search
 * filter + licence re-verified per video); otherwise any licence.
 * Excludes `exclude_ids` (already posted / in flight) and the target
 * channel's own uploads.
 */
export async function find_viral_cc_videos(
    account: SocialAccount,
    topic: YtAutoPostTopic,
    exclude_ids: Set<string> = new Set(),
    opts: { cc_only?: boolean } = {},
): Promise<CcVideoCandidate[]> {
    const cc_only = opts.cc_only !== false;
    const youtube = build_youtube_client(account);
    const own_channel = account.channel_id ?? null;

    for (const days of SEARCH_WINDOWS_DAYS) {
        const params: any = {
            part: ["snippet"],
            q: topic.query,
            type: ["video"],
            ...(cc_only ? { videoLicense: "creativeCommon" } : {}),
            videoDuration: "short",
            order: "viewCount",
            safeSearch: "moderate",
            maxResults: 50,
        };
        if (days) params.publishedAfter = new Date(Date.now() - days * 86400_000).toISOString();

        let search: any;
        try {
            search = await youtube.search.list(params);
        } catch (err: any) {
            const msg = err?.errors?.[0]?.message ?? err?.message ?? "search failed";
            throw new Error(`YouTube search failed: ${msg}`);
        }
        const ids: string[] = (search.data.items ?? [])
            .map((i: any) => i?.id?.videoId)
            .filter((id: any): id is string => !!id && !exclude_ids.has(id));
        if (!ids.length) { dlog("search_empty", { topic: topic.id, days }); continue; }

        const details = await youtube.videos.list({
            part: ["snippet", "statistics", "contentDetails", "status"],
            id: ids,
            maxResults: 50,
        });
        const now = Date.now();
        const out: CcVideoCandidate[] = [];
        for (const v of details.data.items ?? []) {
            if (!v.id) continue;
            if (cc_only && v.status?.license !== "creativeCommon") continue;
            if (exclude_ids.has(v.id)) continue;
            if (v.snippet?.liveBroadcastContent && v.snippet.liveBroadcastContent !== "none") continue;
            if (own_channel && v.snippet?.channelId === own_channel) continue;
            if (v.contentDetails?.contentRating?.ytRating === "ytAgeRestricted") continue;
            const duration_sec = parse_duration(v.contentDetails?.duration);
            if (!duration_sec || duration_sec > MAX_DURATION_SEC) continue;
            const views = Number(v.statistics?.viewCount ?? 0);
            const published = v.snippet?.publishedAt ?? new Date().toISOString();
            const hours = Math.max(6, (now - new Date(published).getTime()) / 3_600_000);
            const thumbs: any = v.snippet?.thumbnails ?? {};
            out.push({
                video_id: v.id,
                title: v.snippet?.title ?? "",
                description: v.snippet?.description ?? "",
                channel_id: v.snippet?.channelId ?? "",
                channel_title: v.snippet?.channelTitle ?? "",
                published_at: published,
                duration_sec,
                view_count: views,
                like_count: Number(v.statistics?.likeCount ?? 0),
                views_per_hour: Math.round(views / hours),
                thumbnail_url: thumbs.high?.url ?? thumbs.medium?.url ?? thumbs.default?.url ?? null,
                url: `https://www.youtube.com/watch?v=${v.id}`,
                license: v.status?.license ?? "youtube",
            });
        }
        if (out.length) {
            out.sort((a, b) => b.views_per_hour - a.views_per_hour);
            dlog("candidates", { topic: topic.id, days, count: out.length, top: out[0]!.video_id });
            return out;
        }
        dlog("no_eligible", { topic: topic.id, days, searched: ids.length });
    }
    return [];
}

/** Light shuffle of the top few so consecutive slots don't always pick #1. */
export function pick_order(candidates: CcVideoCandidate[]): CcVideoCandidate[] {
    const head = candidates.slice(0, 3).sort(() => Math.random() - 0.5);
    return [...head, ...candidates.slice(3)];
}

/** Download a YouTube video to a fresh temp dir. Caller must rm `dir`. */
export async function download_youtube_video(video_id: string): Promise<{ file_path: string; dir: string }> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "yt-auto-post-"));
    const bin = (process.env.YT_DLP_PATH || "").trim() || "yt-dlp";
    const ffmpeg = resolve_ffmpeg_bin();
    const args = [
        "-f", "bv*[ext=mp4][height<=1080]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b",
        "--merge-output-format", "mp4",
        "--no-playlist",
        "--no-progress",
        "--no-warnings",
        "--max-filesize", "800M",
        "-o", path.join(dir, "%(id)s.%(ext)s"),
    ];
    if (ffmpeg && ffmpeg !== "ffmpeg") args.push("--ffmpeg-location", ffmpeg);
    const cookies = (process.env.YT_DLP_COOKIES || "").trim();
    if (cookies) args.push("--cookies", cookies);
    args.push(`https://www.youtube.com/watch?v=${video_id}`);

    dlog("download_start", { video_id, bin });
    try {
        await new Promise<void>((resolve, reject) => {
            const proc = spawn(bin, args, { windowsHide: true });
            let stderr = "";
            proc.stderr.on("data", d => { stderr = (stderr + d.toString()).slice(-4000); });
            const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error("yt-dlp timed out")); }, DOWNLOAD_TIMEOUT_MS);
            proc.on("error", (err: any) => {
                clearTimeout(timer);
                reject(err?.code === "ENOENT"
                    ? new Error("yt-dlp is not installed on the server — install it or set YT_DLP_PATH")
                    : err);
            });
            proc.on("close", code => {
                clearTimeout(timer);
                if (code === 0) resolve();
                else reject(new Error(`yt-dlp failed (exit ${code}): ${stderr.trim().split("\n").pop() ?? ""}`.slice(0, 400)));
            });
        });
        const file = (await fs.promises.readdir(dir)).find(f => f.startsWith(video_id) && f.endsWith(".mp4"));
        if (!file) throw new Error("yt-dlp finished but no MP4 was produced (is ffmpeg available?)");
        const file_path = path.join(dir, file);
        dlog("download_done", { video_id, bytes: (await fs.promises.stat(file_path)).size });
        return { file_path, dir };
    } catch (err) {
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
        throw err;
    }
}

// ── External downloader (preferred over yt-dlp when configured) ──────────
//
//   YT_DOWNLOADER_API_URL      POST endpoint of the downloader service.
//   YT_DOWNLOADER_API_KEY      optional — sent as `x-api-key`.
//   AUTO_POST_CALLBACK_URL     public URL of OUR callback
//                              (…/api/auto-post/youtube/download-callback).
//   AUTO_POST_CALLBACK_SECRET  shared secret the downloader must send back
//                              in the `x-callback-secret` header.

export function is_external_downloader_enabled(): boolean {
    return !!(process.env.YT_DOWNLOADER_API_URL || "").trim();
}

/** Ask the external downloader to fetch `video_id` into R2. Async — the
 *  result arrives later on our callback, matched by `job_id`. */
export async function request_external_download(job_id: string, video_id: string, cookies_r2_key: string | null = null): Promise<void> {
    const url = (process.env.YT_DOWNLOADER_API_URL || "").trim();
    const callback_url = (process.env.AUTO_POST_CALLBACK_URL || "").trim();
    if (!url) throw new Error("YT_DOWNLOADER_API_URL is not configured");
    if (!callback_url) throw new Error("AUTO_POST_CALLBACK_URL is not configured");
    const api_key = (process.env.YT_DOWNLOADER_API_KEY || "").trim();
    try {
        const res = await axios.post(url, {
            job_id,
            video_id,
            url: `https://www.youtube.com/watch?v=${video_id}`,
            callback_url,
            // R2 key of the user's uploaded cookies.txt (bot-check bypass).
            ...(cookies_r2_key ? { cookies_r2_key } : {}),
        }, {
            timeout: 30_000,
            headers: api_key ? { "x-api-key": api_key } : {},
        });
        dlog("external_download_requested", { job_id, video_id, status: res.status });
    } catch (err: any) {
        const detail = err?.response?.data?.message ?? err?.response?.data?.error ?? err?.message;
        throw new Error(`Downloader API failed${err?.response?.status ? ` (${err.response.status})` : ""}: ${detail}`);
    }
}

function clean_tags(raw: unknown, extra: string[]): string[] {
    const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,#]+/) : [];
    const seen = new Set<string>();
    const out: string[] = [];
    let total = 0;
    for (const t of [...list, ...extra]) {
        const tag = String(t ?? "").replace(/^#+/, "").replace(/[<>"]/g, "").trim();
        if (!tag || tag.length > 30 || seen.has(tag.toLowerCase())) continue;
        // YouTube caps total tag length at 500 chars (incl. separators).
        if (total + tag.length + 1 > 450) break;
        seen.add(tag.toLowerCase());
        out.push(tag);
        total += tag.length + 1;
    }
    return out;
}

function credit_block(c: CcVideoCandidate): string {
    const lines = [
        "───────────────",
        `🎥 Original video: "${c.title}" by ${c.channel_title}`,
        `🔗 ${c.url}`,
    ];
    // Only claim a licence the source actually has.
    if (c.license === "creativeCommon") {
        lines.push("📜 Licensed under Creative Commons Attribution (CC BY 3.0) — https://creativecommons.org/licenses/by/3.0/");
    } else {
        lines.push("📜 All rights belong to the original creator.");
    }
    return lines.join("\n");
}

/** AI title/description/tags for the re-upload, with mandatory CC credit. */
export async function generate_youtube_metadata(
    c: CcVideoCandidate,
    topic: YtAutoPostTopic,
): Promise<YtGeneratedMetadata> {
    const is_short = c.duration_sec <= 180;
    let title = "";
    let body = "";
    let hashtags: string[] = [];
    let tags: unknown = [];

    try {
        const prompt = `You write metadata for a YouTube ${is_short ? "Short" : "video"} in the niche "${topic.label}".
We are re-uploading ${c.license === "creativeCommon" ? "a Creative-Commons" : "another creator's"} video (credited). Original title: "${c.title}"
Original description (may be empty/noisy): "${c.description.replace(/\s+/g, " ").slice(0, 600)}"

Write fresh, click-worthy metadata in simple English:
- title: max 80 chars, curiosity-driven, 1–2 fitting emojis, no clickbait lies, no ALL CAPS.
- body: 2–4 short lines describing the video, each starting with an emoji. Under 400 chars. No links.
- hashtags: 5–8 hashtags relevant to the video.
- tags: 10–15 short search keywords (no # sign).
Do NOT claim we filmed it. Do NOT invent facts beyond what the title/description say.
Return ONLY JSON: {"title": "...", "body": "line1\\nline2", "hashtags": ["#a"], "tags": ["a"]}`;
        const parsed = await gemini_json(prompt);
        title = String(parsed?.title ?? "").trim();
        body = String(parsed?.body ?? "").replace(/\\n/g, "\n").trim();
        hashtags = (Array.isArray(parsed?.hashtags) ? parsed.hashtags : [])
            .map((h: any) => `#${String(h).replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, "")}`)
            .filter((h: string) => h.length > 1);
        tags = parsed?.tags;
    } catch (err: any) {
        dlog("metadata_ai_failed", { video_id: c.video_id, error: err?.message });
    }

    if (!title) title = `${topic.emoji} ${c.title}`.trim();
    if (!body) body = `${topic.emoji} ${c.title}`;
    if (is_short && !hashtags.some(h => h.toLowerCase() === "#shorts")) hashtags.push("#Shorts");
    hashtags = Array.from(new Set(hashtags)).slice(0, 10);

    const description = [body, hashtags.join(" "), credit_block(c)].filter(Boolean).join("\n\n").slice(0, 4900);
    return {
        title: title.slice(0, 100),
        description,
        tags: clean_tags(tags, [topic.label, ...(is_short ? ["shorts"] : [])]),
    };
}
