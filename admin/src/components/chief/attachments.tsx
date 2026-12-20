"use client";

// Pictures, videos and files in the Chief of Staff page's chat: shown in their message (a grid when several, the
// browser scaling them: width and height set from what the server read of each, lazy-loaded; no thumbnails are made,
// the repo having no image library of its own), a picture opening a lightbox (a native modal dialog: Esc closes, arrows
// move through the stream's pictures, download and open in a new tab), a video with its own controls (metadata only
// until played, never autoplaying), any other file a chip (an icon, its label, its size, Download: never its bytes on
// the page, never a preview), a placeholder for one removed; and the chat bar's draft: pasted, picked or dropped files
// sent as attachments (attach-client.ts), shown in a tray until the message goes.

import { ChevronLeft, ChevronRight, Download, ExternalLink, File as FileIcon, FileX, ImageOff, Paperclip, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { toast } from "sonner";

import { ATTACH_LIMITS, attachmentUrl, formatBytes, formatDuration, type AttachmentView } from "@/lib/chief/attach-core";
import { BASE_PATH } from "@/lib/config";

import { dropUpload, uploadAttachment, UploadFailed } from "./attach-client";
import "./chief-chat.css";

const url = (a: AttachmentView, download = false) => attachmentUrl(BASE_PATH, a.id, download);

/** "screenshot.png · 1.2 MiB" (and a video's length): under each attachment. */
function Caption({ a }: { a: AttachmentView }) {
  return (
    <span className="chf-att-cap" title={a.label}>
      <span className="chf-att-name">{a.label}</span>
      <span className="chf-att-size">
        {formatBytes(a.size)}
        {a.durationMs ? ` · ${formatDuration(a.durationMs)}` : ""}
      </span>
    </span>
  );
}

function Removed({ a, why }: { a: AttachmentView; why?: string }) {
  return (
    <span className="chf-att-gone" role="img" aria-label={`${a.label}: ${why ?? "no longer kept"}`}>
      <ImageOff aria-hidden />
      <span>{why ?? "No longer kept"}</span>
    </span>
  );
}

/** One picture: a button opening the lightbox; a placeholder when its bytes can't be had. */
function Picture({ a, onOpen }: { a: AttachmentView; onOpen: (id: string) => void }) {
  const [broken, setBroken] = useState(false);
  if (a.state === "removed" || broken) return <Removed a={a} why={broken ? "Couldn't be shown" : undefined} />;
  return (
    <button type="button" className="chf-att-pic" onClick={() => onOpen(a.id)} aria-label={`Open the picture ${a.label}`}>
      {/* eslint-disable-next-line @next/next/no-img-element -- served by id from the attachments' route, sized by the server's reading */}
      <img src={url(a)} alt={a.label} width={a.width ?? undefined} height={a.height ?? undefined} loading="lazy" decoding="async" onError={() => setBroken(true)} />
    </button>
  );
}

function Video({ a }: { a: AttachmentView }) {
  const [broken, setBroken] = useState(false);
  if (a.state === "removed" || broken) return <Removed a={a} why={broken ? "Couldn't be played" : undefined} />;
  return (
    <video
      className="chf-att-video"
      controls
      preload="metadata"
      playsInline
      width={a.width ?? 640}
      height={a.height ?? 360}
      // (a media fragment: the browser draws the first frame as the poster, as it doesn't for every WebM with metadata alone)
      src={`${url(a)}#t=0.001`}
      aria-label={a.label}
      onError={() => setBroken(true)}
      {...{ loading: "lazy" }}
    />
  );
}

/**
 * A file that is no picture or video: a chip with a generic icon, its label, its size and Download (by id: the server
 * always sends it as a download, never shown). A removed one says so, without the link.
 */
function FileChip({ a }: { a: AttachmentView }) {
  const gone = a.state === "removed";
  return (
    <div className="chf-att-file" data-state={gone ? "removed" : "ready"}>
      {gone ? <FileX aria-hidden className="chf-att-file-icon" /> : <FileIcon aria-hidden className="chf-att-file-icon" />}
      <span className="chf-att-file-text" title={a.label}>
        <span className="chf-att-file-name">{a.label}</span>
        <span className="chf-att-size">{gone ? "No longer kept" : formatBytes(a.size)}</span>
      </span>
      {!gone && (
        <a className="chf-att-dl" href={url(a, true)} download aria-label={`Download ${a.label}`}>
          <Download aria-hidden /> <span>Download</span>
        </a>
      )}
    </div>
  );
}

/** A message's attachments: its pictures in a grid (one alone larger), then its videos, then its files as chips. */
export function Attachments({ list, onOpen }: { list: AttachmentView[]; onOpen: (id: string) => void }) {
  if (!list.length) return null;
  const pictures = list.filter((a) => a.kind === "image");
  const videos = list.filter((a) => a.kind === "video");
  const files = list.filter((a) => a.kind === "file");
  return (
    <div className="chf-atts" data-testid="chat-attachments">
      {pictures.length > 0 && (
        <div className="chf-att-grid" data-count={Math.min(pictures.length, 3)}>
          {pictures.map((a) => (
            <figure key={a.id} className="chf-att">
              <Picture a={a} onOpen={onOpen} />
              <Caption a={a} />
            </figure>
          ))}
        </div>
      )}
      {videos.map((a) => (
        <figure key={a.id} className="chf-att chf-att-v">
          <Video a={a} />
          <Caption a={a} />
        </figure>
      ))}
      {files.map((a) => (
        <FileChip key={a.id} a={a} />
      ))}
    </div>
  );
}

// ─── The lightbox ───────────────────────────────────────────────────────────

/**
 * The pictures of a stream, one at a time, in a native modal dialog (Esc and a click outside close it; the browser
 * keeps focus in it and gives it back): ← → move, Download, Open in a new tab, Close.
 */
export function Lightbox({ items, index, onIndex, onClose }: { items: AttachmentView[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const a = items[index];
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  const move = useCallback((by: number) => items.length > 1 && onIndex((index + by + items.length) % items.length), [items.length, index, onIndex]);
  if (!a) return null;
  return (
    <dialog
      ref={ref}
      className="chf-lightbox"
      aria-labelledby="chf-lightbox-title"
      {...{ closedby: "any" }}
      onClose={onClose}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          move(1);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          move(-1);
        }
      }}
    >
      <div className="chf-lb-bar">
        <h1 id="chf-lightbox-title" className="chf-lb-title">
          {a.label}
        </h1>
        <span className="chf-lb-meta">
          {formatBytes(a.size)}
          {a.width && a.height ? ` · ${a.width}×${a.height}` : ""}
          {items.length > 1 ? ` · ${index + 1} of ${items.length}` : ""}
        </span>
        <a className="chf-lb-btn" href={url(a, true)} download>
          <Download aria-hidden /> <span className="chf-hide-phone">Download</span>
        </a>
        <a className="chf-lb-btn" href={url(a)} target="_blank" rel="noreferrer">
          <ExternalLink aria-hidden /> <span className="chf-hide-phone">Open in a new tab</span>
        </a>
        <button type="button" className="chf-lb-btn" onClick={() => ref.current?.close()} aria-label="Close" autoFocus>
          <X aria-hidden />
        </button>
      </div>
      <div className="chf-lb-stage">
        {items.length > 1 && (
          <button type="button" className="chf-lb-nav" data-side="prev" onClick={() => move(-1)} aria-label="Previous picture">
            <ChevronLeft aria-hidden />
          </button>
        )}
        {/* eslint-disable-next-line @next/next/no-img-element -- served by id from the attachments' route */}
        <img key={a.id} src={url(a)} alt={a.label} width={a.width ?? undefined} height={a.height ?? undefined} className="chf-lb-img" />
        {items.length > 1 && (
          <button type="button" className="chf-lb-nav" data-side="next" onClick={() => move(1)} aria-label="Next picture">
            <ChevronRight aria-hidden />
          </button>
        )}
      </div>
    </dialog>
  );
}

/** The lightbox of a stream: `open(id)` shows that picture among the stream's pictures (ready ones, in order). */
export function useLightbox(pictures: AttachmentView[]): { open: (id: string) => void; node: ReactNode } {
  const [at, setAt] = useState<{ ids: string[]; index: number } | null>(null);
  const open = useCallback(
    (id: string) => {
      const ids = pictures.map((p) => p.id);
      const index = ids.indexOf(id);
      if (index >= 0) setAt({ ids, index });
    },
    [pictures],
  );
  const items = at ? at.ids.map((id) => pictures.find((p) => p.id === id)).filter((p): p is AttachmentView => !!p) : [];
  const node = at && items.length ? <Lightbox items={items} index={Math.min(at.index, items.length - 1)} onIndex={(index) => setAt({ ...at, index })} onClose={() => setAt(null)} /> : null;
  return { open, node };
}

// ─── The chat bar's draft ───────────────────────────────────────────────────

type Draft = { key: string; name: string; size: number; kind: "image" | "video" | "file"; preview: string | null; share: number; id: string | null; view: AttachmentView | null; abort: AbortController };
const EMPTY: Draft[] = [];

// (the browser's claim, for the tray only until the server says what it is from its bytes)
const kindOf = (f: File): Draft["kind"] => (f.type.startsWith("image/") ? "image" : f.type.startsWith("video/") ? "video" : "file");

/**
 * The attachments of the message being written: `add` sends files at once (a refusal is said and the file dropped),
 * `ids` are the ready ones for the message, `clear` after it is sent; `tray`, `pick` and `dropProps` for the bar.
 * `scope` is whose draft they are (the chat bar's: the view it writes to, each with its own files, kept while another
 * view shows); one upload under way finishes in the scope it was added to.
 */
export function useAttachDraft(focus?: { current: HTMLElement | null }, scope = "") {
  const [all, setAll] = useState<Record<string, Draft[]>>({});
  const items = all[scope] ?? EMPTY;
  const setItems = (f: (list: Draft[]) => Draft[], s = scope) => setAll((m) => ({ ...m, [s]: f(m[s] ?? []) }));
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const patch = useCallback(
    (key: string, p: Partial<Draft>) => setAll((m) => Object.fromEntries(Object.entries(m).map(([s, list]) => [s, list.map((d) => (d.key === key ? { ...d, ...p } : d))]))),
    [],
  );

  // (the handlers read what is on screen and do their side effects themselves, never in a state updater, which React
  // may run twice)
  const add = (files: File[]) => {
    if (!files.length) return;
    const room = ATTACH_LIMITS.perMessage - items.length;
    if (files.length > room) toast.error(`A message has ${ATTACH_LIMITS.perMessage} attachments at most.`);
    const chosen = files.slice(0, Math.max(0, room));
    const fresh = chosen.map(
      (f): Draft => ({
        key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: f.name || "pasted picture",
        size: f.size,
        kind: kindOf(f),
        preview: f.type.startsWith("image/") ? URL.createObjectURL(f) : null,
        share: 0,
        id: null,
        view: null,
        abort: new AbortController(),
      }),
    );
    const s = scope;
    setItems((list) => [...list, ...fresh], s);
    fresh.forEach((d, i) => {
      uploadAttachment(chosen[i], { signal: d.abort.signal, onProgress: (share) => patch(d.key, { share }), onStarted: (id) => patch(d.key, { id }) })
        .then((view) => patch(d.key, { view, share: 1 }))
        .catch((e: unknown) => {
          if (d.abort.signal.aborted) return;
          toast.error(`${d.name}: ${e instanceof UploadFailed ? e.message : "the admin can't be reached right now."}`);
          setItems((l) => l.filter((x) => x.key !== d.key), s);
          if (d.preview) URL.revokeObjectURL(d.preview);
        });
    });
    focus?.current?.focus();
  };

  const remove = (key: string) => {
    const d = items.find((x) => x.key === key);
    if (d) {
      d.abort.abort();
      if (d.id) dropUpload(d.id);
      if (d.preview) URL.revokeObjectURL(d.preview);
    }
    setItems((list) => list.filter((x) => x.key !== key));
  };

  /** After the message went (from `s`, the scope it was sent from): its attachments are its own now (nothing dropped). */
  const clear = (s = scope) => {
    for (const d of all[s] ?? []) if (d.preview) URL.revokeObjectURL(d.preview);
    setItems(() => [], s);
  };

  const ready = items.filter((d) => d.view);
  const busy = items.some((d) => !d.view);

  // (any file pasted: a screenshot, or a file copied in the system's file manager; text pastes as text)
  const onPaste = (e: React.ClipboardEvent) => {
    const files = [...e.clipboardData.files];
    if (!files.length) return false;
    e.preventDefault();
    add(files);
    return true;
  };

  const dropProps = {
    onDragOver: (e: DragEvent) => {
      if (![...e.dataTransfer.types].includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setOver(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) setOver(false);
    },
    onDrop: (e: DragEvent) => {
      if (![...e.dataTransfer.types].includes("Files")) return;
      e.preventDefault();
      setOver(false);
      add([...e.dataTransfer.files]);
    },
    "data-dropping": over ? "" : undefined,
  };

  const pick = (
    <>
      <input
        ref={input}
        type="file"
        hidden
        multiple
        onChange={(e) => {
          add([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
      <button
        type="button"
        className="chf-bar-clip"
        onClick={() => input.current?.click()}
        aria-label="Attach files"
        title="Attach files: pictures and videos are shown, any other file is offered as a download (or paste, or drop them here)"
      >
        <Paperclip aria-hidden />
      </button>
    </>
  );

  const tray = items.length ? (
    <ul className="chf-tray" aria-label="Attachments of your message">
      {items.map((d) => {
        // what the server found it to be, once it has it (an SVG or a HEIC is a file, whatever the browser said)
        const kind = d.view?.kind ?? d.kind;
        return (
          <li key={d.key} className="chf-tray-item" data-state={d.view ? "ready" : "sending"} data-kind={kind}>
            {d.preview && kind === "image" ? (
              // eslint-disable-next-line @next/next/no-img-element -- the browser's own copy of the file being sent
              <img src={d.preview} alt="" className="chf-tray-thumb" />
            ) : (
              <span className="chf-tray-thumb chf-tray-file" aria-hidden>
                {kind === "video" ? "▶" : <FileIcon />}
              </span>
            )}
            <span className="chf-tray-text">
              <span className="chf-tray-name">{d.name}</span>
              <span className="chf-tray-meta">{d.view ? `${d.view.kind === "file" ? "file · " : ""}${formatBytes(d.view.size)}` : `sending ${Math.round(d.share * 100)}% of ${formatBytes(d.size)}`}</span>
            </span>
            {!d.view && <span className="chf-tray-bar" style={{ ["--share" as string]: String(d.share) }} aria-hidden />}
            <button type="button" className="chf-tray-x" onClick={() => remove(d.key)} aria-label={`Remove ${d.name}`}>
              <X aria-hidden />
            </button>
          </li>
        );
      })}
    </ul>
  ) : null;

  return { add, remove, clear, ids: ready.map((d) => d.view!.id), count: items.length, busy, onPaste, dropProps, pick, tray };
}
