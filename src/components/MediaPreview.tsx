import { Film, Image as ImageIcon, Mic2, Music2, Upload } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { MediaCandidate, MediaKind, StyleReference } from "../domain/model";
import { loadMediaBlob } from "../platform/web/database";

function hueFromSeed(seed: string): number {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) % 360;
  }
  return Math.abs(hash);
}

export function useBlobUrl(blobId?: string) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let objectUrl: string | undefined;
    let cancelled = false;
    if (!blobId) {
      setUrl(undefined);
      return;
    }
    loadMediaBlob(blobId).then((blob) => {
      if (!blob || cancelled) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [blobId]);
  return url;
}

function kindIcon(kind: MediaKind, size = 22) {
  if (kind === "video") return <Film size={size} />;
  if (kind === "audio") return <Music2 size={size} />;
  if (kind === "voice") return <Mic2 size={size} />;
  return <ImageIcon size={size} />;
}

export function MediaPreview({ candidate }: { candidate: MediaCandidate }) {
  const blobUrl = useBlobUrl(candidate.blobId);
  const hue = useMemo(() => hueFromSeed(candidate.previewSeed), [candidate.previewSeed]);

  if (candidate.status === "queued" || candidate.status === "generating") {
    return (
      <div className="media-preview media-preview--loading">
        <span className="media-preview__pulse" />
        <span>{candidate.status === "queued" ? "Queued" : "Generating"}</span>
      </div>
    );
  }

  if (candidate.status === "failed") {
    return (
      <div className="media-preview media-preview--failed">
        <strong>Generation failed</strong>
        <span>{candidate.errorMessage ?? "The provider could not create this option."}</span>
      </div>
    );
  }

  if (blobUrl) {
    if (candidate.mediaKind === "image") {
      return <img className="media-preview media-preview--asset" src={blobUrl} alt={candidate.label} />;
    }
    if (candidate.mediaKind === "video") {
      return <video className="media-preview media-preview--asset" src={blobUrl} controls preload="metadata" />;
    }
    return (
      <div className="media-preview media-preview--audio">
        {candidate.source === "uploaded" ? <Upload size={18} /> : kindIcon(candidate.mediaKind, 18)}
        <div className="mock-waveform" aria-hidden="true">
          {Array.from({ length: 18 }, (_, index) => (
            <i key={index} style={{ height: `${18 + ((index * 17 + hue) % 54)}%` }} />
          ))}
        </div>
        <audio src={blobUrl} controls preload="metadata" />
      </div>
    );
  }

  return (
    <div
      className={`media-preview media-preview--mock media-preview--${candidate.mediaKind}`}
      style={{
        "--preview-a": `hsl(${hue} 48% 30%)`,
        "--preview-b": `hsl(${(hue + 54) % 360} 54% 12%)`,
      } as React.CSSProperties}
    >
      <span className="media-preview__grid" />
      <span className="media-preview__icon">{kindIcon(candidate.mediaKind)}</span>
      {candidate.mediaKind === "audio" || candidate.mediaKind === "voice" ? (
        <span className="mock-waveform" aria-hidden="true">
          {Array.from({ length: 20 }, (_, index) => (
            <i key={index} style={{ height: `${20 + ((index * 19 + hue) % 66)}%` }} />
          ))}
        </span>
      ) : null}
      <strong>{candidate.label}</strong>
      <small>{candidate.source === "uploaded" ? "Uploaded media" : "Generated preview"}</small>
    </div>
  );
}

export function StyleReferencePreview({ reference }: { reference: StyleReference }) {
  const blobUrl = useBlobUrl(reference.blobId);
  const hue = hueFromSeed(reference.previewSeed);
  return blobUrl ? (
    <img src={blobUrl} alt={reference.name} />
  ) : (
    <div
      className="style-reference__placeholder"
      style={{
        "--preview-a": `hsl(${hue} 45% 28%)`,
        "--preview-b": `hsl(${(hue + 60) % 360} 50% 12%)`,
      } as React.CSSProperties}
    >
      <ImageIcon size={24} />
    </div>
  );
}
