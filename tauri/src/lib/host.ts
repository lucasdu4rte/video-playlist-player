import type { FileNode } from "./platform";
import { getSupabase } from "./supabase";

export const HOST_OFFLINE_AFTER_MS = 180_000;
const REQUEST_TIMEOUT_MS = 4_000;
const TREE_TIMEOUT_MS = 8_000;
const SIGN_TIMEOUT_MS = 45_000;

export type HostStatus = { url: string | null; online: boolean };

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

export async function signMediaUrl(libraryId: string, relPath: string): Promise<string> {
  const host = await hostStatus();
  if (!host.url || !host.online) throw new MediaUnavailableError("offline");
  const token = await bearerToken();
  const res = await fetch(`${host.url}/api/sign`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ library: libraryId, path: relPath }),
    signal: AbortSignal.timeout(SIGN_TIMEOUT_MS),
  }).catch(() => null);
  if (!res) throw new MediaUnavailableError("offline");
  if (res.status === 404) throw new MediaUnavailableError("missing");
  if (res.status === 422) throw new MediaUnavailableError("unplayable");
  if (!res.ok) throw new MediaUnavailableError("offline");
  const body = (await res.json()) as { url: string };
  return host.url + body.url;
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
