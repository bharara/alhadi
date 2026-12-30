// What each network accepts; shared by the Worker and the composer.
export const PLATFORMS = ["facebook", "instagram"] as const;
export type Platform = (typeof PLATFORMS)[number];
export const PLATFORM_LABELS: Record<Platform, string> = { facebook: "Facebook", instagram: "Instagram" };

export type PostStatus = "draft" | "scheduled" | "publishing" | "published" | "failed" | "unconfirmed";
/** Whether a post can still be edited, sent or deleted. */
export const isUnsent = (status: PostStatus) => status !== "publishing" && status !== "published";

export const MAX_MEDIA = 10;
export const MAX_VIDEO_BYTES = 300 * 1024 * 1024;
export const VIDEO_TYPES = { "video/mp4": "mp4", "video/quicktime": "mov" } as const;
export type VideoType = keyof typeof VIDEO_TYPES;
export const isVideoType = (type: string | null | undefined): type is VideoType => Boolean(type && type in VIDEO_TYPES);

export const TEXT_LIMITS: Record<Platform, number> = { facebook: 63_206, instagram: 2_200 };
export const COMMENT_LIMITS: Record<Platform, number> = { facebook: 8_000, instagram: 2_200 };
// The most any network takes, for input that isn't tied to one yet.
export const MAX_TEXT = Math.max(...Object.values(TEXT_LIMITS));
export const MAX_COMMENT = Math.max(...Object.values(COMMENT_LIMITS));

// Instagram takes images from 4:5 to 1.91:1; others are cropped to the nearest of the two.
export const MIN_RATIO = 4 / 5;
export const MAX_RATIO = 1.91;
export const instagramRatio = (width: number, height: number) => Math.min(MAX_RATIO, Math.max(MIN_RATIO, width / height));
export const cropsOnInstagram = (width: number, height: number) => Math.abs(instagramRatio(width, height) - width / height) > 0.01;

/** Why the network would refuse the post, in words for the person writing it. */
export function problemsWith(platform: Platform, text: string, media: ({ kind: "image" } | { kind: "video"; duration: number | null })[]): string[] {
  const problems: string[] = [];
  const name = PLATFORM_LABELS[platform];
  const videos = media.filter((m) => m.kind === "video");
  if (text.length > TEXT_LIMITS[platform]) problems.push(`${name} text is at most ${TEXT_LIMITS[platform].toLocaleString("en-US")} characters; this has ${text.length.toLocaleString("en-US")}`);
  if (videos.length && media.length > 1) problems.push("A post takes photos or one video, not both");
  if (platform === "facebook") {
    if (!text.trim() && !media.length) problems.push("A Facebook post needs text, a photo or a video");
    return problems;
  }
  if (!media.length) problems.push("An Instagram post needs a photo or a video");
  if ((text.match(/#[\p{L}\p{N}_]+/gu) ?? []).length > 30) problems.push("Instagram allows up to 30 hashtags");
  if ((text.match(/(?<![\w.])@[\w.]+/g) ?? []).length > 20) problems.push("Instagram allows up to 20 @mentions");
  if (videos.some((v) => v.duration !== null && (v.duration < 3 || v.duration > 15 * 60))) problems.push("An Instagram video is between 3 seconds and 15 minutes long");
  return problems;
}
