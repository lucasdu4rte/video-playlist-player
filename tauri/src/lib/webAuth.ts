import { getSupabase } from "./supabase";

export async function signInWithGoogleRedirect(): Promise<void> {
  const supabase = await getSupabase();
  const { error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: window.location.origin },
  });
  if (error) throw error;
}

// Creating the user is fine: the allowlist, not the account, decides access.
export async function sendEmailLink(email: string): Promise<void> {
  const supabase = await getSupabase();
  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { emailRedirectTo: window.location.origin, shouldCreateUser: true },
  });
  if (error) throw error;
}

export async function isAllowed(): Promise<boolean> {
  const supabase = await getSupabase();
  const { data, error } = await supabase.rpc("is_allowed");
  if (error) throw error;
  return data === true;
}
