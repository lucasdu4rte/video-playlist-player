import { describe, expect, it } from "vitest";
import type { FileNode } from "./platform";
import {
  parseWebPath,
  parseWebRoot,
  toRelPath,
  toWebTree,
  webPath,
  webRoot,
} from "./libraryPath";

const ID = "8c1d2f5e-0000-4000-8000-000000000001";

describe("web root convention", () => {
  it("is a slash and the library id, without a trailing slash", () => {
    expect(webRoot(ID)).toBe(`/${ID}`);
  });

  it("round-trips a web path to its rel_path for sync push", () => {
    expect(toRelPath(webPath(ID, "a/b.mp4"), "/" + ID, "/")).toBe("a/b.mp4");
    expect(toRelPath(webPath(ID, "a/b.mp4"), webRoot(ID), "/")).toBe("a/b.mp4");
  });

  it("puts every video of the library under the store prefix root + '/'", () => {
    expect(webPath(ID, "a.mp4").startsWith(webRoot(ID) + "/")).toBe(true);
  });

  it("does not treat a library whose id extends another as nested", () => {
    expect(toRelPath("/abcd/x.mp4", "/abc", "/")).toBeNull();
  });

  it("agrees with parseWebPath", () => {
    expect(parseWebPath(webPath(ID, "a/b.mp4"))).toEqual({
      libraryId: ID,
      relPath: "a/b.mp4",
    });
  });
});

describe("parseWebRoot", () => {
  it("returns the id of a web root", () => {
    expect(parseWebRoot(webRoot(ID))).toBe(ID);
  });

  it("rejects anything that is not exactly a root", () => {
    expect(parseWebRoot(`/${ID}/`)).toBeNull();
    expect(parseWebRoot(webPath(ID, "a.mp4"))).toBeNull();
    expect(parseWebRoot(ID)).toBeNull();
    expect(parseWebRoot("")).toBeNull();
    expect(parseWebRoot("/")).toBeNull();
  });
});

describe("toWebTree", () => {
  const snapshot: FileNode[] = [
    {
      path: "Module 1",
      name: "Module 1",
      type: "folder",
      children: [
        { path: "Module 1/01 Intro.mp4", name: "01 Intro.mp4", type: "video" },
      ],
    },
    { path: "README.mp4", name: "README.mp4", type: "video" },
  ];

  it("rewrites every path, recursively, keeping names and types", () => {
    expect(toWebTree(ID, snapshot)).toEqual([
      {
        path: `/${ID}/Module 1`,
        name: "Module 1",
        type: "folder",
        children: [
          { path: `/${ID}/Module 1/01 Intro.mp4`, name: "01 Intro.mp4", type: "video" },
        ],
      },
      { path: `/${ID}/README.mp4`, name: "README.mp4", type: "video" },
    ]);
  });

  it("leaves the snapshot untouched", () => {
    const before = structuredClone(snapshot);
    toWebTree(ID, snapshot);
    expect(snapshot).toEqual(before);
  });
});
