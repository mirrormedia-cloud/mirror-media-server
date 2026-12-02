/**
 * YouTube cookies for the external downloader.
 *
 * Datacenter IPs (Render etc.) get YouTube's "Sign in to confirm you're not
 * a bot" check; yt-dlp passes it with cookies exported from a logged-in
 * browser. The user uploads cookies.txt here → we validate it, store it in
 * R2 under a random private key and keep only the key + display metadata
 * on the YouTube AutoPostConfig. Each download request carries the key;
 * the downloader fetches the file from R2.
 *
 * Cookie VALUES are never returned to the client or logged.
 */

import type { FastifyRequest } from "fastify";
import { randomBytes } from "crypto";
import { AutoPostConfig } from "../../db/models";
import { success, error } from "../../shared/http/response";
import { HttpStatus } from "../../shared/http/status";
import { upload_buffer_to_r2, delete_r2_object, is_r2_configured } from "../../services/storage/r2_storage.service";

/** Must match COOKIES_R2_PREFIX in yt-downloader. */
export const COOKIES_R2_PREFIX = "private/yt-cookies";
const MAX_COOKIES_BYTES = 512 * 1024;
const LOGIN_COOKIES = ["SID", "HSID", "SSID", "APISID", "SAPISID", "__Secure-1PSID", "__Secure-3PSID", "LOGIN_INFO"];

export interface CookiesMeta {
    file_name: string;
    uploaded_at: string;
    cookie_count: number;
    login_cookies: string[];
    /** Earliest expiry among the login cookies (ISO), null = session-only/unknown. */
    expires_at: string | null;
    status: "active" | "expired";
    expired_at?: string | null;
    expired_reason?: string | null;
}

/** Parse a Netscape cookies.txt; throws a user-readable error if unusable. */
export function parse_cookies_file(text: string): Omit<CookiesMeta, "file_name" | "uploaded_at" | "status"> {
    const rows = text.split(/\r?\n/)
        .filter(l => l.trim() && (!l.startsWith("#") || l.startsWith("#HttpOnly_")))
        .map(l => l.replace(/^#HttpOnly_/, "").split("\t"))
        .filter(c => c.length >= 7);
    const yt = rows.filter(c => /(^|\.)youtube\.com$/i.test(c[0]!.trim()));
    if (!yt.length) {
        throw new Error('No youtube.com cookies found — export in Netscape format with "Get cookies.txt LOCALLY" while on youtube.com');
    }
    const names = new Set(yt.map(c => c[5]!));
    const login_cookies = LOGIN_COOKIES.filter(n => names.has(n));
    if (!login_cookies.length) {
        throw new Error("These cookies are not logged in — sign in to YouTube in that browser window, then export again");
    }
    const expiries = yt
        .filter(c => LOGIN_COOKIES.includes(c[5]!))
        .map(c => Number(c[4]))
        .filter(n => Number.isFinite(n) && n > 0);
    const min_exp = expiries.length ? Math.min(...expiries) : 0;
    return {
        cookie_count: yt.length,
        login_cookies,
        expires_at: min_exp ? new Date(min_exp * 1000).toISOString() : null,
    };
}

/** Client-safe view of the stored cookies. */
export function cookies_dto(c: AutoPostConfig) {
    const meta = (c.cookies_meta ?? null) as CookiesMeta | null;
    if (!c.cookies_r2_key || !meta) return { uploaded: false as const };
    const past_expiry = !!meta.expires_at && new Date(meta.expires_at).getTime() < Date.now();
    return {
        uploaded: true as const,
        file_name: meta.file_name,
        uploaded_at: meta.uploaded_at,
        cookie_count: meta.cookie_count,
        login_cookies: meta.login_cookies,
        expires_at: meta.expires_at,
        status: past_expiry ? "expired" as const : meta.status,
        expired_at: meta.expired_at ?? null,
        expired_reason: meta.expired_reason ?? (past_expiry ? "Login cookies passed their expiry date" : null),
    };
}

async function youtube_config(user_id: string) {
    const [row] = await AutoPostConfig.findOrCreate({
        where: { user_id, platform: "youtube" } as any,
        defaults: { user_id, platform: "youtube", enabled: false, frequency: "every_day", post_times: ["10:00"], timezone: "UTC" } as any,
    });
    return row;
}

/** POST /api/auto-post/youtube/cookies (multipart, field "file") — upload or replace. */
export async function upload_youtube_cookies(req: FastifyRequest) {
    const user_id = (req as any).userId;
    if (!user_id) return error(HttpStatus.UNAUTHORIZED, "Not authenticated");
    if (!is_r2_configured()) return error(HttpStatus.SERVICE_UNAVAILABLE, "R2 storage is not configured");

    let buffer: Buffer;
    let file_name = "cookies.txt";
    try {
        const part = await (req as any).file({ limits: { fileSize: MAX_COOKIES_BYTES } });
        if (!part) return error(HttpStatus.BAD_REQUEST, "No file received", "file");
        file_name = String(part.filename || file_name).slice(0, 200);
        buffer = await part.toBuffer();
    } catch (err: any) {
        return error(HttpStatus.BAD_REQUEST, /limit/i.test(err?.message ?? "") ? "File too large (max 512 KB)" : (err?.message ?? "Failed to read file"), "file");
    }
    if (!buffer.length) return error(HttpStatus.BAD_REQUEST, "File is empty", "file");

    let parsed: ReturnType<typeof parse_cookies_file>;
    try {
        parsed = parse_cookies_file(buffer.toString("utf8"));
    } catch (err: any) {
        return error(HttpStatus.BAD_REQUEST, err.message, "file");
    }

    const config = await youtube_config(user_id);
    const old_key = config.cookies_r2_key ?? null;
    // Random, unguessable key — the bucket may be served publicly.
    const key = `${COOKIES_R2_PREFIX}/${user_id}/${randomBytes(16).toString("hex")}.txt`;
    await upload_buffer_to_r2({ buffer, key, content_type: "text/plain" });

    const meta: CookiesMeta = {
        file_name,
        uploaded_at: new Date().toISOString(),
        ...parsed,
        status: "active",
        expired_at: null,
        expired_reason: null,
    };
    await config.update({ cookies_r2_key: key, cookies_meta: meta } as any);
    if (old_key && old_key !== key) await delete_r2_object(old_key);

    return success(old_key ? "Cookies file replaced" : "Cookies file uploaded", cookies_dto(config));
}

/** DELETE /api/auto-post/youtube/cookies */
export async function delete_youtube_cookies(req: FastifyRequest) {
    const user_id = (req as any).userId;
    if (!user_id) return error(HttpStatus.UNAUTHORIZED, "Not authenticated");
    const config = await youtube_config(user_id);
    const old_key = config.cookies_r2_key;
    await config.update({ cookies_r2_key: null, cookies_meta: null } as any);
    if (old_key) await delete_r2_object(old_key);
    return success("Cookies file removed", cookies_dto(config));
}

/** Flag the user's cookies as expired (YouTube rejected them). */
export async function mark_youtube_cookies_expired(user_id: string, reason: string) {
    const config = await AutoPostConfig.findOne({ where: { user_id, platform: "youtube" } as any });
    if (!config?.cookies_r2_key || !config.cookies_meta) return;
    if ((config.cookies_meta as CookiesMeta).status === "expired") return;
    await config.update({
        cookies_meta: { ...config.cookies_meta, status: "expired", expired_at: new Date().toISOString(), expired_reason: reason.slice(0, 300) },
    } as any);
}
