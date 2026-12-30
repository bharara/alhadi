import { crm, unwrap } from "@/lib/api";
import { postImage, type SocialMedia } from "@/lib/images";
import { MAX_VIDEO_BYTES, VIDEO_TYPES, type VideoType } from "@worker/social/rules";

const isVideoType = (type: string): type is VideoType => type in VIDEO_TYPES;

/** Sends a video in parts, with a still from it as the cover. `onProgress` gets 0 to 1. */
export async function uploadVideo(file: File, onProgress: (done: number) => void): Promise<SocialMedia> {
  if (!isVideoType(file.type)) throw new Error("Videos need to be MP4 or MOV");
  if (file.size > MAX_VIDEO_BYTES) throw new Error(`Videos can be up to ${MAX_VIDEO_BYTES / 1024 / 1024} MB`);
  const { duration, cover } = await readVideo(file);
  const { key, upload_id, part_bytes } = await unwrap(crm.social.media.videos.$post({ json: { type: file.type, size: file.size, duration } }));
  if (cover) await postImage(`/api/crm/social/media/videos/cover?${new URLSearchParams({ key })}`, cover);
  const parts: { partNumber: number; etag: string }[] = [];
  for (let start = 0; start < file.size; start += part_bytes) {
    const body = file.slice(start, start + part_bytes);
    const query = new URLSearchParams({ key, upload_id, part: String(parts.length + 1) });
    // A raw body isn't modelled by the typed client.
    parts.push(await unwrap(fetch(`/api/crm/social/media/videos/part?${query}`, { method: "PUT", body, credentials: "include" }) as Promise<Response & { json(): Promise<{ partNumber: number; etag: string }> }>));
    onProgress(Math.min(1, (start + part_bytes) / file.size));
  }
  return (await unwrap(crm.social.media.videos.finish.$post({ json: { key, upload_id, parts } }))).media;
}

/** The video's length and a frame from its first second; no cover if this browser can't play the file. */
async function readVideo(file: File): Promise<{ duration: number | null; cover: File | null }> {
  const video = document.createElement("video");
  const url = URL.createObjectURL(file);
  try {
    const reached = (event: "loadeddata" | "seeked") =>
      new Promise<void>((resolve, reject) => {
        video.addEventListener(event, () => resolve(), { once: true });
        video.addEventListener("error", () => reject(new Error("Unreadable video")), { once: true });
      });
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    const loaded = reached("loadeddata");
    video.src = url;
    await loaded;
    const seeked = reached("seeked");
    video.currentTime = Math.min(1, video.duration / 2);
    await seeked;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")!.drawImage(video, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
    return { duration: video.duration, cover: blob && new File([blob], "cover.jpg", { type: "image/jpeg" }) };
  } catch {
    return { duration: null, cover: null };
  } finally {
    URL.revokeObjectURL(url);
  }
}
