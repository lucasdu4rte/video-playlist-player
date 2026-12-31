import type { FileNode } from "./platform";
import { getSupabase } from "./supabase";

export const HOST_OFFLINE_AFTER_MS = 180_000;
const REQUEST_TIMEOUT_MS = 4_000;
const TREE_TIMEOUT_MS = 8_000;
const SIGN_TIMEOUT_MS = 45_000;

export type HostStatus = { url: string | null; online: boolean };

export type AudioTrackInfo = {
  index: number;
  label: string;
  language: string | null;
  default: boolean;
};

export type SubtitleTrack = {
  id: string;
  label: string;
  language: string | null;
  default: boolean;
  src: string;
};

export type ResolvedMedia = {
  src: string;
  audioTracks: AudioTrackInfo[];
  activeAudio: number;
  subtitles: SubtitleTrack[];
};

export type MediaFailure = "offline" | "missing" | "unplayable";

export class MediaUnavailableError extends Error {
  reason: MediaFailure;

  constructor(reason: MediaFailure) {
    super(`media unavailable: ${reason}`);
    this.reason = reason;
  }
}

export function isHostOnline(updatedAt: string, now: number): boolean {
  const at = Date.parse(updatedAt);
  if (Number.isNaN(at)) return false;
  return now - at <= HOST_OFFLINE_AFTER_MS;
}

type HostRow = { url: string; updated_at: string };

async function latestHost(): Promise<HostRow | null> {
  try {
    const supabase = await getSupabase();
    const { data, error } = await supabase
      .from("hosts")
      .select("url, updated_at")
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return data;
  } catch (error) {
    console.error("hosts query failed", error);
    return null;
  }
}

async function answersHealth(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function hostStatus(): Promise<HostStatus> {
  const host = await latestHost();
  if (!host) return { url: null, online: false };
  const url = host.url.replace(/\/+$/, "");
  if (!isHostOnline(host.updated_at, Date.now())) return { url, online: false };
  return { url, online: await answersHealth(url) };
}

// Read the token straight from the client: auth.ts imports platform.ts, which
// imports this module, so going through auth.ts would close an import cycle.
async function bearerToken(): Promise<string> {
  const supabase = await getSupabase();
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new MediaUnavailableError("offline");
  return token;
}

type SignApiResponse = {
  url: string;
  audioTracks?: AudioTrackInfo[];
  activeAudio?: number;
  subtitles?: {
    id: string;
    label: string;
    language: string | null;
    default: boolean;
    url: string;
  }[];
};

export async function signMedia(
  libraryId: string,
  relPath: string,
  audioTrack?: number
): Promise<ResolvedMedia> {
  const host = await hostStatus();
  if (!host.url || !host.online) throw new MediaUnavailableError("offline");
  const token = await bearerToken();
  const payload: { library: string; path: string; audioTrack?: number } = {
    library: libraryId,
    path: relPath,
  };
  if (audioTrack !== undefined) payload.audioTrack = audioTrack;
  const res = await fetch(`${host.url}/api/sign`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(SIGN_TIMEOUT_MS),
  }).catch(() => null);
  if (!res) throw new MediaUnavailableError("offline");
  if (res.status === 404) throw new MediaUnavailableError("missing");
  if (res.status === 422) throw new MediaUnavailableError("unplayable");
  if (!res.ok) throw new MediaUnavailableError("offline");
  const body = (await res.json()) as SignApiResponse;
  return {
    src: host.url + body.url,
    audioTracks: body.audioTracks ?? [],
    activeAudio: body.activeAudio ?? 0,
    subtitles: (body.subtitles ?? []).map((sub) => ({
      id: sub.id,
      label: sub.label,
      language: sub.language,
      default: sub.default,
      src: host.url + sub.url,
    })),
  };
}

export async function fetchLiveTree(libraryId: string): Promise<FileNode[] | null> {
  const host = await hostStatus();
  if (!host.url || !host.online) return null;
  let token: string;
  try {
    token = await bearerToken();
  } catch {
    return null;
  }
  const res = await fetch(`${host.url}/api/tree/${encodeURIComponent(libraryId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TREE_TIMEOUT_MS),
  }).catch(() => null);
  if (!res || !res.ok) return null;
  return (await res.json()) as FileNode[];
}
