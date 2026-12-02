import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import { HttpStatus } from "../../shared/http/status";
import { serverError } from "../../shared/http/response";
import { upload_youtube_cookies, delete_youtube_cookies } from "./yt_cookies.service";
import { add_custom_topic, update_custom_topic, delete_custom_topic } from "./auto_post.service";
import { get_auto_post, save_auto_post, preview_auto_post, post_now_auto_post, youtube_download_callback } from "./auto_post.service";

const wrap = (fn: (req: FastifyRequest) => Promise<any>, label: string) =>
    async (req: FastifyRequest, res: FastifyReply) => {
        try {
            const result = await fn(req);
            const code = result?.success?.code || result?.error?.code || HttpStatus.OK;
            res.status(code).send(result);
        } catch (err) {
            console.log(`Error:- ${label}`, err);
            res.status(HttpStatus.INTERNAL_SERVER_ERROR).send(serverError(err));
        }
    };

export const autoPostRoutes: FastifyPluginAsync = async (app) => {
    app.get("/", wrap(get_auto_post, "getAutoPost"));
    app.put("/", wrap(save_auto_post, "saveAutoPost"));
    app.post("/preview", wrap(preview_auto_post, "previewAutoPost"));
    app.post("/post-now", wrap(post_now_auto_post, "postNowAutoPost"));
    app.post("/youtube/cookies", wrap(upload_youtube_cookies, "uploadYoutubeCookies"));
    app.delete("/youtube/cookies", wrap(delete_youtube_cookies, "deleteYoutubeCookies"));
    app.post("/youtube/topics", wrap(add_custom_topic, "addCustomTopic"));
    app.put("/youtube/topics/:id", wrap(update_custom_topic, "updateCustomTopic"));
    app.delete("/youtube/topics/:id", wrap(delete_custom_topic, "deleteCustomTopic"));
};

/** PUBLIC (no JWT) — external downloader callback; auth via x-callback-secret. */
export const autoPostPublicRoutes: FastifyPluginAsync = async (app) => {
    app.post("/youtube/download-callback", wrap(youtube_download_callback, "youtubeDownloadCallback"));
};
