import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileNode } from "./platform";

const fetchLiveTreeMock = vi.fn<() => Promise<FileNode[] | null>>();
const maybeSingleMock = vi.fn<() => Promise<{ data: { tree: FileNode[] } | null; error: unknown }>>();

vi.mock("./host", () => ({
  fetchLiveTree: (...args: unknown[]) => fetchLiveTreeMock(...(args as [])),
}));

vi.mock("./supabase", () => ({
  getSupabase: async () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: maybeSingleMock,
        }),
      }),
    }),
  }),
}));

import { loadWebTree } from "./webLibrary";

beforeEach(() => {
  fetchLiveTreeMock.mockReset();
  maybeSingleMock.mockReset();
});

describe("loadWebTree", () => {
  it("uses the live PC tree when the host is online", async () => {
    fetchLiveTreeMock.mockResolvedValue([
      {
        path: "New Folder",
        name: "New Folder",
        type: "folder",
        children: [{ path: "New Folder/ep1.mp4", name: "ep1.mp4", type: "video" }],
      },
    ]);

    const tree = await loadWebTree("/lib-1");
    expect(tree).toEqual([
      {
        path: "/lib-1/New Folder",
        name: "New Folder",
        type: "folder",
        children: [{ path: "/lib-1/New Folder/ep1.mp4", name: "ep1.mp4", type: "video" }],
      },
    ]);
    expect(maybeSingleMock).not.toHaveBeenCalled();
  });

  it("falls back to the Supabase snapshot when the PC is offline", async () => {
    fetchLiveTreeMock.mockResolvedValue(null);
    maybeSingleMock.mockResolvedValue({
      data: {
        tree: [{ path: "01.mp4", name: "01.mp4", type: "video" }],
      },
      error: null,
    });

    const tree = await loadWebTree("/lib-1");
    expect(tree).toEqual([{ path: "/lib-1/01.mp4", name: "01.mp4", type: "video" }]);
  });

  it("throws when both live host and snapshot are unavailable", async () => {
    fetchLiveTreeMock.mockResolvedValue(null);
    maybeSingleMock.mockResolvedValue({ data: null, error: null });

    await expect(loadWebTree("/lib-1")).rejects.toThrow("no snapshot for library lib-1");
  });
});
