import type { AppConfig } from "../config.js";
import type { BoundResources, CredentialBlob } from "../db/types.js";
import { HttpError } from "../errors.js";
import {
  type AttemptFence,
  classifyHttpStatus,
  type OutboundRequest,
  sendWithRetry,
  type TransportDeps,
} from "../http/transport.js";
import { TELEGRAM_ORIGIN, X_API_ORIGIN } from "../providers/catalog.js";
import {
  FACEBOOK_GRAPH_ORIGIN,
  FACEBOOK_GRAPH_VERSION,
  INSTAGRAM_GRAPH_ORIGIN,
  INSTAGRAM_GRAPH_VERSION,
  INSTAGRAM_INSIGHT_METRICS,
  INSTAGRAM_INSIGHTS_VERSION,
  LINKEDIN_ORIGIN,
  PINTEREST_ORIGIN,
  THREADS_GRAPH_ORIGIN,
  TIKTOK_ORIGIN,
  YOUTUBE_UPLOAD_ORIGIN,
} from "../providers/social.js";
import { sanitizePublic } from "../redact.js";
import {
  downloadPublicImage,
  downloadPublicMedia,
  type MediaRequest,
  type MediaResolver,
  resolvePublicMediaUrl,
} from "./media-guard.js";

/** A member or a company page. */
export const LINKEDIN_AUTHOR = /^urn:li:(?:person:[\w-]{1,80}|organization:[1-9]\d{0,18})$/;

const LINKEDIN_VERSION = "202606";
const VIDEO_MIME = ["video/mp4", "video/webm"] as const;

export type SocialDeps = TransportDeps & {
  mediaLookup?: MediaResolver;
  mediaRequest?: MediaRequest;
};

const WRITE = new Set([
  "instagram.publish",
  "facebook.publish_feed",
  "linkedin.ugc_post",
  "threads.publish",
  "pinterest.create_pin",
  "tiktok.publish_init",
  "youtube.upload",
  "youtube.set_thumbnail",
  "x.upload_media",
]);

const PROVIDER: Record<string, string> = {
  "instagram.profile": "instagram",
  "instagram.media_insights": "instagram",
  "instagram.publish": "instagram",
  "facebook.profile": "facebook",
  "facebook.publish_feed": "facebook",
  "linkedin.profile": "linkedin",
  "linkedin.social_actions": "linkedin",
  "linkedin.ugc_post": "linkedin",
  "threads.profile": "threads",
  "threads.publish": "threads",
  "pinterest.profile": "pinterest",
  "pinterest.list_boards": "pinterest",
  "pinterest.create_pin": "pinterest",
  "tiktok.profile": "tiktok",
  "tiktok.publish_status": "tiktok",
  "tiktok.publish_init": "tiktok",
  "youtube.channel": "youtube",
  "youtube.upload_status": "youtube",
  "youtube.upload": "youtube",
  "youtube.set_thumbnail": "youtube",
  "x.tweet_metrics": "x",
  "x.upload_media": "x",
};

const TELEGRAM_MEDIA = new Set([
  "telegram.send_photo",
  "telegram.send_media",
  "telegram.send_media_group",
]);

const TELEGRAM_METHOD: Record<string, string> = {
  photo: "sendPhoto",
  video: "sendVideo",
  animation: "sendAnimation",
  document: "sendDocument",
};

export function isSocialOperation(name: string): boolean {
  return Object.hasOwn(PROVIDER, name);
}

export function isTelegramMedia(name: string): boolean {
  return TELEGRAM_MEDIA.has(name);
}

export function socialProvider(name: string): string | null {
  return PROVIDER[name] ?? null;
}

export function socialWriteScope(name: string): string | null {
  return WRITE.has(name) ? "operations.execute:publish" : null;
}

export function socialOperationsFor(provider: string): string[] {
  return Object.entries(PROVIDER)
    .filter(([, owner]) => owner === provider)
    .map(([name]) => name);
}

export async function executeSocial(input: {
  operation: string;
  payload: Record<string, unknown>;
  bound: BoundResources;
  credential: CredentialBlob;
  config: AppConfig;
  transport: SocialDeps;
  fence: AttemptFence;
}): Promise<Record<string, unknown>> {
  const provider = socialProvider(input.operation);
  if (!provider) throw new HttpError(404, "unknown_operation");
  const token = oauthToken(input.credential);
  const secrets = [
    token,
    input.credential.kind === "oauth" ? (input.credential.refreshToken ?? "") : "",
  ].filter((value) => value.length > 0);
  const body = await run(input.operation, input, token);
  return {
    provider,
    operation: input.operation,
    measured: true,
    body: sanitizePublic(body, secrets),
  };
}

async function run(
  operation: string,
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    config: AppConfig;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  token: string,
): Promise<Record<string, unknown>> {
  if (operation === "instagram.profile") return instagramProfile(input, token);
  if (operation === "instagram.media_insights") return instagramInsights(input, token);
  if (operation === "instagram.publish") return instagramPublish(input, token);
  if (operation === "facebook.profile")
    return readJson(input, token, "GET", `${FACEBOOK_GRAPH_ORIGIN}/me?fields=id,name`, []);
  if (operation === "facebook.publish_feed") return facebookPublish(input, token);
  if (operation === "linkedin.profile") {
    // Page permissions do not include the sign-in profile, and the other way round.
    const page = input.bound.accountId?.includes(":organization:");
    const path = page ? "/v2/me?projection=(id)" : "/v2/userinfo";
    return readJson(input, token, "GET", LINKEDIN_ORIGIN + path, []);
  }
  if (operation === "linkedin.social_actions") return linkedinActions(input, token);
  if (operation === "linkedin.ugc_post") return linkedinPublish(input, token);
  if (operation === "threads.profile") return threadsProfile(input, token);
  if (operation === "threads.publish") return threadsPublish(input, token);
  if (operation === "pinterest.profile")
    return readJson(input, token, "GET", `${PINTEREST_ORIGIN}/v5/user_account`, []);
  if (operation === "pinterest.list_boards") {
    return readJson(input, token, "GET", `${PINTEREST_ORIGIN}/v5/boards?page_size=25`, []);
  }
  if (operation === "pinterest.create_pin") return pinterestPin(input, token);
  if (operation === "tiktok.profile") return tiktokProfile(input, token);
  if (operation === "tiktok.publish_status") return tiktokStatus(input, token);
  if (operation === "tiktok.publish_init") return tiktokInit(input, token);
  if (operation === "youtube.channel") return youtubeChannel(input, token);
  if (operation === "youtube.upload_status") return youtubeStatus(input, token);
  if (operation === "youtube.upload") return youtubeUpload(input, token);
  if (operation === "youtube.set_thumbnail") return youtubeThumbnail(input, token);
  if (operation === "x.tweet_metrics") return xTweetMetrics(input, token);
  if (operation === "x.upload_media") return xUpload(input, token);
  throw new HttpError(404, "unknown_operation");
}

async function instagramProfile(
  input: { transport: SocialDeps; fence: AttemptFence; config: AppConfig; bound: BoundResources },
  token: string,
): Promise<Record<string, unknown>> {
  const account = accountOf(input.bound, /^\d{1,32}$/);
  const body = await readJson(
    input,
    token,
    "GET",
    `${INSTAGRAM_GRAPH_ORIGIN}/${INSTAGRAM_GRAPH_VERSION}/me?fields=user_id,username`,
    [],
  );
  if (body.user_id !== undefined && String(body.user_id) !== account) {
    throw new HttpError(403, "resource_not_granted");
  }
  return body;
}

async function instagramInsights(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    transport: SocialDeps;
    fence: AttemptFence;
    config: AppConfig;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["mediaId", "metrics"]);
  accountOf(input.bound, /^\d{1,32}$/);
  const mediaId = requireText(input.payload, "mediaId", 32);
  if (!/^\d{1,32}$/.test(mediaId)) throw new HttpError(400, "invalid_payload");
  const metric = insightMetrics(input.payload).join(",");
  return readJson(
    input,
    token,
    "GET",
    `${FACEBOOK_GRAPH_ORIGIN}/${INSTAGRAM_INSIGHTS_VERSION}/${mediaId}/insights?metric=${metric}`,
    [],
  );
}

async function instagramPublish(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    config: AppConfig;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["caption", "mediaUrl", "mediaType", "carouselItems"]);
  const account = accountOf(input.bound, /^\d{1,32}$/);
  const caption = requireText(input.payload, "caption", 2200);
  const mediaType = enumOf(
    input.payload,
    "mediaType",
    ["IMAGE", "VIDEO", "REEL", "CAROUSEL"],
    "IMAGE",
  );
  const base = `${INSTAGRAM_GRAPH_ORIGIN}/${INSTAGRAM_GRAPH_VERSION}`;
  if (mediaType === "CAROUSEL") {
    const items = carouselOf(input.payload);
    const childIds: string[] = [];
    for (const item of items) {
      await guardUrl(input, item.url);
      const created = await sendForm(input, token, `${base}/${account}/media`, {
        ...(item.type === "IMAGE" ? { image_url: item.url } : { video_url: item.url }),
        media_type: item.type === "VIDEO" ? "VIDEO" : "",
        is_carousel_item: "true",
      });
      childIds.push(idOf(created));
    }
    const container = await sendForm(input, token, `${base}/${account}/media`, {
      media_type: "CAROUSEL",
      children: childIds.join(","),
      caption,
    });
    return finishInstagram(input, token, base, account, idOf(container));
  }
  const mediaUrl = requireText(input.payload, "mediaUrl", 500);
  await guardUrl(input, mediaUrl);
  const fields: Record<string, string> =
    mediaType === "VIDEO" || mediaType === "REEL"
      ? { video_url: mediaUrl, caption, media_type: mediaType === "REEL" ? "REELS" : "VIDEO" }
      : { image_url: mediaUrl, caption };
  const created = await sendForm(input, token, `${base}/${account}/media`, fields);
  return finishInstagram(input, token, base, account, idOf(created));
}

async function finishInstagram(
  input: { transport: SocialDeps; fence: AttemptFence; config: AppConfig },
  token: string,
  base: string,
  account: string,
  containerId: string,
): Promise<Record<string, unknown>> {
  const status = await settledMedia(input, () =>
    readJson(input, token, "GET", `${base}/${containerId}?fields=status_code`, []),
  );
  if (status.status_code !== "FINISHED") {
    return { containerId, statusCode: status.status_code ?? null, published: false };
  }
  const published = await sendForm(input, token, `${base}/${account}/media_publish`, {
    creation_id: containerId,
  });
  return { containerId, postId: idOf(published), published: true };
}

/** The provider prepares media for a while. Publishing earlier fails. */
async function settledMedia(
  input: { transport: SocialDeps },
  read: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt += 1) {
    const state = await read();
    const code = state.status_code ?? state.status;
    if (code !== "IN_PROGRESS" || attempt >= 9) return state;
    await input.transport.sleep(3_000);
  }
}

async function facebookPublish(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    config: AppConfig;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["message", "link", "mediaUrl"]);
  const pageId = accountOf(input.bound, /^\d{1,32}$/);
  const message = requireText(input.payload, "message", 5000);
  const mediaUrl = optionalText(input.payload, "mediaUrl", 500);
  const link = optionalText(input.payload, "link", 500);
  if (mediaUrl) await guardUrl(input, mediaUrl);
  if (link) await guardUrl(input, link);
  if (mediaUrl && /\.(mp4|mov|avi|webm)$/i.test(mediaUrl)) {
    const created = await sendForm(
      input,
      token,
      `${FACEBOOK_GRAPH_ORIGIN}/${FACEBOOK_GRAPH_VERSION}/${pageId}/videos`,
      {
        file_url: mediaUrl,
        description: message,
      },
    );
    return { postId: idOf(created) };
  }
  if (mediaUrl) {
    const created = await sendForm(
      input,
      token,
      `${FACEBOOK_GRAPH_ORIGIN}/${FACEBOOK_GRAPH_VERSION}/${pageId}/photos`,
      {
        url: mediaUrl,
        caption: message,
      },
    );
    return { postId: idOf(created) };
  }
  const created = await sendForm(
    input,
    token,
    `${FACEBOOK_GRAPH_ORIGIN}/${FACEBOOK_GRAPH_VERSION}/${pageId}/feed`,
    {
      message,
      ...(link ? { link } : {}),
    },
  );
  return { postId: idOf(created) };
}

async function linkedinPublish(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    config: AppConfig;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["text", "mediaUrl", "title"]);
  const author = accountOf(input.bound, LINKEDIN_AUTHOR);
  const text = requireText(input.payload, "text", 3000);
  const mediaUrl = optionalText(input.payload, "mediaUrl", 500);
  const title = optionalText(input.payload, "title", 200) ?? "";
  const headers = {
    "X-Restli-Protocol-Version": "2.0.0",
    "LinkedIn-Version": input.config.linkedinVersion ?? LINKEDIN_VERSION,
  };
  let image: string | undefined;
  if (mediaUrl) {
    await guardUrl(input, mediaUrl);
    const started = await sendJson(
      input,
      token,
      "POST",
      `${LINKEDIN_ORIGIN}/rest/images?action=initializeUpload`,
      { initializeUploadRequest: { owner: author } },
      headers,
    );
    const upload = linkedinUpload(started);
    const file = await fenced(input.fence, () =>
      downloadPublicImage(mediaUrl, {
        ...(input.transport.mediaLookup ? { lookup: input.transport.mediaLookup } : {}),
        ...(input.transport.mediaRequest ? { request: input.transport.mediaRequest } : {}),
      }),
    );
    await sendRaw(
      input,
      "PUT",
      upload.uploadUrl,
      file.bytes,
      { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
      [new URL(upload.uploadUrl).host],
    );
    image = upload.imageUrn;
  }
  const posted = await sendJsonResponse(
    input,
    token,
    "POST",
    `${LINKEDIN_ORIGIN}/rest/posts`,
    {
      author,
      commentary: text,
      visibility: "PUBLIC",
      distribution: {
        feedDistribution: "MAIN_FEED",
        targetEntities: [],
        thirdPartyDistributionChannels: [],
      },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
      ...(image ? { content: { media: { id: image, title } } } : {}),
    },
    headers,
  );
  const bodyId = typeof posted.body.id === "string" ? posted.body.id : "";
  const postId = posted.restliId || bodyId;
  if (!postId) throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  return { postId };
}

async function threadsProfile(
  input: { transport: SocialDeps; fence: AttemptFence; config: AppConfig; bound: BoundResources },
  token: string,
): Promise<Record<string, unknown>> {
  const userId = accountOf(input.bound, /^\d{1,32}$/);
  return readJson(
    input,
    token,
    "GET",
    `${THREADS_GRAPH_ORIGIN}/v1.0/${userId}?fields=id,username,name`,
    [],
  );
}

async function threadsPublish(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    config: AppConfig;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["text", "mediaUrl"]);
  const userId = accountOf(input.bound, /^\d{1,32}$/);
  const text = requireText(input.payload, "text", 500);
  const mediaUrl = optionalText(input.payload, "mediaUrl", 500);
  if (mediaUrl) await guardUrl(input, mediaUrl);
  const container = await sendJson(
    input,
    token,
    "POST",
    `${THREADS_GRAPH_ORIGIN}/v1.0/${userId}/threads`,
    mediaUrl ? { image_url: mediaUrl, text, media_type: "IMAGE" } : { text, media_type: "TEXT" },
  );
  const creationId = idOf(container);
  if (mediaUrl) {
    const state = await settledMedia(input, () =>
      readJson(input, token, "GET", `${THREADS_GRAPH_ORIGIN}/v1.0/${creationId}?fields=status`, []),
    );
    if (state.status !== "FINISHED") {
      return { containerId: creationId, statusCode: state.status ?? null, published: false };
    }
  }
  const published = await sendJson(
    input,
    token,
    "POST",
    `${THREADS_GRAPH_ORIGIN}/v1.0/${userId}/threads_publish`,
    { creation_id: creationId },
  );
  return { containerId: creationId, postId: idOf(published) };
}

async function pinterestPin(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    config: AppConfig;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["title", "description", "imageUrl", "link"]);
  const boardId = accountOf(input.bound, /^[\w-]{1,64}$/);
  const imageUrl = requireText(input.payload, "imageUrl", 500);
  const link = optionalText(input.payload, "link", 500);
  await guardUrl(input, imageUrl);
  if (link) await guardUrl(input, link);
  const created = await sendJson(input, token, "POST", `${PINTEREST_ORIGIN}/v5/pins`, {
    board_id: boardId,
    title: requireText(input.payload, "title", 100),
    description: requireText(input.payload, "description", 500),
    media_source: { source_type: "image_url", url: imageUrl },
    ...(link ? { link } : {}),
  });
  return { pinId: idOf(created) };
}

async function tiktokProfile(
  input: { transport: SocialDeps; fence: AttemptFence; config: AppConfig; bound: BoundResources },
  token: string,
): Promise<Record<string, unknown>> {
  const account = accountOf(input.bound, /^[\w.-]{1,128}$/);
  const body = await readJson(
    input,
    token,
    "GET",
    `${TIKTOK_ORIGIN}/v2/user/info/?fields=open_id,union_id,display_name,avatar_url,bio_description`,
    [],
  );
  const user = nested(body, "data", "user");
  if (!user || user.open_id !== account) throw new HttpError(403, "resource_not_granted");
  return { user };
}

async function tiktokStatus(
  input: {
    payload: Record<string, unknown>;
    transport: SocialDeps;
    fence: AttemptFence;
    config: AppConfig;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["publishId"]);
  const publishId = requireText(input.payload, "publishId", 128);
  if (!/^[\w.-]+$/.test(publishId)) throw new HttpError(400, "invalid_payload");
  return readJson(
    input,
    token,
    "GET",
    `${TIKTOK_ORIGIN}/v2/post/publish/status/fetch/?publish_id=${publishId}`,
    [],
  );
}

async function tiktokInit(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    config: AppConfig;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["videoUrl", "title", "description", "privacyLevel"]);
  accountOf(input.bound, /^[\w.-]{1,128}$/);
  const videoUrl = requireText(input.payload, "videoUrl", 500);
  await guardUrl(input, videoUrl);
  const title = requireText(input.payload, "title", 150);
  const privacy = enumOf(
    input.payload,
    "privacyLevel",
    ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"],
    "PUBLIC_TO_EVERYONE",
  );
  return sendJson(input, token, "POST", `${TIKTOK_ORIGIN}/v2/post/publish/video/init/`, {
    post_info: {
      title,
      description: optionalText(input.payload, "description", 2200) ?? title,
      privacy_level: privacy,
      disable_duet: false,
      disable_comment: false,
      disable_stitch: false,
    },
    source_info: { source: "FILE_UPLOAD", video_url: videoUrl },
  });
}

async function linkedinActions(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    transport: SocialDeps;
    fence: AttemptFence;
    config: AppConfig;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["shareUrn"]);
  accountOf(input.bound, /^urn:li:person:[\w-]{1,80}$/);
  const share = requireText(input.payload, "shareUrn", 120);
  if (!/^urn:li:(share|ugcPost|activity):[\w-]{1,80}$/.test(share)) {
    throw new HttpError(400, "invalid_payload");
  }
  return readJson(
    input,
    token,
    "GET",
    `${LINKEDIN_ORIGIN}/v2/socialActions/${encodeURIComponent(share)}`,
    [["X-Restli-Protocol-Version", "2.0.0"]],
  );
}

async function xTweetMetrics(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    transport: SocialDeps;
    fence: AttemptFence;
    config: AppConfig;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["tweetId"]);
  accountOf(input.bound, /^\d{1,32}$/);
  const tweetId = requireText(input.payload, "tweetId", 32);
  if (!/^\d{1,32}$/.test(tweetId)) throw new HttpError(400, "invalid_payload");
  return readJson(
    input,
    token,
    "GET",
    `${X_API_ORIGIN}/2/tweets/${tweetId}?tweet.fields=public_metrics,non_public_metrics`,
    [],
  );
}

async function youtubeStatus(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    transport: SocialDeps;
    fence: AttemptFence;
    config: AppConfig;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["videoId"]);
  const channelId = accountOf(input.bound, /^[\w-]{1,64}$/);
  const videoId = requireText(input.payload, "videoId", 64);
  if (!/^[\w-]{1,64}$/.test(videoId)) throw new HttpError(400, "invalid_payload");
  const body = await readJson(
    input,
    token,
    "GET",
    `${YOUTUBE_UPLOAD_ORIGIN}/youtube/v3/videos?id=${encodeURIComponent(videoId)}&part=status,processingDetails,snippet`,
    [],
  );
  const items = Array.isArray(body.items) ? body.items : [];
  const first = items[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const item = first as Record<string, unknown>;
  const snippet = item.snippet;
  if (snippet && typeof snippet === "object" && !Array.isArray(snippet)) {
    const owner = (snippet as Record<string, unknown>).channelId;
    if (typeof owner === "string" && owner !== channelId) {
      throw new HttpError(403, "resource_not_granted");
    }
  }
  const status =
    item.status && typeof item.status === "object" && !Array.isArray(item.status)
      ? (item.status as Record<string, unknown>)
      : {};
  return {
    videoId: typeof item.id === "string" ? item.id : videoId,
    status: typeof status.privacyStatus === "string" ? status.privacyStatus : "unknown",
    uploadStatus: typeof status.uploadStatus === "string" ? status.uploadStatus : "processing",
  };
}

async function youtubeChannel(
  input: { transport: SocialDeps; fence: AttemptFence; config: AppConfig; bound: BoundResources },
  token: string,
): Promise<Record<string, unknown>> {
  const channelId = accountOf(input.bound, /^[\w-]{1,64}$/);
  const body = await readJson(
    input,
    token,
    "GET",
    `${YOUTUBE_UPLOAD_ORIGIN}/youtube/v3/channels?part=snippet,statistics&mine=true`,
    [],
  );
  const items = Array.isArray(body.items) ? body.items : [];
  const mine = items.filter((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    return (item as Record<string, unknown>).id === channelId;
  });
  return { items: mine };
}

async function youtubeUpload(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    config: AppConfig;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["title", "description", "privacyStatus", "mediaUrl"]);
  accountOf(input.bound, /^[\w-]{1,64}$/);
  const mediaUrl = requireText(input.payload, "mediaUrl", 500);
  await guardUrl(input, mediaUrl);
  const media = await fenced(input.fence, () =>
    downloadPublicMedia(mediaUrl, VIDEO_MIME, {
      ...(input.transport.mediaLookup ? { lookup: input.transport.mediaLookup } : {}),
      ...(input.transport.mediaRequest ? { request: input.transport.mediaRequest } : {}),
    }),
  );
  const privacy = enumOf(
    input.payload,
    "privacyStatus",
    ["private", "unlisted", "public"],
    "private",
  );
  const metadata = {
    snippet: {
      title: requireText(input.payload, "title", 100),
      description: optionalText(input.payload, "description", 5000) ?? "",
      categoryId: "22",
    },
    status: { privacyStatus: privacy, embeddable: true },
  };
  const init = await sendRaw(
    input,
    "POST",
    `${YOUTUBE_UPLOAD_ORIGIN}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`,
    JSON.stringify(metadata),
    {
      authorization: `Bearer ${token}`,
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-length": String(media.bytes.byteLength),
      "x-upload-content-type": media.mime,
      accept: "application/json",
    },
    [new URL(YOUTUBE_UPLOAD_ORIGIN).host],
  );
  const location = init.location;
  if (!location) throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  let uploadUrl: URL;
  try {
    uploadUrl = new URL(location);
  } catch {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  if (
    uploadUrl.protocol !== "https:" ||
    !(uploadUrl.hostname === "googleapis.com" || uploadUrl.hostname.endsWith(".googleapis.com"))
  ) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const uploaded = await sendRaw(
    input,
    "PUT",
    uploadUrl.toString(),
    media.bytes,
    { "content-type": media.mime },
    [uploadUrl.host],
  );
  return { id: uploaded.body.id ?? null, privacyStatus: privacy };
}

async function youtubeThumbnail(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    config: AppConfig;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["videoId", "mediaUrl"]);
  const channelId = accountOf(input.bound, /^[\w-]{1,64}$/);
  const videoId = requireText(input.payload, "videoId", 64);
  if (!/^[\w-]{1,64}$/.test(videoId)) throw new HttpError(400, "invalid_payload");
  const mediaUrl = requireText(input.payload, "mediaUrl", 500);
  await guardUrl(input, mediaUrl);
  const described = await readJson(
    input,
    token,
    "GET",
    `${YOUTUBE_UPLOAD_ORIGIN}/youtube/v3/videos?id=${encodeURIComponent(videoId)}&part=snippet`,
    [],
  );
  const items = Array.isArray(described.items) ? described.items : [];
  const first = items[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const snippet = (first as Record<string, unknown>).snippet;
  if (snippet && typeof snippet === "object" && !Array.isArray(snippet)) {
    const owner = (snippet as Record<string, unknown>).channelId;
    if (typeof owner === "string" && owner !== channelId) {
      throw new HttpError(403, "resource_not_granted");
    }
  }
  const image = await fenced(input.fence, () =>
    downloadPublicMedia(mediaUrl, ["image/jpeg", "image/png"], {
      ...(input.transport.mediaLookup ? { lookup: input.transport.mediaLookup } : {}),
      ...(input.transport.mediaRequest ? { request: input.transport.mediaRequest } : {}),
    }),
  );
  const init = await sendRaw(
    input,
    "POST",
    `${YOUTUBE_UPLOAD_ORIGIN}/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=resumable`,
    JSON.stringify({ videoId }),
    {
      authorization: `Bearer ${token}`,
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-length": String(image.bytes.byteLength),
      "x-upload-content-type": image.mime,
      accept: "application/json",
    },
    [new URL(YOUTUBE_UPLOAD_ORIGIN).host],
    15_000,
  );
  const location = init.location;
  if (!location) throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  let uploadUrl: URL;
  try {
    uploadUrl = new URL(location);
  } catch {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  if (
    uploadUrl.protocol !== "https:" ||
    !(uploadUrl.hostname === "googleapis.com" || uploadUrl.hostname.endsWith(".googleapis.com"))
  ) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  await sendRaw(
    input,
    "PUT",
    uploadUrl.toString(),
    image.bytes,
    {
      "content-type": image.mime,
      "content-length": String(image.bytes.byteLength),
    },
    [uploadUrl.host],
    60_000,
  );
  return { videoId, mime: image.mime };
}

export async function executeTelegramMedia(input: {
  operation: string;
  payload: Record<string, unknown>;
  bound: BoundResources;
  credential: CredentialBlob;
  config: AppConfig;
  transport: SocialDeps;
  fence: AttemptFence;
}): Promise<Record<string, unknown>> {
  if (input.credential.kind !== "api_key") throw new HttpError(409, "credential_missing");
  const token = input.credential.apiKey;
  const chat = accountOf(input.bound, /^-?\d{1,20}$/);
  const prepared = await telegramOutbound(input, chat);
  const response = await sendWithRetry(
    {
      url: `${TELEGRAM_ORIGIN}/bot${encodeURIComponent(token)}/${prepared.method}`,
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(prepared.body),
      timeoutMs: 30_000,
      allowedHosts: [new URL(TELEGRAM_ORIGIN).host],
      logPath: `/${prepared.method}`,
    },
    input.transport,
    [],
    input.fence,
  );
  return {
    provider: "telegram",
    operation: input.operation,
    measured: true,
    body: sanitizePublic(parseObject(response.status, response.bodyText), [token]),
  };
}

async function telegramOutbound(
  input: {
    operation: string;
    payload: Record<string, unknown>;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  chat: string,
): Promise<{ method: string; body: Record<string, unknown> }> {
  if (input.operation === "telegram.send_photo") {
    rejectUnknown(input.payload, ["photo", "caption", "parseMode"]);
    const photo = requireText(input.payload, "photo", 500);
    await guardUrl(input, photo);
    return { method: "sendPhoto", body: telegramFields(chat, "photo", photo, input.payload) };
  }
  if (input.operation === "telegram.send_media") {
    rejectUnknown(input.payload, ["mediaType", "mediaUrl", "caption", "parseMode"]);
    const mediaType = requireText(input.payload, "mediaType", 16);
    const method = TELEGRAM_METHOD[mediaType];
    if (!method) throw new HttpError(400, "invalid_payload");
    const mediaUrl = requireText(input.payload, "mediaUrl", 500);
    await guardUrl(input, mediaUrl);
    return { method, body: telegramFields(chat, mediaType, mediaUrl, input.payload) };
  }
  if (input.operation === "telegram.send_media_group") {
    rejectUnknown(input.payload, ["media"]);
    const media = mediaGroup(input.payload);
    for (const item of media) await guardUrl(input, item.media);
    return {
      method: "sendMediaGroup",
      body: {
        chat_id: chat,
        media: media.map((item) => ({
          type: item.type,
          media: item.media,
          ...(item.caption ? { caption: item.caption } : {}),
          ...(item.parseMode ? { parse_mode: item.parseMode } : {}),
        })),
      },
    };
  }
  throw new HttpError(404, "unknown_operation");
}

function telegramFields(
  chat: string,
  field: string,
  mediaUrl: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const caption = optionalText(payload, "caption", 1024);
  const parseMode = parseModeOf(payload);
  return {
    chat_id: chat,
    [field]: mediaUrl,
    ...(caption ? { caption } : {}),
    ...(parseMode ? { parse_mode: parseMode } : {}),
  };
}

function mediaGroup(payload: Record<string, unknown>): Array<{
  type: string;
  media: string;
  caption?: string;
  parseMode?: string;
}> {
  const value = payload.media;
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) {
    throw new HttpError(400, "invalid_payload");
  }
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(400, "invalid_payload");
    }
    const record = item as Record<string, unknown>;
    rejectUnknown(record, ["type", "media", "caption", "parseMode"]);
    const type = requireText(record, "type", 16);
    if (!TELEGRAM_METHOD[type]) throw new HttpError(400, "invalid_payload");
    const caption = optionalText(record, "caption", 1024);
    const parseMode = parseModeOf(record);
    return {
      type,
      media: requireText(record, "media", 500),
      ...(caption ? { caption } : {}),
      ...(parseMode ? { parseMode } : {}),
    };
  });
}

function parseModeOf(payload: Record<string, unknown>): string | undefined {
  if (!("parseMode" in payload) || payload.parseMode === undefined) return undefined;
  const value = requireText(payload, "parseMode", 16);
  if (!["Markdown", "MarkdownV2", "HTML"].includes(value))
    throw new HttpError(400, "invalid_payload");
  return value;
}

async function xUpload(
  input: {
    payload: Record<string, unknown>;
    bound: BoundResources;
    config: AppConfig;
    transport: SocialDeps;
    fence: AttemptFence;
  },
  token: string,
): Promise<Record<string, unknown>> {
  rejectUnknown(input.payload, ["mediaUrl"]);
  accountOf(input.bound, /^\d{1,32}$/);
  const mediaUrl = requireText(input.payload, "mediaUrl", 500);
  await guardUrl(input, mediaUrl);
  const image = await fenced(input.fence, () =>
    downloadPublicImage(mediaUrl, {
      ...(input.transport.mediaLookup ? { lookup: input.transport.mediaLookup } : {}),
      ...(input.transport.mediaRequest ? { request: input.transport.mediaRequest } : {}),
    }),
  );
  const form = multipart([
    { name: "media", filename: "image", mime: image.mime, value: image.bytes },
    { name: "media_category", value: "tweet_image" },
  ]);
  const uploaded = await sendRaw(
    input,
    "POST",
    `${X_API_ORIGIN}/2/media/upload`,
    form.body,
    {
      authorization: `Bearer ${token}`,
      "content-type": form.contentType,
      accept: "application/json",
    },
    [new URL(X_API_ORIGIN).host],
  );
  const data = uploaded.body.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const record = data as Record<string, unknown>;
  const processing = record.processing_info;
  if (processing && typeof processing === "object" && !Array.isArray(processing)) {
    if ((processing as Record<string, unknown>).state !== "succeeded") {
      throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
    }
  }
  if (typeof record.id !== "string") {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  return { mediaId: record.id };
}

async function guardUrl(
  input: { transport: SocialDeps; fence: AttemptFence },
  value: string,
): Promise<void> {
  await fenced(input.fence, () => resolvePublicMediaUrl(value, input.transport.mediaLookup));
}

async function readJson(
  input: { transport: SocialDeps; fence: AttemptFence; config: AppConfig },
  token: string,
  method: "GET" | "POST",
  url: string,
  extraHeaders: Array<[string, string]>,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
  };
  for (const [key, value] of extraHeaders) headers[key] = value;
  const response = await sendWithRetry(
    requestOf(input, method, url, headers),
    input.transport,
    [],
    input.fence,
  );
  return parseObject(response.status, response.bodyText);
}

async function sendForm(
  input: { transport: SocialDeps; fence: AttemptFence; config: AppConfig },
  token: string,
  url: string,
  fields: Record<string, string>,
): Promise<Record<string, unknown>> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value.length > 0) params.set(key, value);
  }
  params.set("access_token", token);
  const response = await sendWithRetry(
    requestOf(
      input,
      "POST",
      url,
      { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      params.toString(),
    ),
    input.transport,
    [],
    input.fence,
  );
  return parseObject(response.status, response.bodyText);
}

async function sendJsonResponse(
  input: { transport: SocialDeps; fence: AttemptFence; config: AppConfig },
  token: string,
  method: "GET" | "POST" | "PUT",
  url: string,
  body: Record<string, unknown>,
  extra: Record<string, string> = {},
): Promise<{ body: Record<string, unknown>; restliId: string | null }> {
  const response = await sendWithRetry(
    requestOf(
      input,
      method,
      url,
      {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
        ...extra,
      },
      JSON.stringify(body),
    ),
    input.transport,
    [],
    input.fence,
  );
  return {
    body: parseObject(response.status, response.bodyText),
    restliId: response.restliId ?? null,
  };
}

async function sendJson(
  input: { transport: SocialDeps; fence: AttemptFence; config: AppConfig },
  token: string,
  method: "GET" | "POST" | "PUT",
  url: string,
  body: Record<string, unknown>,
  extra: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const response = await sendWithRetry(
    requestOf(
      input,
      method,
      url,
      {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
        ...extra,
      },
      JSON.stringify(body),
    ),
    input.transport,
    [],
    input.fence,
  );
  return parseObject(response.status, response.bodyText);
}

async function sendRaw(
  input: { transport: SocialDeps; fence: AttemptFence; config: AppConfig },
  method: "GET" | "POST" | "PUT",
  url: string,
  body: string | Uint8Array,
  headers: Record<string, string>,
  allowedHosts: string[],
  timeoutMs = input.config.upstreamTimeoutMs,
): Promise<{ body: Record<string, unknown>; location: string | null }> {
  const response = await sendWithRetry(
    {
      url,
      method,
      headers,
      body,
      timeoutMs,
      allowedHosts,
      logPath: new URL(url).pathname,
    },
    input.transport,
    [],
    input.fence,
  );
  return {
    body: response.bodyText.length === 0 ? {} : parseObject(response.status, response.bodyText),
    location: response.location ?? null,
  };
}

function requestOf(
  input: { config: AppConfig },
  method: "GET" | "POST" | "PUT",
  url: string,
  headers: Record<string, string>,
  body?: string,
): OutboundRequest {
  return {
    url,
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    timeoutMs: input.config.upstreamTimeoutMs,
    allowedHosts: [new URL(url).host],
    logPath: new URL(url).pathname,
  };
}

function parseObject(status: number, bodyText: string): Record<string, unknown> {
  if (status !== 200 && status !== 201) throw classifyHttpStatus(status);
  if (bodyText.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new HttpError(502, "upstream_invalid_json", "upstream_invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  return parsed as Record<string, unknown>;
}

function linkedinUpload(body: Record<string, unknown>): { uploadUrl: string; imageUrn: string } {
  const value = body.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const { uploadUrl, image } = value as Record<string, unknown>;
  if (typeof uploadUrl !== "string" || typeof image !== "string") {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  let destination: URL;
  try {
    destination = new URL(uploadUrl);
  } catch {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  if (
    !image.startsWith("urn:li:image:") ||
    destination.protocol !== "https:" ||
    !(destination.hostname === "linkedin.com" || destination.hostname.endsWith(".linkedin.com"))
  ) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  return { uploadUrl, imageUrn: image };
}

function oauthToken(credential: CredentialBlob): string {
  if (credential.kind !== "oauth" || credential.accessToken.length === 0) {
    throw new HttpError(409, "credential_missing");
  }
  return credential.accessToken;
}

function accountOf(bound: BoundResources, pattern: RegExp): string {
  const account = bound.accountId;
  if (!account || !pattern.test(account)) throw new HttpError(409, "resource_not_bound");
  return account;
}

function idOf(body: Record<string, unknown>): string {
  const id = body.id;
  if (typeof id !== "string" || !/^[\w.:-]{1,128}$/.test(id)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  return id;
}

function nested(
  body: Record<string, unknown>,
  first: string,
  second: string,
): Record<string, unknown> | null {
  const outer = body[first];
  if (!outer || typeof outer !== "object" || Array.isArray(outer)) return null;
  const inner = (outer as Record<string, unknown>)[second];
  if (!inner || typeof inner !== "object" || Array.isArray(inner)) return null;
  return inner as Record<string, unknown>;
}

function carouselOf(
  payload: Record<string, unknown>,
): Array<{ url: string; type: "IMAGE" | "VIDEO" }> {
  const value = payload.carouselItems;
  if (!Array.isArray(value) || value.length < 2 || value.length > 10) {
    throw new HttpError(400, "invalid_payload");
  }
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new HttpError(400, "invalid_payload");
    const record = item as Record<string, unknown>;
    rejectUnknown(record, ["url", "type"]);
    const type = record.type === "VIDEO" ? "VIDEO" : record.type === "IMAGE" ? "IMAGE" : "";
    if (!type) throw new HttpError(400, "invalid_payload");
    return { url: requireText(record, "url", 500), type };
  });
}

function multipart(
  parts: Array<{ name: string; filename?: string; mime?: string; value: string | Uint8Array }>,
): { body: Uint8Array; contentType: string } {
  const boundary = `connect${crypto.randomUUID().replace(/-/g, "")}`;
  const chunks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  for (const part of parts) {
    const header = part.filename
      ? `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\nContent-Type: ${part.mime ?? "application/octet-stream"}\r\n\r\n`
      : `Content-Disposition: form-data; name="${part.name}"\r\n\r\n`;
    chunks.push(encoder.encode(`--${boundary}\r\n${header}`));
    chunks.push(typeof part.value === "string" ? encoder.encode(part.value) : part.value);
    chunks.push(encoder.encode("\r\n"));
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));
  const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

async function fenced<T>(fence: AttemptFence, work: () => Promise<T>): Promise<T> {
  await fence.prepare();
  const pending = work().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  try {
    await fence.release();
  } catch (error) {
    await pending;
    throw error;
  }
  const settled = await pending;
  if (!settled.ok) throw settled.error;
  return settled.value;
}

function insightMetrics(payload: Record<string, unknown>): string[] {
  if (!("metrics" in payload) || payload.metrics === undefined)
    return [...INSTAGRAM_INSIGHT_METRICS];
  const value = payload.metrics;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > INSTAGRAM_INSIGHT_METRICS.length
  ) {
    throw new HttpError(400, "invalid_payload");
  }
  const allowed = new Set<string>(INSTAGRAM_INSIGHT_METRICS);
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !allowed.has(item) || seen.has(item)) {
      throw new HttpError(400, "invalid_payload");
    }
    seen.add(item);
  }
  return value;
}

function rejectUnknown(payload: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of Object.keys(payload)) {
    if (!keys.includes(key)) throw new HttpError(400, "invalid_payload");
  }
}

function requireText(payload: Record<string, unknown>, key: string, max: number): string {
  const value = payload[key];
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new HttpError(400, "invalid_payload");
  }
  return value;
}

function optionalText(
  payload: Record<string, unknown>,
  key: string,
  max: number,
): string | undefined {
  if (!(key in payload) || payload[key] === undefined) return undefined;
  return requireText(payload, key, max);
}

function enumOf(
  payload: Record<string, unknown>,
  key: string,
  allowed: readonly string[],
  fallback: string,
): string {
  if (!(key in payload) || payload[key] === undefined) return fallback;
  const value = requireText(payload, key, 64);
  if (!allowed.includes(value)) throw new HttpError(400, "invalid_payload");
  return value;
}
