import { beforeEach, describe, expect, it, vi } from "vitest";

// store.ts only needs SEP from platform.ts; mocking it keeps the Tauri bridge
// (which reads `window` at import time) out of the Node test environment.
vi.mock("@/lib/platform", () => ({ SEP: "/" }));

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, String(v)),
  };
}

async function freshStore() {
  vi.resetModules();
  vi.stubGlobal("localStorage", memoryStorage());
  return import("./store");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
});

describe("video stamps and dirty tracking", () => {
  it("stamps and marks dirty when a video is watched", async () => {
    const s = await freshStore();
    s.Watched.setWatched("/lib/a.mp4", true);
    expect(s.videoRecord("/lib/a.mp4")).toEqual({
      watched: true,
      position: null,
      duration: null,
      updatedAt: 1_000,
    });
    expect(s.Dirty.take()).toEqual({ videos: ["/lib/a.mp4"], notes: [] });
    expect(s.Dirty.isEmpty()).toBe(true);
  });

  it("stamps progress and duration writes", async () => {
    const s = await freshStore();
    s.Watched.setProgress("/lib/a.mp4", 42);
    vi.setSystemTime(2_000);
    s.Playback.setDuration("/lib/a.mp4", 600);
    expect(s.videoRecord("/lib/a.mp4")).toEqual({
      watched: false,
      position: 42,
      duration: 600,
      updatedAt: 2_000,
    });
  });

  it("does not stamp a duration that did not change", async () => {
    const s = await freshStore();
    s.Playback.setDuration("/lib/a.mp4", 600);
    s.Dirty.take();
    vi.setSystemTime(5_000);
    s.Playback.setDuration("/lib/a.mp4", 600);
    expect(s.videoRecord("/lib/a.mp4").updatedAt).toBe(1_000);
    expect(s.Dirty.isEmpty()).toBe(true);
  });

  it("marks every cleared video dirty on removeAll", async () => {
    const s = await freshStore();
    s.Watched.setWatched("/lib/a.mp4", true);
    s.Watched.setProgress("/lib/b.mp4", 10);
    s.Watched.setWatched("/other/c.mp4", true);
    s.Dirty.take();
    vi.setSystemTime(3_000);
    s.Watched.removeAll("/lib");
    expect(s.Dirty.take().videos.sort()).toEqual(["/lib/a.mp4", "/lib/b.mp4"]);
    expect(s.videoRecord("/lib/a.mp4")).toMatchObject({ watched: false, updatedAt: 3_000 });
    expect(s.videoRecord("/lib/b.mp4")).toMatchObject({ position: null, updatedAt: 3_000 });
  });

  it("fires a dirty event", async () => {
    const s = await freshStore();
    const listener = vi.fn();
    s.LocalChanges.addEventListener("dirty", listener);
    s.Notes.setNote("hi", "/lib/a.mp4");
    expect(listener).toHaveBeenCalledOnce();
  });

  it("persists the dirty set across reloads", async () => {
    const s = await freshStore();
    s.Notes.setNote("hi", "/lib/a.mp4");
    const storage = localStorage;
    vi.resetModules();
    vi.stubGlobal("localStorage", storage);
    const reloaded = await import("./store");
    expect(reloaded.Dirty.take()).toEqual({ videos: [], notes: ["/lib/a.mp4"] });
  });

  it("restores a batch after a failed push", async () => {
    const s = await freshStore();
    s.Watched.setWatched("/lib/a.mp4", true);
    const batch = s.Dirty.take();
    s.Dirty.restore(batch);
    expect(s.Dirty.take()).toEqual(batch);
  });

  it("re-dirties a taken batch that never finished, after a reload", async () => {
    const s = await freshStore();
    s.Watched.setWatched("/lib/a.mp4", true);
    s.Dirty.take();
    const storage = localStorage;
    vi.resetModules();
    vi.stubGlobal("localStorage", storage);
    const reloaded = await import("./store");
    expect(reloaded.Dirty.take()).toEqual({ videos: ["/lib/a.mp4"], notes: [] });
  });

  it("does not re-dirty a taken batch once done() was called, after a reload", async () => {
    const s = await freshStore();
    s.Watched.setWatched("/lib/a.mp4", true);
    s.Dirty.take();
    s.Dirty.done();
    const storage = localStorage;
    vi.resetModules();
    vi.stubGlobal("localStorage", storage);
    const reloaded = await import("./store");
    expect(reloaded.Dirty.isEmpty()).toBe(true);
  });

  it("does not duplicate a taken batch that was restored, after a reload", async () => {
    const s = await freshStore();
    s.Watched.setWatched("/lib/a.mp4", true);
    const batch = s.Dirty.take();
    s.Dirty.restore(batch);
    const storage = localStorage;
    vi.resetModules();
    vi.stubGlobal("localStorage", storage);
    const reloaded = await import("./store");
    expect(reloaded.Dirty.take()).toEqual({ videos: ["/lib/a.mp4"], notes: [] });
  });
});

describe("removeAll batching", () => {
  it("dispatches exactly one dirty event when clearing watched videos", async () => {
    const s = await freshStore();
    s.Watched.setWatched("/lib/a.mp4", true);
    s.Watched.setWatched("/lib/b.mp4", true);
    s.Watched.setWatched("/lib/c.mp4", true);
    s.Dirty.take();
    const listener = vi.fn();
    s.LocalChanges.addEventListener("dirty", listener);
    s.Watched.removeAll("/lib");
    expect(listener).toHaveBeenCalledOnce();
    expect(s.Dirty.take().videos.sort()).toEqual([
      "/lib/a.mp4",
      "/lib/b.mp4",
      "/lib/c.mp4",
    ]);
  });

  it("dispatches exactly one dirty event when clearing notes", async () => {
    const s = await freshStore();
    s.Notes.setNote("one", "/lib/a.mp4");
    s.Notes.setNote("two", "/lib/b.mp4");
    s.Notes.setNote("three", "/lib/c.mp4");
    s.Dirty.take();
    const listener = vi.fn();
    s.LocalChanges.addEventListener("dirty", listener);
    s.Notes.removeAll("/lib");
    expect(listener).toHaveBeenCalledOnce();
    expect(s.Dirty.take().notes.sort()).toEqual([
      "/lib/a.mp4",
      "/lib/b.mp4",
      "/lib/c.mp4",
    ]);
  });

  it("dispatches no event when there is nothing to clear", async () => {
    const s = await freshStore();
    const listener = vi.fn();
    s.LocalChanges.addEventListener("dirty", listener);
    s.Watched.removeAll("/empty");
    s.Notes.removeAll("/empty");
    expect(listener).not.toHaveBeenCalled();
    expect(s.Dirty.isEmpty()).toBe(true);
  });
});

describe("monotonic stamps", () => {
  it("keeps a video stamp ahead of an applied remote one", async () => {
    const s = await freshStore();
    s.applyVideoRecord("/lib/a.mp4", {
      watched: false,
      position: null,
      duration: null,
      updatedAt: 50_000,
    });
    s.Watched.setWatched("/lib/a.mp4", true);
    expect(s.videoRecord("/lib/a.mp4").updatedAt).toBe(50_001);
  });

  it("keeps a note stamp ahead of an applied remote one", async () => {
    const s = await freshStore();
    s.applyNoteRecord("/lib/a.mp4", { value: "remote", updatedAt: 50_000 });
    s.Notes.setNote("local", "/lib/a.mp4");
    expect(s.noteRecord("/lib/a.mp4").updatedAt).toBe(50_001);
  });
});

describe("remote apply", () => {
  it("applies a video record without marking it dirty", async () => {
    const s = await freshStore();
    s.applyVideoRecord("/lib/a.mp4", {
      watched: false,
      position: 90,
      duration: 600,
      updatedAt: 9_000,
    });
    expect(s.videoRecord("/lib/a.mp4")).toEqual({
      watched: false,
      position: 90,
      duration: 600,
      updatedAt: 9_000,
    });
    expect(s.Dirty.isEmpty()).toBe(true);
  });

  it("drops the position when the remote record is watched", async () => {
    const s = await freshStore();
    s.Watched.setProgress("/lib/a.mp4", 30);
    s.applyVideoRecord("/lib/a.mp4", {
      watched: true,
      position: 30,
      duration: null,
      updatedAt: 9_000,
    });
    expect(s.videoRecord("/lib/a.mp4")).toMatchObject({ watched: true, position: null });
  });

  it("applies and clears notes without marking them dirty", async () => {
    const s = await freshStore();
    s.applyNoteRecord("/lib/a.mp4", { value: "remote", updatedAt: 7_000 });
    expect(s.noteRecord("/lib/a.mp4")).toEqual({ value: "remote", updatedAt: 7_000 });
    s.applyNoteRecord("/lib/a.mp4", { value: "", updatedAt: 8_000 });
    expect(s.Notes.paths()).toEqual([]);
    expect(s.noteRecord("/lib/a.mp4")).toEqual({ value: "", updatedAt: 8_000 });
    expect(s.Dirty.isEmpty()).toBe(true);
  });

  it("reads an unstamped legacy entry as updatedAt 0", async () => {
    vi.resetModules();
    const storage = memoryStorage();
    storage.setItem("notes.v1", JSON.stringify({ "/lib/a.mp4": "old" }));
    vi.stubGlobal("localStorage", storage);
    const s = await import("./store");
    expect(s.noteRecord("/lib/a.mp4")).toEqual({ value: "old", updatedAt: 0 });
  });
});

describe("library ids", () => {
  it("reuses the recent folder id for an existing entry", async () => {
    vi.resetModules();
    const storage = memoryStorage();
    storage.setItem(
      "recentFolders.v1",
      JSON.stringify([{ id: "old-id", name: "Rust", path: "/c/Rust", lastOpenedAt: 1 }])
    );
    vi.stubGlobal("localStorage", storage);
    const s = await import("./store");
    expect(s.Recents.libraryIdFor("/c/Rust")).toBe("old-id");
  });

  it("keeps the id after the folder is removed from recents", async () => {
    const s = await freshStore();
    s.Recents.record("/c/Rust", "Rust");
    const id = s.Recents.libraryIdFor("/c/Rust");
    s.Recents.remove(s.Recents.folders[0].id);
    s.Recents.record("/c/Rust", "Rust");
    expect(s.Recents.folders[0].id).toBe(id);
    expect(s.Recents.libraryIdFor("/c/Rust")).toBe(id);
  });

  it("maps an id back to its path", async () => {
    const s = await freshStore();
    const id = s.Recents.libraryIdFor("/c/Rust");
    expect(s.Recents.pathFor(id)).toBe("/c/Rust");
    expect(s.Recents.pathFor("unknown")).toBeNull();
  });

  it("links a path to an existing library id", async () => {
    const s = await freshStore();
    s.Recents.record("D:/Rust", "Rust");
    s.Recents.link("D:/Rust", "remote-id");
    expect(s.Recents.libraryIdFor("D:/Rust")).toBe("remote-id");
    expect(s.Recents.folders[0].id).toBe("remote-id");
    expect(s.Recents.pathFor("remote-id")).toBe("D:/Rust");
  });

  it("links a path that is not in recents yet", async () => {
    const s = await freshStore();
    s.Recents.link("/c/New", "remote-id");
    expect(s.Recents.libraryIdFor("/c/New")).toBe("remote-id");
    expect(s.Recents.pathFor("remote-id")).toBe("/c/New");
    expect(s.Recents.folders).toEqual([]);
    s.Recents.record("/c/New", "New");
    expect(s.Recents.folders[0].id).toBe("remote-id");
  });

  it("reports whether a folder path is currently in recents", async () => {
    const s = await freshStore();
    expect(s.Recents.hasPath("/c/Rust")).toBe(false);
    s.Recents.record("/c/Rust", "Rust");
    expect(s.Recents.hasPath("/c/Rust")).toBe(true);
    s.Recents.remove(s.Recents.folders[0].id);
    expect(s.Recents.hasPath("/c/Rust")).toBe(false);
  });
});

describe("web access preference", () => {
  it("defaults to true, persists opt-out, and resets on clear", async () => {
    const s = await freshStore();
    expect(s.getWebAccessDesired()).toBe(true);
    s.setWebAccessDesired(false);
    expect(s.getWebAccessDesired()).toBe(false);
    const storage = localStorage;
    vi.resetModules();
    vi.stubGlobal("localStorage", storage);
    const reloaded = await import("./store");
    expect(reloaded.getWebAccessDesired()).toBe(false);
    reloaded.clearWebAccessDesired();
    expect(reloaded.getWebAccessDesired()).toBe(true);
  });
});
