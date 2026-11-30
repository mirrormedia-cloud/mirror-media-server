/**
 * YouTube / Google user data deletion.
 *
 * YouTube API Services Developer Policies (III.E.4.g, III.D.2.c) require
 * that ALL Google/YouTube API data we hold for a user is deleted within
 * 7 calendar days of: in-app disconnect, a deletion request, or account
 * deletion. Our public Privacy Policy (sections 11-12) promises this, so
 * every path that ends a YouTube connection must go through here.
 *
 * What counts as YouTube API data here:
 *   - social_accounts rows for platform=youtube (tokens, channel id/title)
 *   - YouTube-derived fields on social_uploads (video id, API response)
 * The user's own title/description/tags on social_uploads are their
 * content, not API data, and stay until the account itself is deleted.
 *
 * We HARD-delete the account row (`force: true`) — paranoid soft-delete
 * would leave the data in the table. social_uploads.social_account_id is
 * ON DELETE SET NULL so that's safe.
 *
 * Analytics (video list + stats) is never persisted — only an in-memory
 * cache with a few-minute TTL — so there is nothing to purge for it.
 */

import axios from "axios";
import { Op } from "sequelize";
import { SocialAccount, SocialUpload } from "../../db/models";
import { register, run } from "../../cron/registry";

const CRON_ID = "youtube-data-purge";
// Hourly is far inside the 7-day limit and cheap (one indexed query).
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let _interval: NodeJS.Timeout | null = null;

function plog(step: string, data?: Record<string, any>) {
    console.log(`[yt-purge] ${step}${data ? " " + JSON.stringify(data) : ""}`);
}

/** Best-effort revoke at Google so the grant disappears from the user's Google account too. */
async function revoke_google_token(token: string | null | undefined, account_id: string): Promise<void> {
    if (!token) return;
    try {
        await axios.post(
            "https://oauth2.googleapis.com/revoke",
            new URLSearchParams({ token }).toString(),
            { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10_000 },
        );
    } catch (err: any) {
        // 400 invalid_token = already revoked/expired at Google — fine.
        plog("revoke_failed", { account_id, status: err?.response?.status, error: err?.message });
    }
}

/** Strip YouTube API-derived fields from upload history rows. */
async function scrub_youtube_uploads(where: Record<string, any>): Promise<number> {
    const [count] = await SocialUpload.update(
        { platform_media_id: null, platform_post_id: null, upload_result: {} } as any,
        { where: { ...where, platform: "youtube" } as any },
    );
    return count;
}

/**
 * Revoke + permanently delete one YouTube account row and the YouTube data
 * tied to it. Works on soft-deleted rows too.
 */
export async function purge_youtube_account(account: SocialAccount, reason: string): Promise<void> {
    if (account.platform !== "youtube") return;
    await revoke_google_token(account.refresh_token ?? account.access_token, account.id);
    const scrubbed = await scrub_youtube_uploads({ social_account_id: account.id });
    await account.destroy({ force: true });
    plog("account_purged", { account_id: account.id, reason, uploads_scrubbed: scrubbed });
}

/**
 * Delete ALL YouTube API data for a user — used for account deletion and
 * "delete my data" requests. Includes previously soft-deleted rows and
 * upload rows whose account link was already nulled.
 */
export async function purge_youtube_data_for_user(user_id: string, reason: string): Promise<{ accounts: number; uploads: number }> {
    const accounts = await SocialAccount.findAll({
        where: { user_id, platform: "youtube" } as any,
        paranoid: false,
    });
    for (const a of accounts) await purge_youtube_account(a, reason);
    const uploads = await scrub_youtube_uploads({ user_id });
    plog("user_purged", { user_id, reason, accounts: accounts.length, uploads });
    return { accounts: accounts.length, uploads };
}

/** True when Google says the refresh token is dead (user revoked at Google, or it expired). */
export function is_google_grant_revoked(err: any): boolean {
    const code = err?.response?.data?.error ?? err?.message ?? "";
    return /invalid_grant/i.test(String(code));
}

/**
 * Safety net: hard-delete any YouTube account row that is soft-deleted
 * (disconnected before this module existed, or by any other code path).
 */
async function purge_sweep_tick(): Promise<string> {
    const stale = await SocialAccount.findAll({
        where: { platform: "youtube", deletedAt: { [Op.not]: null } } as any,
        paranoid: false,
        limit: 200,
    });
    for (const a of stale) {
        try {
            await purge_youtube_account(a, "sweep_soft_deleted");
        } catch (err: any) {
            plog("sweep_purge_failed", { account_id: a.id, error: err?.message });
        }
    }
    return `purged ${stale.length} soft-deleted YouTube account(s)`;
}

export function start_youtube_data_purge(): void {
    if (_interval) return;
    register({
        id: CRON_ID,
        label: "YouTube Data Purge",
        description: "Permanently deletes YouTube tokens/channel data for disconnected accounts (YouTube API policy: within 7 days).",
        interval_ms: SWEEP_INTERVAL_MS,
    }, purge_sweep_tick);
    const tick = async () => {
        const r = await run(CRON_ID);
        if (!r.ok && !/connection manager was closed/i.test(r.summary)) plog("tick_error", { error: r.summary });
    };
    setTimeout(() => { void tick(); }, 60_000);
    _interval = setInterval(() => { void tick(); }, SWEEP_INTERVAL_MS);
}

export function stop_youtube_data_purge(): void {
    if (_interval) { clearInterval(_interval); _interval = null; }
}
