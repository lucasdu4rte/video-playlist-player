import { currentAccount, onAccountChange, type Account } from "@/lib/auth";
import { relativizeTree } from "@/lib/libraryPath";
import {
  SEP,
  isTauri,
  pathExists,
  scanFolder,
  setServerLibraries,
  startServer,
  startTunnel,
  stopServer,
  stopTunnel,
  tunnelStatus,
  type FileNode,
} from "@/lib/platform";
import { Recents } from "@/lib/store";
import { getSupabase, supabaseConfigured } from "@/lib/supabase";
import { upsertLibrary } from "@/lib/sync";

const HEARTBEAT_MS = 60_000;

// Module state is replaced, never mutated, so the getters below work as
// useSyncExternalStore snapshots.
let account: Account | null = null;
let onWeb: ReadonlySet<string> = new Set();
let tunnelUrl: string | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function changed() {
  for (const listener of listeners) listener();
}

export function subscribeSharing(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function sharingAccount(): Account | null {
  return account;
}

export function onWebLibraries(): ReadonlySet<string> {
  return onWeb;
}

export function isSharing(): boolean {
  return tunnelUrl !== null;
}

function now() {
  return new Date().toISOString();
}

function folderName(root: string) {
  return root.split(/[\\/]/).filter(Boolean).pop() ?? root;
}

function withMember(set: ReadonlySet<string>, id: string, member: boolean): ReadonlySet<string> {
  const next = new Set(set);
  if (member) next.add(id);
  else next.delete(id);
  return next;
}

function sharedLibraries(): { id: string; root: string }[] {
  return [...onWeb].flatMap((id) => {
    const root = Recents.pathFor(id);
    return root ? [{ id, root }] : [];
  });
}

async function requireOk(query: PromiseLike<{ error: unknown }>) {
  const { error } = await query;
  if (error) throw error;
}

async function publishHost() {
  if (!account || !tunnelUrl) return;
  const supabase = await getSupabase();
  await requireOk(
    supabase
      .from("hosts")
      .upsert(
        { owner_id: account.userId, url: tunnelUrl, updated_at: now() },
        { onConflict: "owner_id" }
      )
  );
}

async function deleteHost(ownerId: string) {
  const supabase = await getSupabase();
  await requireOk(supabase.from("hosts").delete().eq("owner_id", ownerId));
}

async function deleteTree(libraryId: string) {
  const supabase = await getSupabase();
  await requireOk(supabase.from("library_trees").delete().eq("library_id", libraryId));
}

async function loadOnWeb(owner: Account): Promise<ReadonlySet<string>> {
  const supabase = await getSupabase();
  const { data, error } = await supabase
    .from("libraries")
    .select("id")
    .eq("owner_id", owner.userId)
    .eq("on_web", true);
  if (error) throw error;
  return new Set((data ?? []).map((row: { id: string }) => row.id));
}

async function publishTreeFromDisk(libraryId: string) {
  const root = Recents.pathFor(libraryId);
  if (!root || !(await pathExists(root))) return;
  await publishTree(libraryId, await scanFolder(root), root);
}

export async function publishTree(
  libraryId: string,
  roots: FileNode[],
  root: string
): Promise<void> {
  // Folder and file names leave the machine only for libraries the owner shared.
  if (!onWeb.has(libraryId)) return;
  const supabase = await getSupabase();
  await requireOk(
    supabase
      .from("library_trees")
      .upsert(
        { library_id: libraryId, tree: relativizeTree(roots, root, SEP), scanned_at: now() },
        { onConflict: "library_id" }
      )
  );
}

export async function enableSharing(owner: Account): Promise<string> {
  const status = await tunnelStatus();
  if (!status.installed) throw new Error("cloudflared is not installed");
  account = owner;

  let url: string;
  try {
    await startServer(sharedLibraries());
    url = await startTunnel();
    tunnelUrl = url;
    await publishHost();
  } catch (e) {
    await disableSharing();
    throw e;
  }

  heartbeat = setInterval(() => {
    publishHost().catch((e) => console.error("host heartbeat failed", e));
  }, HEARTBEAT_MS);
  changed();
  for (const id of onWeb) {
    publishTreeFromDisk(id).catch((e) => console.error("publish tree failed", e));
  }
  return url;
}

export async function disableSharing(): Promise<void> {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  const wasPublished = tunnelUrl !== null;
  tunnelUrl = null;
  changed();

  const steps = [stopTunnel(), stopServer()];
  if (wasPublished && account) steps.push(deleteHost(account.userId));
  const results = await Promise.allSettled(steps);
  for (const result of results) {
    if (result.status === "rejected") console.error("disable sharing step failed", result.reason);
  }
}

export async function setOnWeb(libraryId: string, value: boolean): Promise<void> {
  if (!account) throw new Error("Sign in to make folders available on the web");
  const root = Recents.pathFor(libraryId);
  if (root) await upsertLibrary(libraryId, folderName(root));
  const supabase = await getSupabase();
  await requireOk(
    supabase.from("libraries").update({ on_web: value, updated_at: now() }).eq("id", libraryId)
  );
  onWeb = withMember(onWeb, libraryId, value);
  changed();

  if (isSharing()) await setServerLibraries(sharedLibraries());
  if (value) await publishTreeFromDisk(libraryId);
  else await deleteTree(libraryId);
}

async function applyAccount(next: Account | null) {
  if (!next) {
    if (isSharing()) await disableSharing();
    account = null;
    onWeb = new Set();
    changed();
    return;
  }
  account = next;
  changed();
  onWeb = await loadOnWeb(next);
  changed();
}

export function trackAccount(): () => void {
  if (!isTauri || !supabaseConfigured) return () => {};
  const report = (e: unknown) => console.error("sharing state failed", e);
  currentAccount().then(applyAccount).catch(report);
  const unsubscribe = onAccountChange((next) => {
    applyAccount(next).catch(report);
  });
  // Best effort: the webview may be gone before the request completes. A row
  // that survives goes stale after 180 s and the web treats the PC as offline.
  const onUnload = () => {
    void disableSharing();
  };
  window.addEventListener("beforeunload", onUnload);
  return () => {
    unsubscribe();
    window.removeEventListener("beforeunload", onUnload);
  };
}
