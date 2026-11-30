/**
 * Delete all Google/YouTube API data for one user — run this for every
 * "delete my data" or account-deletion request. YouTube API policy requires
 * it within 7 calendar days of the request (see Privacy Policy sections 11-12).
 *
 *   npm run purge:youtube-data -- user@example.com
 *
 * Revokes the Google grant, permanently deletes the user's YouTube account
 * rows (tokens, channel id/title), and strips YouTube video ids / API
 * responses from their upload history. Does NOT touch anything on YouTube
 * itself — videos stay on the user's channel.
 */
import "reflect-metadata";
import { sequelize } from "../db";
import { User } from "../db/models";
import { purge_youtube_data_for_user } from "../services/social/youtube_data_purge";

async function main() {
    const email = process.argv[2]?.trim().toLowerCase();
    if (!email) throw new Error("Usage: npm run purge:youtube-data -- <user email>");
    await sequelize.authenticate();
    const user = await User.findOne({ where: { email } as any, paranoid: false } as any);
    if (!user) throw new Error(`No user with email ${email}`);
    const r = await purge_youtube_data_for_user((user as any).id, "deletion_request");
    console.log(`Purged YouTube data for ${email}: ${r.accounts} account(s) deleted, ${r.uploads} upload row(s) scrubbed.`);
}

main()
    .then(() => sequelize.close())
    .catch(async (err) => {
        console.error("Purge failed:", err?.message ?? err);
        await sequelize.close().catch(() => undefined);
        process.exit(1);
    });
