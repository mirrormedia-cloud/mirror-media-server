import type { FastifyRequest } from "fastify";
import fs from "fs";
import { randomUUID, timingSafeEqual } from "crypto";
import moment from "moment-timezone";
import { Op } from "sequelize";
import { AutoPostConfig, AutoPostLog, SocialAccount } from "../../db/models";
import type { AutoPostFrequency, AutoPostPlatform } from "../../db/models/social/auto_post_config";
import { success, error } from "../../shared/http/response";
import { HttpStatus } from "../../shared/http/status";
import { is_platform_allowed_for_user } from "../../shared/platform_access";
import { generate_thought_post, post_text_to_facebook } from "../../services/social/auto_post_generator.service";
import {
    YT_AUTO_POST_TOPICS, YT_CATEGORIES, get_yt_topic, find_viral_cc_videos, pick_order, YtAutoPostTopic,
    download_youtube_video, generate_youtube_metadata, CcVideoCandidate,
    is_external_downloader_enabled, request_external_download,
} from "../../services/social/youtube_auto_post.service";
import { upload_video_to_youtube } from "../../services/social/youtube_upload.service";
import { get_public_url, generate_read_signed_url } from "../../services/storage/r2_storage.service";
import { sendPushToUser } from "../../services/notification/firebase-notification.service";
import { cookies_dto, mark_youtube_cookies_expired } from "./yt_cookies.service";

const FREQUENCIES: AutoPostFrequency[] = ["every_day", "every_week", "every_month"];
const PLATFORMS: AutoPostPlatform[] = ["facebook", "youtube"];
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_POSTS_PER_DAY = 10;
/** YouTube: how many candidates to try when a download fails. */
const YT_MAX_DOWNLOAD_ATTEMPTS = 3;
/** External downloader must call back within this window or the log fails. */
const YT_DOWNLOAD_TIMEOUT_MS = Math.max(5, Number(process.env.YT_DOWNLOAD_TIMEOUT_MIN ?? 60)) * 60_000;
/** A "publishing" row older than this was interrupted (e.g. server restart). */
const YT_PUBLISH_STALE_MS = 3 * 60 * 60_000;
/** Statuses whose source video counts as "used" (never picked again). */
const YT_USED_STATUSES = ["posted", "downloading", "publishing"];

const PLATFORM_LABEL: Record<AutoPostPlatform, string> = { facebook: "Facebook", youtube: "YouTube" };
const ACCOUNT_NOUN: Record<AutoPostPlatform, string> = { facebook: "Facebook Page", youtube: "YouTube channel" };

// ── helpers ──────────────────────────────────────────────────────────────

function parse_platform(raw: unknown): AutoPostPlatform | null {
    const p = String(raw ?? "facebook").toLowerCase() as AutoPostPlatform;
    return PLATFORMS.includes(p) ? p : null;
}

/** YouTube topics for a config: `topics`, else legacy single `topic`. Only valid ids. */
/** The user's custom topics stored on the YouTube config. */
export function custom_list(c: Pick<AutoPostConfig, "custom_topics"> | null | undefined): YtAutoPostTopic[] {
    return Array.isArray(c?.custom_topics) ? (c!.custom_topics as YtAutoPostTopic[]) : [];
}

/** Built-in + custom topics for the UI. */
export function topic_catalog(c: Pick<AutoPostConfig, "custom_topics">) {
    return [
        ...YT_AUTO_POST_TOPICS.map(t => ({ id: t.id, label: t.label, emoji: t.emoji, custom: false as const })),
        ...custom_list(c).map(t => ({ id: t.id, label: t.label, emoji: t.emoji, custom: true as const, query: t.query, category_id: t.category_id })),
    ];
}

function effective_topics(c: Pick<AutoPostConfig, "topics" | "topic" | "custom_topics">): string[] {
    const raw = c.topics?.length ? c.topics : c.topic ? [c.topic] : [];
    const custom = custom_list(c);
    return Array.from(new Set(raw)).filter(id => !!get_yt_topic(id, custom));
}

function config_dto(c: AutoPostConfig) {
    return {
        id: c.id,
        platform: (c.platform ?? "facebook") as AutoPostPlatform,
        enabled: !!c.enabled,
        social_account_id: c.social_account_id ?? null,
        topic: c.topic ?? null,
        topics: effective_topics(c),
        creative_commons_only: c.creative_commons_only !== false,
        frequency: c.frequency ?? "every_day",
        post_times: c.post_times ?? [],
        weekdays: c.weekdays ?? [],
        month_days: c.month_days ?? [],
        timezone: c.timezone ?? "UTC",
        auto_generate: true,
        enabled_at: c.enabled_at ?? null,
        cookies: c.platform === "youtube" ? cookies_dto(c) : null,
        updatedAt: (c as any).updatedAt,
    };
}

function post_url(l: AutoPostLog): string | null {
    if (!l.platform_post_id) return null;
    return l.platform === "youtube"
        ? `https://www.youtube.com/watch?v=${l.platform_post_id}`
        : `https://www.facebook.com/${l.platform_post_id}`;
}

function log_dto(l: AutoPostLog) {
    return {
        id: l.id,
        platform: l.platform ?? "facebook",
        slot_key: l.slot_key,
        title: l.title ?? null,
        content: l.content ?? null,
        topic: l.topic ?? null,
        source_video_id: l.source_video_id ?? null,
        source_title: l.source_title ?? null,
        source_channel: l.source_channel ?? null,
        source_license: l.source_license ?? null,
        source_url: l.source_video_id ? `https://www.youtube.com/watch?v=${l.source_video_id}` : null,
        r2_key: l.r2_key ?? null,
        status: l.status,
        platform_post_id: l.platform_post_id ?? null,
        post_url: post_url(l),
        error_message: l.error_message ?? null,
        posted_at: l.posted_at ?? null,
        createdAt: (l as any).createdAt,
    };
}

function candidate_dto(c: CcVideoCandidate) {
    return {
        video_id: c.video_id,
        title: c.title,
        channel_title: c.channel_title,
        published_at: c.published_at,
        duration_sec: c.duration_sec,
        view_count: c.view_count,
        views_per_hour: c.views_per_hour,
        thumbnail_url: c.thumbnail_url,
        url: c.url,
        license: c.license,
    };
}

async function connected_accounts(user_id: string, platform: AutoPostPlatform) {
    return SocialAccount.findAll({
        where: { user_id, platform, status: "connected" } as any,
        order: [["createdAt", "ASC"]],
    });
}

function account_dto(a: SocialAccount) {
    return {
        id: a.id,
        page_id: a.page_id ?? null,
        page_name: a.page_name ?? a.account_name ?? null,
        channel_id: a.channel_id ?? null,
        name: a.page_name ?? a.account_name ?? a.channel_id ?? a.page_id ?? null,
    };
}

/** The configured account if still connected, else the first connected one. */
export async function resolve_account(user_id: string, platform: AutoPostPlatform, preferred_id: string | null | undefined) {
    const accounts = await connected_accounts(user_id, platform);
    return accounts.find(a => a.id === preferred_id) ?? accounts[0] ?? null;
}

/** Back-compat alias. */
export const resolve_fb_account = (user_id: string, preferred_id: string | null | undefined) =>
    resolve_account(user_id, "facebook", preferred_id);

async function get_or_create_config(user_id: string, platform: AutoPostPlatform) {
    const [row] = await AutoPostConfig.findOrCreate({
        where: { user_id, platform } as any,
        defaults: {
            user_id, platform, enabled: false, frequency: "every_day", post_times: ["10:00"], timezone: "UTC",
            topic: platform === "youtube" ? YT_AUTO_POST_TOPICS[0]!.id : null,
            topics: platform === "youtube" ? [YT_AUTO_POST_TOPICS[0]!.id] : null,
            creative_commons_only: true,
        } as any,
    });
    return row;
}

// ── runners ──────────────────────────────────────────────────────────────

async function run_facebook(log: AutoPostLog, user_id: string, account: SocialAccount) {
    const recent = await AutoPostLog.findAll({
        where: { user_id, platform: "facebook", status: "posted" } as any,
        order: [["createdAt", "DESC"]],
        limit: 8,
        attributes: ["content"],
    });
    const thought = await generate_thought_post(recent.map(r => r.content ?? ""));
    await log.update({ content: thought.message } as any);

    const { post_id } = await post_text_to_facebook(account, thought.message);
    await log.update({ status: "posted", platform_post_id: post_id, posted_at: new Date(), error_message: null } as any);
}

/** Source video ids already posted / in flight for this user. */
async function used_source_ids(user_id: string): Promise<Set<string>> {
    const used = await AutoPostLog.findAll({
        where: { user_id, platform: "youtube", status: { [Op.in]: YT_USED_STATUSES } } as any,
        attributes: ["source_video_id"],
    });
    return new Set(used.map(u => u.source_video_id).filter((v): v is string => !!v));
}

type YtTopic = NonNullable<ReturnType<typeof get_yt_topic>>;

/**
 * Topics in the order to try for the next slot: round-robin starting after
 * the topic of the user's most recent YouTube post, so selected topics
 * take turns. Later entries are fallbacks if a topic has nothing new.
 */
async function topic_rotation(user_id: string, topic_ids: string[], custom: YtAutoPostTopic[] = []): Promise<YtTopic[]> {
    const topics = topic_ids.map(id => get_yt_topic(id, custom)).filter((t): t is YtTopic => !!t);
    if (topics.length <= 1) return topics;
    const last = await AutoPostLog.findOne({
        where: {
            user_id, platform: "youtube",
            topic: { [Op.in]: topics.map(t => t.id) },
            status: { [Op.in]: YT_USED_STATUSES },
        } as any,
        order: [["createdAt", "DESC"]],
        attributes: ["topic"],
    });
    const start = last ? topics.findIndex(t => t.id === last.topic) + 1 : 0;
    return topics.map((_, i) => topics[(start + i) % topics.length]!);
}

/**
 * Atomically claim `c` for this log. The partial unique index
 * (user_id, source_video_id) over posted/downloading/publishing makes a
 * second claim of the same video fail even across concurrent runs.
 */
async function claim_source(log: AutoPostLog, c: CcVideoCandidate, topic: YtTopic): Promise<boolean> {
    try {
        await log.update({
            topic: topic.id,
            source_video_id: c.video_id,
            source_title: c.title.slice(0, 2000),
            source_channel: c.channel_title.slice(0, 200),
            source_license: c.license,
            status: "downloading",
            download_requested_at: new Date(),
        } as any);
        return true;
    } catch (err: any) {
        if (err?.name === "SequelizeUniqueConstraintError") {
            await log.reload();
            return false;
        }
        throw err;
    }
}

/** Undo a claim (download failed) so the video can be tried again later. */
async function release_source(log: AutoPostLog) {
    await log.update({
        status: "pending", source_video_id: null, source_title: null,
        source_channel: null, source_license: null, download_requested_at: null,
    } as any);
}

async function save_metadata(log: AutoPostLog, c: CcVideoCandidate, topic: YtTopic) {
    const meta = await generate_youtube_metadata(c, topic);
    await log.update({ title: meta.title, content: meta.description, tags: meta.tags } as any);
    return meta;
}

async function run_youtube(log: AutoPostLog, user_id: string, account: SocialAccount) {
    const cfg = await AutoPostConfig.findOne({ where: { user_id, platform: "youtube" } as any });
    if (!cfg) throw new Error("YouTube Auto Post is not configured");
    const order = await topic_rotation(user_id, effective_topics(cfg), custom_list(cfg));
    if (!order.length) throw new Error("Pick at least one topic for YouTube Auto Post");
    const cc_only = cfg.creative_commons_only !== false;
    const external = is_external_downloader_enabled();

    // Never re-post (or double-queue) a source video for this user.
    const exclude = await used_source_ids(user_id);
    const errors: string[] = [];
    const searched: string[] = [];

    for (const topic of order) {
        const candidates = pick_order(await find_viral_cc_videos(account, topic, exclude, { cc_only }));
        searched.push(topic.label);
        if (!candidates.length) continue;

        for (const c of candidates.slice(0, external ? candidates.length : YT_MAX_DOWNLOAD_ATTEMPTS)) {
            if (!(await claim_source(log, c, topic))) { exclude.add(c.video_id); continue; }

            // External downloader: hand off; `youtube_download_callback`
            // finishes once the R2 key arrives.
            if (external) {
                await save_metadata(log, c, topic);
                await request_external_download(log.id, c.video_id, cfg.cookies_r2_key ?? null);
                return;
            }

            // Local yt-dlp.
            let download: { file_path: string; dir: string };
            try {
                download = await download_youtube_video(c.video_id);
            } catch (err: any) {
                errors.push(`${c.video_id}: ${err?.message ?? err}`);
                await release_source(log);
                if (/not installed/i.test(err?.message ?? "")) throw new Error(`Download failed — ${errors.join(" | ")}`.slice(0, 500));
                continue;
            }
            try {
                const meta = await save_metadata(log, c, topic);
                const res = await upload_video_to_youtube({
                    account,
                    local_file_path: download.file_path,
                    local_mime_type: "video/mp4",
                    title: meta.title,
                    description: meta.description,
                    tags: meta.tags,
                    privacy_status: "public",
                    category_id: topic.category_id,
                });
                await log.update({ status: "posted", platform_post_id: res.video_id, posted_at: new Date(), error_message: null } as any);
            } finally {
                await fs.promises.rm(download.dir, { recursive: true, force: true }).catch(() => {});
            }
            return;
        }
    }

    if (errors.length) throw new Error(`Download failed — ${errors.join(" | ")}`.slice(0, 500));
    throw new Error(`No new ${cc_only ? "Creative-Commons " : ""}videos found in: ${searched.join(", ")}`);
}

export interface RunAutoPostInput {
    user_id: string;
    platform: AutoPostPlatform;
    slot_key: string;
    social_account_id: string | null | undefined;
    topic?: string | null | undefined;
}

/**
 * Run one Auto Post attempt for `platform`, recorded under `slot_key`.
 * Returns null when the slot was already claimed (unique index) — the
 * caller treats that as "skipped".
 */
export async function run_auto_post(input: RunAutoPostInput) {
    const { user_id, platform, slot_key } = input;
    let log: AutoPostLog;
    try {
        log = await AutoPostLog.create({ user_id, platform, slot_key, status: "pending" } as any);
    } catch (err: any) {
        if (err?.name === "SequelizeUniqueConstraintError") return null;
        throw err;
    }

    try {
        const account = await resolve_account(user_id, platform, input.social_account_id);
        if (!account) throw new Error(`No connected ${ACCOUNT_NOUN[platform]} — connect ${PLATFORM_LABEL[platform]} in Social Accounts`);
        await log.update({ social_account_id: account.id } as any);

        if (platform === "youtube") await run_youtube(log, user_id, account);
        else await run_facebook(log, user_id, account);
    } catch (err: any) {
        const msg = err?.errors?.[0]?.message ?? err?.message ?? String(err);
        await log.update({ status: "failed", error_message: String(msg).slice(0, 500) } as any);
    }
    return log;
}

/** Push a failure notification for an auto-post log (never throws). */
export async function notify_auto_post_failed(log: AutoPostLog) {
    const label = PLATFORM_LABEL[(log.platform ?? "facebook") as AutoPostPlatform] ?? "Auto";
    try {
        await sendPushToUser({
            user_id: log.user_id!,
            title: "Auto Post Failed",
            body: `${label} auto post (${log.slot_key}) failed: ${(log.error_message ?? "unknown error").slice(0, 160)}`,
            type: "error",
            module: "auto_post",
            event_type: "auto_post_failed",
            related_id: log.id,
            redirect_url: `/dashboard/auto-post?platform=${log.platform ?? "facebook"}`,
        });
    } catch (e) { console.log("Error:- auto post push", e); }
}

async function fail_log(log: AutoPostLog, message: string) {
    await log.update({ status: "failed", error_message: message.slice(0, 500) } as any);
    await notify_auto_post_failed(log);
}

/** Second half of the external-downloader flow: R2 object → YouTube. */
async function publish_youtube_from_r2(log_id: string) {
    const log = await AutoPostLog.findByPk(log_id);
    if (!log || log.status !== "publishing" || !log.r2_key) return;
    try {
        const account = await resolve_account(log.user_id!, "youtube", log.social_account_id);
        if (!account) throw new Error("No connected YouTube channel — connect YouTube in Social Accounts");
        const cfg = await AutoPostConfig.findOne({ where: { user_id: log.user_id, platform: "youtube" } as any, attributes: ["custom_topics"] });
        const topic = get_yt_topic(log.topic, custom_list(cfg));
        const file_url = get_public_url(log.r2_key)
            ?? await generate_read_signed_url({ key: log.r2_key, expires_in: 6 * 60 * 60 });
        const res = await upload_video_to_youtube({
            account,
            file_url,
            title: log.title || log.source_title || "Video",
            description: log.content ?? "",
            tags: log.tags ?? [],
            privacy_status: "public",
            category_id: topic?.category_id,
        });
        await log.update({
            status: "posted", platform_post_id: res.video_id, posted_at: new Date(),
            error_message: null, social_account_id: account.id,
        } as any);
        console.log(`[auto-post] yt_published ${JSON.stringify({ log_id, video_id: res.video_id, r2_key: log.r2_key })}`);
    } catch (err: any) {
        const msg = err?.errors?.[0]?.message ?? err?.message ?? String(err);
        await fail_log(log, `YouTube upload failed: ${msg}`);
    }
}

/**
 * Fail YouTube logs whose downloader never called back, and "publishing"
 * rows interrupted by a restart. Called from the YouTube cron tick.
 */
export async function expire_stale_youtube_jobs(): Promise<number> {
    const now = Date.now();
    const stale = await AutoPostLog.findAll({
        where: {
            platform: "youtube",
            [Op.or]: [
                { status: "downloading", download_requested_at: { [Op.lt]: new Date(now - YT_DOWNLOAD_TIMEOUT_MS) } },
                { status: "publishing", updatedAt: { [Op.lt]: new Date(now - YT_PUBLISH_STALE_MS) } },
            ],
        } as any,
    });
    for (const log of stale) {
        await fail_log(log, log.status === "downloading"
            ? `Downloader did not call back within ${Math.round(YT_DOWNLOAD_TIMEOUT_MS / 60_000)} min`
            : "Upload was interrupted (server restart?) — use Post now to retry");
    }
    return stale.length;
}

function secrets_match(given: string, expected: string): boolean {
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * PUBLIC — called by the external downloader once the source video is in
 * R2. Auth: `x-callback-secret` header must equal AUTO_POST_CALLBACK_SECRET.
 *
 * Body: { job_id, r2_key }  on success
 *       { job_id, status: "failed", error }  on failure
 * (`log_id` / `key` / `error_message` accepted as aliases.)
 *
 * Replies 202 immediately; the YouTube upload runs in the background.
 * Idempotent — a repeated callback for the same job is ignored.
 */
export async function youtube_download_callback(req: FastifyRequest) {
    const expected = (process.env.AUTO_POST_CALLBACK_SECRET || "").trim();
    if (!expected) return error(HttpStatus.SERVICE_UNAVAILABLE, "Callback secret is not configured");
    const given = String((req.headers["x-callback-secret"] as string | undefined) ?? "");
    if (!secrets_match(given, expected)) return error(HttpStatus.UNAUTHORIZED, "Invalid callback secret");

    const body = (req.body ?? {}) as Record<string, any>;
    const job_id = String(body.job_id ?? body.log_id ?? "").trim();
    const r2_key = String(body.r2_key ?? body.key ?? "").trim().replace(/^\/+/, "");
    const failed = String(body.status ?? "").toLowerCase() === "failed" || !!(body.error ?? body.error_message);
    if (!job_id) return error(HttpStatus.BAD_REQUEST, "job_id is required", "job_id");

    const log = await AutoPostLog.findByPk(job_id).catch(() => null);
    if (!log || log.platform !== "youtube") return error(HttpStatus.NOT_FOUND, "Job not found", "job_id");
    if (log.status !== "downloading") {
        return success("Already handled", { job_id, status: log.status });
    }

    if (failed || !r2_key) {
        const reason = String(body.error ?? body.error_message ?? "no r2_key returned");
        // Downloader says YouTube rejected the cookies we sent → flag them so
        // the UI asks for a fresh file.
        if (/cookies were sent but rejected/i.test(reason)) {
            await mark_youtube_cookies_expired(log.user_id!, "YouTube rejected the cookies (expired or signed out)");
        }
        await fail_log(log, `Download failed: ${reason}`);
        return success("Marked as failed", { job_id, status: "failed" });
    }

    // Atomic claim so two concurrent callbacks can't both upload.
    const [claimed] = await AutoPostLog.update(
        { status: "publishing", r2_key } as any,
        { where: { id: job_id, status: "downloading" } as any },
    );
    if (!claimed) return success("Already handled", { job_id });

    void publish_youtube_from_r2(job_id).catch(err => console.log("Error:- publish_youtube_from_r2", err));
    return success("Accepted — publishing to YouTube", { job_id, status: "publishing" }, 202);
}

// ── handlers ─────────────────────────────────────────────────────────────

export async function get_auto_post(req: FastifyRequest) {
    const user_id = (req as any).userId;
    if (!user_id) return error(HttpStatus.UNAUTHORIZED, "Not authenticated");
    const platform = parse_platform((req.query as any)?.platform);
    if (!platform) return error(HttpStatus.BAD_REQUEST, "Invalid platform", "platform");

    const [config, accounts, logs] = await Promise.all([
        get_or_create_config(user_id, platform),
        connected_accounts(user_id, platform),
        AutoPostLog.findAll({ where: { user_id, platform } as any, order: [["createdAt", "DESC"]], limit: 30 }),
    ]);
    const account_list = accounts.map(account_dto);
    return success("Auto post settings", {
        platform,
        config: config_dto(config),
        accounts: account_list,
        connected: accounts.length > 0,
        topics: platform === "youtube" ? topic_catalog(config) : [],
        categories: platform === "youtube" ? YT_CATEGORIES : [],
        // Back-compat for Facebook-only clients.
        facebook_accounts: platform === "facebook" ? account_list : [],
        facebook_connected: platform === "facebook" && accounts.length > 0,
        logs: logs.map(log_dto),
    });
}

interface SaveBody {
    platform?: AutoPostPlatform;
    enabled?: boolean;
    social_account_id?: string | null;
    topic?: string | null;
    topics?: string[];
    creative_commons_only?: boolean;
    frequency?: AutoPostFrequency;
    post_times?: string[];
    weekdays?: number[];
    month_days?: number[];
    timezone?: string;
}

export async function save_auto_post(req: FastifyRequest) {
    const user_id = (req as any).userId;
    if (!user_id) return error(HttpStatus.UNAUTHORIZED, "Not authenticated");
    const body = (req.body ?? {}) as SaveBody;
    const platform = parse_platform(body.platform);
    if (!platform) return error(HttpStatus.BAD_REQUEST, "Invalid platform", "platform");
    const config = await get_or_create_config(user_id, platform);

    const patch: Record<string, any> = {};

    if (body.frequency !== undefined) {
        if (!FREQUENCIES.includes(body.frequency)) return error(HttpStatus.BAD_REQUEST, "Invalid frequency", "frequency");
        patch.frequency = body.frequency;
    }
    if (body.post_times !== undefined) {
        const times = Array.isArray(body.post_times) ? body.post_times : [];
        if (times.length < 1 || times.length > MAX_POSTS_PER_DAY) {
            return error(HttpStatus.BAD_REQUEST, `Post count must be between 1 and ${MAX_POSTS_PER_DAY}`, "post_times");
        }
        if (times.some(t => !HHMM_RE.test(t))) return error(HttpStatus.BAD_REQUEST, "Post times must be HH:MM (24h)", "post_times");
        patch.post_times = Array.from(new Set(times)).sort();
    }
    if (body.weekdays !== undefined) {
        patch.weekdays = Array.from(new Set((body.weekdays ?? []).map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))).sort();
    }
    if (body.month_days !== undefined) {
        patch.month_days = Array.from(new Set((body.month_days ?? []).map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 31))).sort((a, b) => a - b);
    }
    if (body.timezone !== undefined) {
        if (!moment.tz.zone(body.timezone)) return error(HttpStatus.BAD_REQUEST, "Invalid timezone", "timezone");
        patch.timezone = body.timezone;
    }
    if (platform === "youtube") {
        // `topics` (multi) wins; single `topic` kept for old clients.
        const incoming = body.topics !== undefined
            ? (Array.isArray(body.topics) ? body.topics : [])
            : body.topic !== undefined ? (body.topic ? [body.topic] : []) : null;
        if (incoming) {
            const ids = Array.from(new Set(incoming.map(String)));
            const bad = ids.filter(id => !get_yt_topic(id, custom_list(config)));
            if (bad.length) return error(HttpStatus.BAD_REQUEST, `Unknown topic: ${bad.join(", ")}`, "topics");
            patch.topics = ids;
            patch.topic = ids[0] ?? null;
        }
        if (body.creative_commons_only !== undefined) patch.creative_commons_only = !!body.creative_commons_only;
    }
    if (body.social_account_id !== undefined) {
        if (body.social_account_id) {
            const acc = await SocialAccount.findOne({ where: { id: body.social_account_id, user_id, platform } as any });
            if (!acc) return error(HttpStatus.BAD_REQUEST, `${ACCOUNT_NOUN[platform]} not found`, "social_account_id");
        }
        patch.social_account_id = body.social_account_id || null;
    }

    const next_frequency = patch.frequency ?? config.frequency;
    const next_weekdays: number[] = patch.weekdays ?? config.weekdays ?? [];
    const next_month_days: number[] = patch.month_days ?? config.month_days ?? [];
    const next_topics = effective_topics({
        topics: patch.topics !== undefined ? patch.topics : config.topics,
        topic: patch.topic !== undefined ? patch.topic : config.topic,
        custom_topics: config.custom_topics,
    });
    const will_enable = body.enabled ?? config.enabled;

    if (will_enable) {
        if (next_frequency === "every_week" && next_weekdays.length === 0) {
            return error(HttpStatus.BAD_REQUEST, "Pick at least one weekday", "weekdays");
        }
        if (next_frequency === "every_month" && next_month_days.length === 0) {
            return error(HttpStatus.BAD_REQUEST, "Pick at least one day of month", "month_days");
        }
        if (platform === "youtube" && !next_topics.length) {
            return error(HttpStatus.BAD_REQUEST, "Pick at least one topic", "topics");
        }
    }

    if (body.enabled !== undefined) {
        if (body.enabled) {
            if (!(await is_platform_allowed_for_user(user_id, platform))) {
                return error(HttpStatus.FORBIDDEN, `${PLATFORM_LABEL[platform]} is not available for this account`);
            }
            const account = await resolve_account(user_id, platform, patch.social_account_id ?? config.social_account_id);
            if (!account) return error(HttpStatus.BAD_REQUEST, `Connect a ${ACCOUNT_NOUN[platform]} before turning on Auto Post`, "enabled");
            if (!config.enabled) patch.enabled_at = new Date();
        }
        patch.enabled = !!body.enabled;
    }

    await config.update(patch);
    return success("Auto post settings saved", config_dto(config));
}

/**
 * Preview without posting.
 *   facebook → a sample AI thought.
 *   youtube  → the Creative-Commons video that would be picked right now
 *              (no download) + the AI title/description it would get.
 */
export async function preview_auto_post(req: FastifyRequest) {
    const user_id = (req as any).userId;
    if (!user_id) return error(HttpStatus.UNAUTHORIZED, "Not authenticated");
    const body = (req.body ?? {}) as { platform?: string; topic?: string; topics?: string[]; creative_commons_only?: boolean };
    const platform = parse_platform(body.platform);
    if (!platform) return error(HttpStatus.BAD_REQUEST, "Invalid platform", "platform");

    if (platform === "facebook") {
        try {
            const thought = await generate_thought_post();
            return success("Preview generated", { message: thought.message, topic: thought.topic });
        } catch (err: any) {
            return error(HttpStatus.SERVICE_UNAVAILABLE, err?.message ?? "AI generation failed");
        }
    }

    const config = await get_or_create_config(user_id, platform);
    // Unsaved UI state may be passed in; else the saved settings.
    const topic_ids = effective_topics({
        topics: Array.isArray(body.topics) ? body.topics : body.topic ? [body.topic] : config.topics,
        topic: config.topic,
        custom_topics: config.custom_topics,
    });
    if (!topic_ids.length) return error(HttpStatus.BAD_REQUEST, "Pick at least one topic", "topics");
    const cc_only = body.creative_commons_only ?? (config.creative_commons_only !== false);
    // search.list needs an authenticated client — use the user's channel.
    const account = await resolve_account(user_id, platform, config.social_account_id);
    if (!account) return error(HttpStatus.BAD_REQUEST, "Connect a YouTube channel first");
    try {
        const exclude = await used_source_ids(user_id);
        let topic: YtTopic | null = null;
        let candidates: CcVideoCandidate[] = [];
        // Same rotation the next real post would use.
        for (const t of await topic_rotation(user_id, topic_ids, custom_list(config))) {
            candidates = await find_viral_cc_videos(account, t, exclude, { cc_only });
            if (candidates.length) { topic = t; break; }
        }
        if (!topic || !candidates.length) {
            return error(HttpStatus.NOT_FOUND, `No new ${cc_only ? "Creative-Commons " : ""}videos found in the selected topics`);
        }
        const chosen = pick_order(candidates)[0]!;
        const meta = await generate_youtube_metadata(chosen, topic);
        return success("Preview generated", {
            message: `${meta.title}\n\n${meta.description}`,
            topic: topic.label,
            title: meta.title,
            description: meta.description,
            tags: meta.tags,
            video: candidate_dto(chosen),
            alternatives: candidates.slice(0, 6).filter(c => c.video_id !== chosen.video_id).map(candidate_dto),
        });
    } catch (err: any) {
        return error(HttpStatus.SERVICE_UNAVAILABLE, err?.message ?? "Preview failed");
    }
}

/** Run one post immediately (outside the schedule). */
export async function post_now_auto_post(req: FastifyRequest) {
    const user_id = (req as any).userId;
    if (!user_id) return error(HttpStatus.UNAUTHORIZED, "Not authenticated");
    const platform = parse_platform((req.body as any)?.platform);
    if (!platform) return error(HttpStatus.BAD_REQUEST, "Invalid platform", "platform");
    if (!(await is_platform_allowed_for_user(user_id, platform))) {
        return error(HttpStatus.FORBIDDEN, `${PLATFORM_LABEL[platform]} is not available for this account`);
    }
    const config = await get_or_create_config(user_id, platform);
    const account = await resolve_account(user_id, platform, config.social_account_id);
    if (!account) return error(HttpStatus.BAD_REQUEST, `Connect a ${ACCOUNT_NOUN[platform]} first`);
    if (platform === "youtube" && !effective_topics(config).length) return error(HttpStatus.BAD_REQUEST, "Pick and save at least one topic first");

    const log = await run_auto_post({
        user_id, platform, slot_key: `manual:${randomUUID()}`,
        social_account_id: config.social_account_id, topic: config.topic,
    });
    if (!log) return error(HttpStatus.CONFLICT, "Post already in progress");
    if (log.status === "downloading") {
        return success("Video download started — it will be published to YouTube when ready", log_dto(log), 202);
    }
    if (log.status !== "posted") return error(HttpStatus.BAD_GATEWAY, log.error_message ?? "Post failed", undefined, { log: log_dto(log) });
    return success(`Posted to ${PLATFORM_LABEL[platform]}`, log_dto(log));
}

// ── custom YouTube topics ────────────────────────────────────────────────

const MAX_CUSTOM_TOPICS = 30;

interface CustomTopicBody {
    label?: string;
    query?: string;
    emoji?: string;
    category_id?: string;
}

/** Validate + normalise a custom topic body. Returns an error string or the clean fields. */
function clean_custom_topic(body: CustomTopicBody, existing?: YtAutoPostTopic) {
    const label = String(body.label ?? existing?.label ?? "").replace(/\s+/g, " ").trim();
    if (label.length < 2 || label.length > 40) return { error: "Topic name must be 2–40 characters", field: "label" } as const;
    // Search phrase defaults to the name.
    const query = String(body.query ?? existing?.query ?? label).replace(/\s+/g, " ").trim() || label;
    if (query.length < 2 || query.length > 100) return { error: "Search phrase must be 2–100 characters", field: "query" } as const;
    const emoji = String(body.emoji ?? existing?.emoji ?? "🏷️").trim().slice(0, 8) || "🏷️";
    const category_id = String(body.category_id ?? existing?.category_id ?? "22");
    if (!YT_CATEGORIES.some(c => c.id === category_id)) return { error: "Unknown category", field: "category_id" } as const;
    return { value: { label, query, emoji, category_id } } as const;
}

async function youtube_config_for(req: FastifyRequest) {
    const user_id = (req as any).userId;
    if (!user_id) return null;
    return get_or_create_config(user_id, "youtube");
}

function topics_response(config: AutoPostConfig, message: string, extra: Record<string, any> = {}) {
    return success(message, { topics: topic_catalog(config), config: config_dto(config), ...extra });
}

/** POST /api/auto-post/youtube/topics — add a custom topic (auto-selected). */
export async function add_custom_topic(req: FastifyRequest) {
    const config = await youtube_config_for(req);
    if (!config) return error(HttpStatus.UNAUTHORIZED, "Not authenticated");
    const list = custom_list(config);
    if (list.length >= MAX_CUSTOM_TOPICS) return error(HttpStatus.BAD_REQUEST, `You can add up to ${MAX_CUSTOM_TOPICS} custom topics`);

    const parsed = clean_custom_topic((req.body ?? {}) as CustomTopicBody);
    if ("error" in parsed) return error(HttpStatus.BAD_REQUEST, parsed.error!, parsed.field);
    const all = [...YT_AUTO_POST_TOPICS, ...list];
    if (all.some(t => t.label.toLowerCase() === parsed.value.label.toLowerCase())) {
        return error(HttpStatus.CONFLICT, "A topic with this name already exists", "label");
    }

    const topic: YtAutoPostTopic = { id: `custom_${randomUUID().replace(/-/g, "").slice(0, 12)}`, ...parsed.value };
    const selected = effective_topics(config);
    await config.update({
        custom_topics: [...list, topic],
        // Select the new topic straight away.
        topics: [...selected, topic.id],
        topic: selected[0] ?? topic.id,
    } as any);
    return topics_response(config, "Topic added", { topic });
}

/** PUT /api/auto-post/youtube/topics/:id — edit a custom topic. */
export async function update_custom_topic(req: FastifyRequest) {
    const config = await youtube_config_for(req);
    if (!config) return error(HttpStatus.UNAUTHORIZED, "Not authenticated");
    const id = String((req.params as any)?.id ?? "");
    const list = custom_list(config);
    const existing = list.find(t => t.id === id);
    if (!existing) return error(HttpStatus.NOT_FOUND, "Custom topic not found");

    const parsed = clean_custom_topic((req.body ?? {}) as CustomTopicBody, existing);
    if ("error" in parsed) return error(HttpStatus.BAD_REQUEST, parsed.error!, parsed.field);
    const clash = [...YT_AUTO_POST_TOPICS, ...list].some(t => t.id !== id && t.label.toLowerCase() === parsed.value.label.toLowerCase());
    if (clash) return error(HttpStatus.CONFLICT, "A topic with this name already exists", "label");

    const updated: YtAutoPostTopic = { ...existing, ...parsed.value };
    await config.update({ custom_topics: list.map(t => (t.id === id ? updated : t)) } as any);
    return topics_response(config, "Topic updated", { topic: updated });
}

/** DELETE /api/auto-post/youtube/topics/:id — remove a custom topic (and deselect it). */
export async function delete_custom_topic(req: FastifyRequest) {
    const config = await youtube_config_for(req);
    if (!config) return error(HttpStatus.UNAUTHORIZED, "Not authenticated");
    const id = String((req.params as any)?.id ?? "");
    const list = custom_list(config);
    if (!list.some(t => t.id === id)) return error(HttpStatus.NOT_FOUND, "Custom topic not found");

    const topics = effective_topics(config).filter(t => t !== id);
    const patch: Record<string, any> = {
        custom_topics: list.filter(t => t.id !== id),
        topics,
        topic: topics[0] ?? null,
    };
    // Can't stay ON with nothing to post about.
    if (config.enabled && topics.length === 0) patch.enabled = false;
    await config.update(patch);
    return topics_response(config, patch.enabled === false ? "Topic deleted — Auto Post turned off (no topics left)" : "Topic deleted");
}
