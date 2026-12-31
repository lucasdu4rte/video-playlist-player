import type { FileNode } from "./platform";
import { fetchLiveTree } from "./host";
import { parseWebRoot, toWebTree } from "./libraryPath";
import { getSupabase } from "./supabase";

export type WebLibrary = { id: string; name: string };

// RLS already hides unshared libraries from guests, but the owner can read all
// of theirs, and the web shows only what is shared for everyone.
export async function listWebLibraries(): Promise<WebLibrary[]> {
  const supabase = await getSupabase();
  const { data, error } = await supabase
    .from("libraries")
    .select("id, name")
    .eq("on_web", true)
    .order("name");
  if (error) throw error;
  return data;
}

export async function loadWebTree(root: string): Promise<FileNode[]> {
  const libraryId = parseWebRoot(root);
  if (!libraryId) throw new Error(`not a web library root: ${root}`);
  const live = await fetchLiveTree(libraryId);
  if (live !== null) return toWebTree(libraryId, live);
  const supabase = await getSupabase();
  const { data, error } = await supabase
    .from("library_trees")
    .select("tree")
    .eq("library_id", libraryId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error(`no snapshot for library ${libraryId}`);
  return toWebTree(libraryId, data.tree as FileNode[]);
}
