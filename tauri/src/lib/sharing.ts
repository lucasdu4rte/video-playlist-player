import { currentAccount, onAccountChange, type Account } from "@/lib/auth";
import { relativizeTree } from "@/lib/libraryPath";
import {
  SEP,
  isTauri,
  onSharingHeartbeatTick,
  onTrayToggleWeb,
  onTunnelExited,
  pathExists,
  scanFolder,
  setServerLibraries,
  setTrayState,
  showMainWindow,
  startServer,
  startTunnel,
  stopServer,
  stopTunnel,
  tunnelStatus,
  type FileNode,
} from "@/lib/platform";
import {
  Recents,
  clearWebAccessDesired,
  getWebAccessDesired,
  setWebAccessDesired,
} from "@/lib/store";
import { getSupabase, supabaseConfigured } from "@/lib/supabase";
import { rememberLibrary } from "@/lib/sync";

export type SharingStatus = "disabled" | "starting" | "online" | "degraded";

const HEARTBEAT_MS = 60_000;
const HEARTBEAT_MIN_GAP_MS = 40_000;
const RETRY_DELAYS_MS = [15_000, 30_000, 60_000];
const WEB_ORIGIN: string | null = import.meta.env.VITE_WEB_ORIGIN || null;

// Module state is replaced, never mutated, so the getters below work as
// useSyncExternalStore snapshots.
let account: Account | null = null;
let onWeb: ReadonlySet<string> = new Set();
let onWebLoadedFor: string | null = null;
let tunnelUrl: string | null = null;
let starting = false;
let pendingStart: Promise<string> | null = null;
let sharingGeneration = 0;
let accountGeneration = 0;
let desired = getWebAccessDesired();
let needsInstall = false;
let lastError: string | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempt = 0;
let lastHeartbeatAt = 0;
let refreshingTrees = false;
const lastPublishedTree = new Map<string, string>();
const listeners = new Set<() => void>();
const installRequestListeners = new Set<(downloadBytes: number) => void>();

export function sharingStatus(): SharingStatus {
  if (!account || !desired) return "disabled";
  if (starting) return "starting";
  if (tunnelUrl && !lastError) return "online";
  return "degraded";
}

function syncTray() {
  const status = sharingStatus();
  void setTrayState({
    signedIn: account !== null,
    sharing: status === "online",
    busy: status === "starting",
    degraded: status === "degraded",
    webOrigin: WEB_ORIGIN,
  }).catch(() => {});
}

function changed() {
  for (const listener of listeners) listener();
  syncTray();
}

export function subscribeSharing(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function onNeedsTunnelInstall(listener: (downloadBytes: number) => void): () => void {
  installRequestListeners.add(listener);
  return () => {
    installRequestListeners.delete(listener);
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

export function isSharingEnabled(): boolean {
  return desired;
}

export function isSharingStarting(): boolean {
  return starting;
}

export function sharingError(): string | null {
  return lastError;
}

export function sharingNeedsInstall(): boolean {
  return needsInstall;
}

export function errorMessage(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e) return String(e.message);
  return "Something went wrong";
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
    if (!root || !Recents.hasPath(root)) return [];
    return [{ id, root }];
  });
}

function clearRetry() {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleReconnect() {
  if (!account || !desired || needsInstall || starting || tunnelUrl) return;
  if (retryTimer !== null) return;
  const delay = RETRY_DELAYS_MS[Math.min(retryAttempt, RETRY_DELAYS_MS.length - 1)];
  retryAttempt++;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!account || !desired || needsInstall || starting || tunnelUrl) return;
    enableSharing(account).catch((e) => console.error("reconnect web access failed", e));
  }, delay);
}

async function requireOk(query: PromiseLike<{ error: unknown }>) {
  const { error } = await query;
  if (error) throw error;
}

async function publishHost() {
  if (!account || !tunnelUrl) return;
  lastHeartbeatAt = Date.now();
  const supabase = await getSupabase();
  await requireOk(
    supabase
      .from("hosts")
      .upsert(
        { owner_id: account.userId, url: tunnelUrl, updated_at: now() },
        { onConflict: "owner_id" }
      )
  );
  if (lastError !== null) {
    lastError = null;
    changed();
  }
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

async function ensureOnWebLoaded(owner: Account): Promise<void> {
  if (onWebLoadedFor === owner.userId) return;
  const loaded = await loadOnWeb(owner);
  if (account?.userId !== owner.userId) return;
  onWeb = loaded;
  onWebLoadedFor = owner.userId;
  changed();
}

async function publishTreeFromDisk(libraryId: string, force = false) {
  const root = Recents.pathFor(libraryId);
  if (!root || !Recents.hasPath(root) || !(await pathExists(root))) return;
  await publishTree(libraryId, await scanFolder(root), root, force);
}

export async function publishTree(
  libraryId: string,
  roots: FileNode[],
  root: string,
  force = false
): Promise<void> {
  // Folder and file names leave the machine only for libraries the owner shared.
  if (!onWeb.has(libraryId)) return;
  const relTree = relativizeTree(roots, root, SEP);
  const serialized = JSON.stringify(relTree);
  if (!force && lastPublishedTree.get(libraryId) === serialized) return;

  const supabase = await getSupabase();
  await requireOk(
    supabase
      .from("library_trees")
      .upsert(
        { library_id: libraryId, tree: relTree, scanned_at: now() },
        { onConflict: "library_id" }
      )
  );
  lastPublishedTree.set(libraryId, serialized);
}

export async function refreshSharedTrees(force = false): Promise<void> {
  if (!account || refreshingTrees || onWeb.size === 0) return;
  refreshingTrees = true;
  try {
    if (isSharing()) await setServerLibraries(sharedLibraries());
    for (const id of [...onWeb]) {
      await publishTreeFromDisk(id, force).catch((e) =>
        console.error("publish tree failed", e)
      );
    }
  } finally {
    refreshingTrees = false;
  }
}

export async function syncSharedLibrary(libraryId: string): Promise<void> {
  if (!onWeb.has(libraryId)) return;
  if (isSharing()) await setServerLibraries(sharedLibraries());
  await publishTreeFromDisk(libraryId, true);
}

function runHeartbeatTick() {
  if (!account || !tunnelUrl) return;
  if (Date.now() - lastHeartbeatAt < HEARTBEAT_MIN_GAP_MS) return;
  publishHost().catch((e) => {
    console.error("host heartbeat failed", e);
    lastError = errorMessage(e);
    changed();
  });
  refreshSharedTrees().catch((e) => console.error("tree refresh failed", e));
}

async function startSharingInternal(owner: Account, gen: number): Promise<string> {
  const cancelled = () => gen !== sharingGeneration || account?.userId !== owner.userId;

  try {
    const status = await tunnelStatus();
    if (cancelled()) throw new Error("Web access start cancelled");
    if (!status.installed) {
      needsInstall = true;
      throw new Error("cloudflared is not installed");
    }
    needsInstall = false;

    await ensureOnWebLoaded(owner);
    if (cancelled()) throw new Error("Web access start cancelled");

    await startServer(sharedLibraries());
    if (cancelled()) {
      await stopServer().catch(() => {});
      throw new Error("Web access start cancelled");
    }

    const url = await startTunnel();
    if (cancelled()) {
      await Promise.allSettled([stopTunnel(), stopServer()]);
      throw new Error("Web access start cancelled");
    }

    tunnelUrl = url;
    await publishHost();
    if (cancelled()) {
      tunnelUrl = null;
      await Promise.allSettled([stopTunnel(), stopServer(), deleteHost(owner.userId)]);
      throw new Error("Web access start cancelled");
    }

    starting = false;
    lastError = null;
    retryAttempt = 0;
    clearRetry();
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = setInterval(runHeartbeatTick, HEARTBEAT_MS);
    changed();
    refreshSharedTrees(true).catch((e) => console.error("publish tree failed", e));
    return url;
  } catch (e) {
    if (cancelled()) {
      starting = false;
      changed();
      throw e;
    }
    await disableSharing({ preservePreference: true });
    lastError = errorMessage(e);
    changed();
    scheduleReconnect();
    throw e;
  } finally {
    if (gen === sharingGeneration) pendingStart = null;
  }
}

export function enableSharing(owner: Account): Promise<string> {
  desired = true;
  setWebAccessDesired(true);
  clearRetry();
  if (tunnelUrl) {
    if (lastError) {
      lastError = null;
      changed();
      void publishHost().catch((e) => {
        lastError = errorMessage(e);
        changed();
      });
    }
    return Promise.resolve(tunnelUrl);
  }
  if (pendingStart) return pendingStart;

  account = owner;
  const gen = ++sharingGeneration;
  starting = true;
  lastError = null;
  changed();

  pendingStart = startSharingInternal(owner, gen);
  return pendingStart;
}

export async function disableSharing(options?: { preservePreference?: boolean }): Promise<void> {
  sharingGeneration++;
  pendingStart = null;
  clearRetry();
  if (!options?.preservePreference) {
    desired = false;
    setWebAccessDesired(false);
    needsInstall = false;
    retryAttempt = 0;
  }
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  lastHeartbeatAt = 0;
  const wasPublished = tunnelUrl !== null;
  const ownerId = account?.userId ?? null;
  tunnelUrl = null;
  starting = false;
  lastError = null;
  changed();

  const steps: Promise<unknown>[] = [stopTunnel(), stopServer()];
  if (wasPublished && ownerId) steps.push(deleteHost(ownerId));
  const results = await Promise.allSettled(steps);
  for (const result of results) {
    if (result.status === "rejected") console.error("disable sharing step failed", result.reason);
  }
}

export async function setOnWeb(libraryId: string, value: boolean): Promise<void> {
  if (!account) throw new Error("Sign in to make folders available on the web");
  const root = Recents.pathFor(libraryId);
  const supabase = await getSupabase();
  const timestamp = now();
  if (root && Recents.hasPath(root)) {
    const name = folderName(root);
    await requireOk(
      supabase.from("libraries").upsert({
        id: libraryId,
        owner_id: account.userId,
        name,
        on_web: value,
        last_opened_at: timestamp,
        updated_at: timestamp,
      })
    );
    rememberLibrary(libraryId, name);
  } else {
    await requireOk(
      supabase.from("libraries").update({ on_web: value, updated_at: timestamp }).eq("id", libraryId)
    );
  }

  onWeb = withMember(onWeb, libraryId, value);
  changed();

  if (isSharing()) await setServerLibraries(sharedLibraries());
  if (value) await publishTreeFromDisk(libraryId, true);
  else {
    lastPublishedTree.delete(libraryId);
    await deleteTree(libraryId);
  }
}

export async function requestEnableSharing(): Promise<void> {
  if (starting || !account) return;
  try {
    const status = await tunnelStatus();
    if (status.installed) {
      needsInstall = false;
      await enableSharing(account);
      return;
    }
    needsInstall = true;
    changed();
    await showMainWindow();
    for (const listener of installRequestListeners) listener(status.downloadBytes);
  } catch (e) {
    lastError = errorMessage(e);
    changed();
  }
}

async function handleTrayToggleWeb() {
  if (starting || !account) return;
  if (desired && isSharing()) {
    await disableSharing();
    return;
  }
  await requestEnableSharing();
}

async function handleTunnelExited() {
  if (!tunnelUrl) return;
  await disableSharing({ preservePreference: true });
  lastError = "Cloudflare tunnel disconnected — reconnecting…";
  changed();
  scheduleReconnect();
}

async function applyAccount(next: Account | null) {
  const gen = ++accountGeneration;
  if (!next) {
    if (isSharing() || starting) await disableSharing({ preservePreference: true });
    clearWebAccessDesired();
    desired = getWebAccessDesired();
    account = null;
    onWeb = new Set();
    onWebLoadedFor = null;
    needsInstall = false;
    lastError = null;
    retryAttempt = 0;
    lastPublishedTree.clear();
    changed();
    return;
  }
  account = next;
  desired = getWebAccessDesired();
  changed();

  const loaded = await loadOnWeb(next);
  if (gen !== accountGeneration || account?.userId !== next.userId) return;
  onWeb = loaded;
  onWebLoadedFor = next.userId;
  changed();

  if (isSharing()) {
    await setServerLibraries(sharedLibraries());
    void refreshSharedTrees();
    return;
  }
  if (!desired || starting) return;

  const status = await tunnelStatus().catch(() => null);
  if (gen !== accountGeneration || account?.userId !== next.userId) return;
  if (!status?.installed) {
    needsInstall = true;
    lastError = "Download cloudflared to share on the web";
    changed();
    return;
  }
  needsInstall = false;
  enableSharing(next).catch((e) => console.error("auto-start web access failed", e));
}

export function trackAccount(): () => void {
  if (!isTauri || !supabaseConfigured) return () => {};
  const report = (e: unknown) => console.error("sharing state failed", e);
  syncTray();
  currentAccount().then(applyAccount).catch(report);
  const unsubscribe = onAccountChange((next) => {
    applyAccount(next).catch(report);
  });
  const unlistenTray = onTrayToggleWeb(() => {
    handleTrayToggleWeb().catch(report);
  });
  const unlistenHeartbeat = onSharingHeartbeatTick(() => {
    runHeartbeatTick();
  });
  const unlistenTunnelExit = onTunnelExited(() => {
    handleTunnelExited().catch(report);
  });
  const onFocus = () => {
    if (isSharing()) refreshSharedTrees().catch(report);
  };
  const onOnline = () => {
    if (!account || !desired || needsInstall || starting) return;
    if (tunnelUrl) {
      publishHost().catch((e) => {
        lastError = errorMessage(e);
        changed();
      });
      return;
    }
    retryAttempt = 0;
    clearRetry();
    enableSharing(account).catch(report);
  };
  const onUnload = () => {
    void disableSharing({ preservePreference: true });
  };
  window.addEventListener("focus", onFocus);
  window.addEventListener("online", onOnline);
  window.addEventListener("beforeunload", onUnload);
  return () => {
    unsubscribe();
    clearRetry();
    void unlistenTray.then((fn) => fn());
    void unlistenHeartbeat.then((fn) => fn());
    void unlistenTunnelExit.then((fn) => fn());
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("beforeunload", onUnload);
  };
}
