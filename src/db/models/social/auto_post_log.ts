/**
 * One row per Auto Post slot attempt.
 *
 * `slot_key` ("2026-11-18 09:00" in the config's timezone, or
 * "manual:<uuid>" for Post-now) is unique per (user, platform) — the cron inserts the
 * row BEFORE generating/posting, so a second tick (or an overlapping run)
 * hits the unique index and skips instead of double-posting.
 */

import { Table, Column, Model, DataType, ForeignKey, BelongsTo } from "sequelize-typescript";
import { User } from "../auth/user";

/** "downloading" = YouTube only: waiting for the external downloader's
 *  callback with the R2 key. "publishing" = callback received, uploading. */
export type AutoPostStatus = "pending" | "downloading" | "publishing" | "posted" | "failed";

@Table({
    tableName: "auto_post_logs",
    timestamps: true,
    paranoid: false,
    indexes: [
        { name: "auto_post_logs_user_platform_slot_uidx", unique: true, fields: ["user_id", "platform", "slot_key"] },
        { name: "auto_post_logs_user_source_idx", fields: ["user_id", "source_video_id"] },
        { name: "auto_post_logs_user_created_idx", fields: ["user_id", "createdAt"] },
    ],
})
export class AutoPostLog extends Model<AutoPostLog> {
    @Column({ type: DataType.UUID, defaultValue: DataType.UUIDV4, primaryKey: true })
    declare id: string;

    @ForeignKey(() => User)
    @Column({ type: DataType.UUID, allowNull: false, onDelete: "CASCADE" })
    user_id: string | undefined;

    @BelongsTo(() => User)
    user: User | undefined;

    @Column({ type: DataType.STRING(20), allowNull: false, defaultValue: "facebook" })
    platform: string | undefined;

    @Column({ type: DataType.UUID, allowNull: true })
    social_account_id: string | null | undefined;

    @Column({ type: DataType.STRING(80), allowNull: false })
    slot_key: string | undefined;

    /** FB: the post text. YT: the uploaded video's description. */
    @Column({ type: DataType.TEXT, allowNull: true })
    content: string | null | undefined;

    /** YT only — uploaded video title. */
    @Column({ type: DataType.STRING(200), allowNull: true })
    title: string | null | undefined;

    /** YT only — tags for the upload (generated with title/content). */
    @Column({ type: DataType.JSONB, allowNull: true })
    tags: string[] | null | undefined;

    /** YT only — topic id used for the search. */
    @Column({ type: DataType.STRING(40), allowNull: true })
    topic: string | null | undefined;

    /** YT only — the Creative-Commons source video (never re-posted twice). */
    @Column({ type: DataType.STRING(32), allowNull: true })
    source_video_id: string | null | undefined;

    @Column({ type: DataType.TEXT, allowNull: true })
    source_title: string | null | undefined;

    @Column({ type: DataType.STRING(200), allowNull: true })
    source_channel: string | null | undefined;

    /** YT only — source licence from the API: "creativeCommon" | "youtube". */
    @Column({ type: DataType.STRING(20), allowNull: true })
    source_license: string | null | undefined;

    /** YT only — R2 object key of the downloaded source video (from the
     *  external downloader callback). */
    @Column({ type: DataType.TEXT, allowNull: true })
    r2_key: string | null | undefined;

    /** YT only — when the download was handed to the external downloader. */
    @Column({ type: DataType.DATE, allowNull: true })
    download_requested_at: Date | null | undefined;

    @Column({ type: DataType.STRING(20), allowNull: false, defaultValue: "pending" })
    status: AutoPostStatus | undefined;

    @Column({ type: DataType.TEXT, allowNull: true })
    platform_post_id: string | null | undefined;

    @Column({ type: DataType.TEXT, allowNull: true })
    error_message: string | null | undefined;

    @Column({ type: DataType.DATE, allowNull: true })
    posted_at: Date | null | undefined;
}
