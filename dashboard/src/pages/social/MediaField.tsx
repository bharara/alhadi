import React from "react";
import { ChevronLeft, ChevronRight, ImagePlus, Images, X } from "lucide-react";
import { toast } from "sonner";
import { MAX_MEDIA } from "@worker/social/rules";
import { crm, errorMessage, unwrap } from "@/lib/api";
import { uploadSocialImage, type SocialMedia } from "@/lib/images";
import { uploadVideo } from "@/lib/video";
import { QueryView, useAction, useQuery } from "@/lib/hooks";
import { Button } from "@/ui/button";
import { cn } from "@/ui/cn";
import { Select } from "@/ui/form";
import { Dialog } from "@/ui/layout";
import { Thumb } from "./shared";

/** The post's photos or video: uploaded, or copied from a property or article. */
export function MediaField({ value, onChange, onBusy }: { value: SocialMedia[]; onChange: React.Dispatch<React.SetStateAction<SocialMedia[]>>; onBusy: (busy: boolean) => void }) {
  const input = React.useRef<HTMLInputElement>(null);
  const [progress, setProgress] = React.useState<string | null>(null);
  const [picking, setPicking] = React.useState(false);

  async function upload(files: File[]) {
    onBusy(true);
    try {
      for (const [i, file] of files.entries()) {
        const label = files.length > 1 ? `Uploading ${i + 1} of ${files.length}` : "Uploading";
        setProgress(label);
        const item = file.type.startsWith("video/") ? await uploadVideo(file, (done) => setProgress(`${label}, ${Math.round(done * 100)}%`)) : await uploadSocialImage(file);
        onChange((current) => [...current, item]);
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setProgress(null);
      onBusy(false);
    }
  }
  const move = (from: number, to: number) =>
    onChange((current) => {
      const next = [...current];
      next.splice(to, 0, ...next.splice(from, 1));
      return next;
    });

  return (
    <div className="flex flex-col gap-3">
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {value.map((item, i) => (
            <li key={item.key} className="group relative">
              <Thumb src={item.thumb} video={item.kind === "video"} className="h-24 w-24" />
              <div className="absolute inset-x-0 bottom-0 flex justify-between rounded-b bg-black/55 px-0.5 text-white">
                <button type="button" aria-label="Move earlier" disabled={i === 0} className="p-1 disabled:opacity-30" onClick={() => move(i, i - 1)}>
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <button type="button" aria-label="Remove" className="p-1" onClick={() => onChange((current) => current.filter((m) => m.key !== item.key))}>
                  <X className="h-3.5 w-3.5" />
                </button>
                <button type="button" aria-label="Move later" disabled={i === value.length - 1} className="p-1 disabled:opacity-30" onClick={() => move(i, i + 1)}>
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" pending={progress !== null} disabled={value.length >= MAX_MEDIA} onClick={() => input.current?.click()}>
          {progress === null && <ImagePlus className="h-4 w-4" />} {progress ?? "Upload photos or a video"}
        </Button>
        <Button variant="outline" size="sm" disabled={progress !== null || value.length >= MAX_MEDIA} onClick={() => setPicking(true)}>
          <Images className="h-4 w-4" /> From a property or article
        </Button>
        <span className="text-xs text-muted-foreground">Up to {MAX_MEDIA} photos, or one MP4 or MOV video</span>
      </div>
      <input
        ref={input}
        type="file"
        hidden
        multiple
        accept="image/*,video/mp4,video/quicktime"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])].slice(0, MAX_MEDIA - value.length);
          e.target.value = "";
          if (files.length) void upload(files);
        }}
      />
      <Dialog open={picking} onClose={() => setPicking(false)} title="Photos from the CRM" width="max-w-2xl">
        <LibraryPicker
          room={MAX_MEDIA - value.length}
          onPicked={(items) => {
            onChange((current) => [...current, ...items]);
            setPicking(false);
          }}
        />
      </Dialog>
    </div>
  );
}

function LibraryPicker({ room, onPicked }: { room: number; onPicked: (items: SocialMedia[]) => void }) {
  const query = useQuery(() => unwrap(crm.social.library.$get()).then((r) => r.groups));
  const [groupId, setGroupId] = React.useState("");
  const [picked, setPicked] = React.useState<string[]>([]);
  const copy = useAction((keys: string[]) => unwrap(crm.social.media.library.$post({ json: { keys } })));
  return (
    <QueryView query={query}>
      {(groups) => {
        const group = groups.find((g) => g.id === groupId) ?? groups[0];
        if (!group) return <p className="text-sm text-muted-foreground">No property or article has photos yet.</p>;
        return (
          <div className="flex flex-col gap-4">
            <Select
              aria-label="Property or article"
              value={group.id}
              options={groups.map((g) => ({ value: g.id, label: `${g.kind === "property" ? "Property" : "Article"} · ${g.title}` }))}
              onChange={(e) => {
                setGroupId(e.target.value);
                setPicked([]);
              }}
            />
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
              {group.photos.map((photo) => {
                const order = picked.indexOf(photo.key) + 1;
                return (
                  <button
                    key={photo.key}
                    type="button"
                    aria-pressed={order > 0}
                    disabled={!order && picked.length >= room}
                    onClick={() => setPicked((keys) => (order ? keys.filter((k) => k !== photo.key) : [...keys, photo.key]))}
                    className={cn("relative overflow-hidden rounded-md ring-offset-2 disabled:opacity-40", order > 0 && "ring-2 ring-primary")}
                  >
                    <Thumb src={photo.thumb} className="aspect-square w-full" />
                    {order > 0 && <span className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">{order}</span>}
                  </button>
                );
              })}
            </div>
            <div className="flex justify-end">
              <Button
                disabled={!picked.length}
                pending={copy.pending}
                onClick={async () => {
                  const result = await copy.run(picked);
                  if (result) onPicked(result.media);
                }}
              >
                Add {picked.length || ""} {picked.length === 1 ? "photo" : "photos"}
              </Button>
            </div>
          </div>
        );
      }}
    </QueryView>
  );
}
