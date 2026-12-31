# Security Review Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the two issues found in the 2026-12-31 security review: script injection through subtitle text in the web app, and access by a session that signed in with a password nobody in this app is supposed to have.

**Architecture:** Subtitle files are made inert at the single point where they leave the cache (one Rust function used by both the desktop `stream:` handler and the web `/sub` route), and the web build gets a Content-Security-Policy as a second layer, which requires bundling `hls.js` instead of letting Vidstack fetch it from a CDN. Password sessions are refused in SQL (`is_owner()` / `is_allowed()`, which every RLS policy and the PC server already go through) and again in the PC server's token check, because its allowlist cache is keyed by user and not by session.

**Tech Stack:** Rust (axum 0.8, jsonwebtoken 11, serde_json), React 19 + TypeScript, `@vidstack/react` 1.15.6, `hls.js` 1.7.5, Vitest, Supabase (Postgres + RLS), Vercel (`vercel.json`).

**Spec:** There is no separate spec; the findings below are the requirements.

## Findings this plan fixes

**F1. Stored XSS through subtitle cue text (web build).**
`collect_sidecar_subtitles` copies `.vtt` files verbatim and `srt_to_vtt` only fixes the header and timestamps (`tauri/src-tauri/src/media.rs:576-663`). The `/sub` route and the desktop `vtt_response` serve the cached file unchanged (`server/routes.rs:379-411`, `media.rs:189-203`). Vidstack renders cues with `media-captions` 1.0.4, whose tokenizer decodes HTML entities in text once and whose renderer assigns the result to `innerHTML`:

- text: `&lt;img src=x onerror=…&gt;` becomes a live `<img>`;
- attributes: class, voice and lang values are interpolated as `name="value"` with no escaping, so `<c.x"onmouseover="…>` and `<v Fred" onmouseover="…>` break out of the attribute.

`tauri/vercel.json` sends no CSP, so the handler runs and can read the Supabase session from `localStorage`. The desktop build already has `script-src 'self'` and is not script-exploitable. Subtitles extracted from embedded tracks by ffmpeg go through the same routes and were not confirmed safe.

**F2. Password sessions pass the access checks.**
`public.is_allowed()` accepts any confirmed, allowlisted user whatever the sign-in method (`tauri/supabase/migrations/20260916120000_web_access.sql:67-82`). The app only uses email OTP and Google, but password sign-up is open. Reproduced on the local stack (Auth v2.200.0): a stranger signs up an invited address with a password; if the invited person confirms through the email that sign-up triggered (same subject and template as the real sign-in email) the password stays on the account, survives later OTP sign-ins, and `grant_type=password` returns a session. That session's JWT carries `"amr":[{"method":"password",…}]`; OTP sessions carry `"method":"otp"`, and a refresh keeps the original entries. The PC server caches a positive allowlist answer for 5 minutes keyed by user id (`server/allowlist.rs:26-45`), so a SQL-only fix would still let a password token through while the real guest was recently active.

## Global Constraints

- Cargo commands run from `tauri/src-tauri/`; npm, `npx supabase` and `psql` commands run from `tauri/`.
- The only new dependency is `hls.js` (`^1.7.5`). No other crate or package is added.
- Do not change the desktop CSP in `tauri/src-tauri/tauri.conf.json`.
- Keep the build warning-free: `cargo clippy --all-targets` and `npm run build` must be clean at the end of every task that touches them.
- Comments only where the code cannot carry the reason. No `console.log`.
- Commits follow Conventional Commits with the scopes already in `git log` (`tauri`, `web`, `player`), imperative lowercase subject, no AI attribution trailer.
- Never edit `20260916120000_web_access.sql`; schema changes go in a new migration.
- Responses keep the existing rule: `401` for authentication failures, `404` for everything else.

## Review Focus

- A subtitle with Windows line endings (`\r\n`) still parses: line terminators are preserved exactly. Pinned in Task 1.
- An `.srt` with `<font color="…">` or other unknown tags shows its text without the tags, not an empty cue. Pinned in Task 1.
- A subtitle already in the cache from before this change (including ffmpeg-extracted `emb_N.vtt`) is served inert without clearing the cache. Pinned in Task 1 (route test writes the file straight into the cache).
- A subtitle with bytes that are not valid UTF-8 is still served, not turned into a 404. Pinned in Task 1.
- A token with no `amr` claim keeps working, in SQL and in the PC server. Pinned in Tasks 3 and 4.
- A password session that later adds MFA (so `amr` has two entries) is still refused. Pinned in Tasks 3 and 4.

---

## File Structure

| File | Responsibility |
|---|---|
| `tauri/src-tauri/src/vtt.rs` (new) | Makes WebVTT text inert: `sanitize`, `read_sanitized` |
| `tauri/src-tauri/src/lib.rs` | Declares `mod vtt;` |
| `tauri/src-tauri/src/media.rs` | `vtt_response` serves through `vtt::read_sanitized` |
| `tauri/src-tauri/src/server/routes.rs` | `subtitle` serves through `vtt::read_sanitized` |
| `tauri/src/components/Player.tsx` | Hands Vidstack the bundled `hls.js` |
| `tauri/vercel.json` | CSP header for the web build |
| `tauri/src/lib/webCsp.test.ts` (new) | Pins the CSP directives |
| `tauri/supabase/migrations/20261231120000_reject_password_sessions.sql` (new) | `signed_in_without_password()`, redefined `is_owner()` / `is_allowed()` |
| `tauri/supabase/checks/web_access_rls.sql` | Checks for password sessions |
| `tauri/src-tauri/src/server/jwt.rs` | `verify_token` refuses password sessions |
| `CLAUDE.md` | One line each under Player and Sync |

Tasks are independent of each other and can land in any order.

---

### Task 1: Serve subtitles inert

**Files:**
- Create: `tauri/src-tauri/src/vtt.rs`
- Modify: `tauri/src-tauri/src/lib.rs:1-3` (add `mod vtt;`)
- Modify: `tauri/src-tauri/src/media.rs:189-203` (`vtt_response`)
- Modify: `tauri/src-tauri/src/server/routes.rs:403-410` (`subtitle`)
- Test: `tauri/src-tauri/src/vtt.rs` (unit tests), `tauri/src-tauri/src/server/routes.rs` (route test)

**Interfaces:**
- Produces: `pub fn sanitize(vtt: &str) -> String` and `pub fn read_sanitized(path: &std::path::Path) -> std::io::Result<String>` in `crate::vtt`.

**Sanitizing rules.** Applied to every line alike, with no parsing of cue blocks, so there is no way to disagree with the player about what counts as cue text. Legitimate header and timing lines contain no `<` or `&` and come out unchanged.

1. The six exact strings `<i>`, `</i>`, `<b>`, `</b>`, `<u>`, `</u>` are kept.
2. Any other `<` up to the next `>` on the same line is removed; the text around it stays.
3. A `<` with no `>` after it on the same line is written as `&amp;lt;`.
4. In text, the entities `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&nbsp;`, `&lrm;` and `&rlm;` are decoded once to their character. Then every `&` is written as `&amp;` and every `<` as `&amp;lt;`; other characters go out as they are. (Revised after the final review: the first version encoded every `&` without decoding, which showed `&amp;` literally in native captions on iPhone fullscreen.)
5. `>` and line terminators (`\n`, `\r\n`) are never touched.

The `<` is deliberately double encoded: the in-page player decodes entities once and then parses the result as HTML, so `&amp;lt;` is what displays a literal `<`. The unit tests in `vtt.rs` are the reference for exact outputs; the test block below is the first version. Say so in one comment above `sanitize`, since the reason is not visible in the code.

- [ ] **Step 1: Write the failing unit tests in `vtt.rs`**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_headers_timings_and_basic_styling() {
        let vtt = "WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000 line:0\n<i>Olá</i>, <b>mundo</b><u>!</u>\n";
        assert_eq!(sanitize(vtt), vtt);
    }

    #[test]
    fn entity_encoded_markup_stays_text() {
        assert_eq!(
            sanitize("&lt;img src=x onerror=alert(1)&gt;"),
            "&amp;lt;img src=x onerror=alert(1)&amp;gt;"
        );
    }

    #[test]
    fn escapes_every_ampersand() {
        assert_eq!(sanitize("Tom & Jerry &amp; co"), "Tom &amp; Jerry &amp;amp; co");
    }

    #[test]
    fn drops_tags_that_carry_classes_annotations_or_attributes() {
        assert_eq!(sanitize(r#"<c.x"onmouseover="alert(1)>hi</c>"#), "hi");
        assert_eq!(sanitize(r#"<v Fred" onmouseover="alert(1)>hi</v>"#), "hi");
        assert_eq!(sanitize(r#"<font color="red">hi</font>"#), "hi");
        assert_eq!(sanitize("<00:00:01.500>hi"), "hi");
        assert_eq!(sanitize("<I>hi</I>"), "hi");
    }

    #[test]
    fn an_unclosed_angle_bracket_becomes_text() {
        assert_eq!(sanitize("a < b"), "a &amp;lt; b");
    }

    #[test]
    fn a_tag_cannot_span_lines() {
        assert_eq!(sanitize("<v Fred\nSmith>hi"), "&amp;lt;v Fred\nSmith>hi");
    }

    #[test]
    fn preserves_windows_line_endings() {
        let vtt = "WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\nHi\r\n";
        assert_eq!(sanitize(vtt), vtt);
    }

    #[test]
    fn reads_files_that_are_not_valid_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("side_0.vtt");
        std::fs::write(&path, b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nCaf\xe9 & <b>bar</b>\n").unwrap();
        let text = read_sanitized(&path).unwrap();
        assert!(text.ends_with("Caf\u{fffd} &amp; <b>bar</b>\n"));
    }
}
```

- [ ] **Step 2: Add `mod vtt;` to `lib.rs` and run the tests to see them fail**

Run: `cargo test vtt::`
Expected: compile error, `sanitize` and `read_sanitized` not found.

- [ ] **Step 3: Implement `sanitize` and `read_sanitized`**

`read_sanitized` reads the bytes, converts with `String::from_utf8_lossy`, and returns `sanitize` of that. `sanitize` walks the input with `split_inclusive('\n')` so terminators survive.

- [ ] **Step 4: Run the unit tests**

Run: `cargo test vtt::`
Expected: 8 passed.

- [ ] **Step 5: Write the failing route test in `routes.rs`**

Next to `serves_signed_vtt_subtitles_and_rejects_bad_names`, with the same fixtures, reading the body the way `serves_a_byte_range_of_a_signed_url` does:

```rust
#[tokio::test]
async fn serves_cached_subtitles_with_markup_made_inert() {
    let lib = library();
    let cache = tempfile::tempdir().unwrap();
    let mkv = lib.path().join(MKV_REL);
    let subs_dir = media::subs_dir_for(cache.path(), &mkv).unwrap();
    std::fs::create_dir_all(&subs_dir).unwrap();
    std::fs::write(
        subs_dir.join("emb_0.vtt"),
        "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n&lt;img src=x onerror=alert(1)&gt;\n",
    )
    .unwrap();

    let response = get(
        app_with_cache(lib.path(), cache.path()),
        &signed_sub_uri(MKV_REL, "emb_0.vtt"),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let text = String::from_utf8(body.to_vec()).unwrap();
    assert!(text.contains("&amp;lt;img src=x onerror=alert(1)&amp;gt;"));
    assert!(!text.contains("\n&lt;img"));
}
```

- [ ] **Step 6: Run it to see it fail**

Run: `cargo test serves_cached_subtitles_with_markup_made_inert`
Expected: FAIL on the first `contains` assertion.

- [ ] **Step 7: Route both serving points through `vtt::read_sanitized`**

In `routes::subtitle`, replace the `std::fs::read(subs_dir.join(asset))` with `crate::vtt::read_sanitized(&subs_dir.join(asset))`; a read error stays `404`. In `media::vtt_response`, do the same and compute `CONTENT_LENGTH` from the sanitized text. Nothing changes in `collect_sidecar_subtitles`, `srt_to_vtt` or `extract_embedded_subtitles`: the cache keeps the original text and the serving points are the only way out of it.

- [ ] **Step 8: Run the whole suite and clippy**

Run: `cargo test && cargo clippy --all-targets`
Expected: all tests pass, no warnings.

- [ ] **Step 9: Commit**

```bash
git add tauri/src-tauri/src/vtt.rs tauri/src-tauri/src/lib.rs tauri/src-tauri/src/media.rs tauri/src-tauri/src/server/routes.rs
git commit -m "fix(player): serve subtitle text with markup made inert"
```

---

### Task 2: Bundle hls.js and send a CSP from the web build

Vidstack's HLS provider loads `https://cdn.jsdelivr.net/npm/hls.js@^1.0.0/dist/hls.min.js` at runtime unless it is given a loader. `Player.tsx` gives it none, so any browser without native HLS (Chrome, Firefox, Android) runs CDN code inside the app's origin. A `script-src 'self'` policy would break playback there, and allowing jsDelivr in `script-src` would let any npm package through. So the library is bundled first.

The same `Player.tsx` runs in the desktop app. There it only matters on a webview without native HLS (WebView2 on Windows), where the CDN fetch was already blocked by the desktop CSP and the bundled copy will now load from the app itself. Do not add `worker-src` to the desktop CSP for it: hls.js falls back to the main thread when it cannot start its worker.

**Files:**
- Modify: `tauri/package.json`, `tauri/package-lock.json` (add `hls.js`)
- Modify: `tauri/src/components/Player.tsx:204-208` (`MediaPlayer` props)
- Modify: `tauri/vercel.json`
- Create: `tauri/src/lib/webCsp.test.ts`
- Modify: `CLAUDE.md` (Player section)

**Interfaces:**
- Produces: a `headers` rule in `vercel.json` with `"source": "/(.*)"` carrying the `Content-Security-Policy` header below.

**The policy, exactly:**

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: https://*.trycloudflare.com; connect-src 'self' https://*.supabase.co https://*.trycloudflare.com; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
```

Why each non-obvious source is there: `'unsafe-inline'` styles and `data:`/`blob:` images match the desktop CSP (Vidstack sets inline styles); `https://*.trycloudflare.com` is the only host the tunnel produces (`tunnel/mod.rs:16`), needed in `media-src` for direct and native-HLS playback and in `connect-src` for `/api/*`, hls.js segment requests and subtitle fetches; `media-src blob:` is the MediaSource hls.js attaches; `worker-src blob:` is the worker hls.js builds from a blob.

- [ ] **Step 1: Write the failing CSP test `tauri/src/lib/webCsp.test.ts`**

```ts
import { describe, expect, it } from "vitest";
import vercel from "../../vercel.json";

function directives(): Map<string, string[]> {
  const rule = vercel.headers.find((entry) => entry.source === "/(.*)");
  const csp = rule?.headers.find((header) => header.key === "Content-Security-Policy")?.value ?? "";
  return new Map(
    csp
      .split(";")
      .map((part) => part.trim().split(/\s+/))
      .filter(([name]) => name)
      .map(([name, ...sources]): [string, string[]] => [name, sources])
  );
}

describe("web build content security policy", () => {
  it("runs scripts only from the app's own origin", () => {
    expect(directives().get("script-src")).toEqual(["'self'"]);
    expect(directives().get("default-src")).toEqual(["'self'"]);
  });

  it("reaches Supabase and the tunnel, and nothing else", () => {
    expect(directives().get("connect-src")).toEqual([
      "'self'",
      "https://*.supabase.co",
      "https://*.trycloudflare.com",
    ]);
    expect(directives().get("media-src")).toEqual(["'self'", "blob:", "https://*.trycloudflare.com"]);
  });

  it("lets hls.js start its blob worker", () => {
    expect(directives().get("worker-src")).toEqual(["'self'", "blob:"]);
  });

  it("forbids framing, plugins and base hijacking", () => {
    expect(directives().get("frame-ancestors")).toEqual(["'none'"]);
    expect(directives().get("object-src")).toEqual(["'none'"]);
    expect(directives().get("base-uri")).toEqual(["'self'"]);
    expect(directives().get("form-action")).toEqual(["'self'"]);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `npx vitest run src/lib/webCsp.test.ts`
Expected: FAIL, `vercel.headers` is undefined.

- [ ] **Step 3: Add the `headers` rule to `vercel.json`**

One rule, `"source": "/(.*)"`, one header, the policy string above verbatim. Keep `rewrites` as it is.

- [ ] **Step 4: Run the test**

Run: `npx vitest run src/lib/webCsp.test.ts`
Expected: 4 passed.

- [ ] **Step 5: Install hls.js**

Run: `npm install hls.js@^1.7.5`
Expected: `hls.js` appears under `dependencies` in `package.json`; `package-lock.json` updated.

- [ ] **Step 6: Give Vidstack the bundled library in `Player.tsx`**

Import `isHLSProvider` from `@vidstack/react` and add this prop to `MediaPlayer`. The dynamic import keeps hls.js in its own chunk, fetched only by browsers that need it:

```tsx
onProviderChange={(provider) => {
  if (isHLSProvider(provider)) provider.library = () => import("hls.js");
}}
```

Before writing it, confirm the prop and `provider.library` against the Vidstack 1.x docs (`npx ctx7@latest library "Vidstack" "bundle hls.js with provider.library in React"`).

- [ ] **Step 7: Build both targets**

Run: `npm run build && npm run build:web`
Expected: both succeed with no warnings, and the `build:web` output lists a separate chunk whose name starts with `hls`.

- [ ] **Step 8: Run the full JS suite**

Run: `npx vitest run`
Expected: all tests pass.

- [ ] **Step 9: Document it in `CLAUDE.md`, Player section**

Add one bullet: hls.js is bundled and handed to Vidstack through `provider.library` in `Player.tsx`; removing that makes Vidstack fetch it from jsDelivr, which the web CSP in `vercel.json` blocks.

- [ ] **Step 10: Commit**

```bash
git add tauri/package.json tauri/package-lock.json tauri/src/components/Player.tsx tauri/vercel.json tauri/src/lib/webCsp.test.ts CLAUDE.md
git commit -m "fix(web): bundle hls.js and send a content security policy"
```

---

### Task 3: Refuse password sessions in SQL

**Files:**
- Create: `tauri/supabase/migrations/20261231120000_reject_password_sessions.sql`
- Modify: `tauri/supabase/checks/web_access_rls.sql` (new block before the `-- Anonymous callers` block)
- Modify: `CLAUDE.md` (Sync section)

**Interfaces:**
- Produces: `public.signed_in_without_password() returns boolean`. `is_owner()` and `is_allowed()` keep their signatures and are `false` for a password session.

- [ ] **Step 1: Add the failing checks to `web_access_rls.sql`**

Insert after the stranger block, before `-- Anonymous callers cannot run the sync functions at all.`, in the script's own style:

```sql
-- A session that signed in with a password is nobody, even for an allowlisted, confirmed guest or the owner.
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000b","email":"guest@example.com","role":"authenticated","amr":[{"method":"password","timestamp":1}]}';
do $$ begin
  if (select public.is_allowed()) then raise exception 'guest password session is allowed'; end if;
  if (select count(*) from public.libraries) <> 0 then raise exception 'guest password session sees libraries'; end if;
  if (select count(*) from public.hosts) <> 0 then raise exception 'guest password session sees the host'; end if;
end $$;

set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000b","email":"guest@example.com","role":"authenticated","amr":[{"method":"totp","timestamp":2},{"method":"password","timestamp":1}]}';
do $$ begin
  if (select public.is_allowed()) then raise exception 'guest password session with MFA is allowed'; end if;
end $$;

set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000a","email":"owner@example.com","role":"authenticated","amr":[{"method":"password","timestamp":1}]}';
do $$ begin
  if (select public.is_owner()) then raise exception 'owner password session is the owner'; end if;
  if (select public.is_allowed()) then raise exception 'owner password session is allowed'; end if;
end $$;

set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-00000000000b","email":"guest@example.com","role":"authenticated","amr":[{"method":"otp","timestamp":1}]}';
do $$ begin
  if not (select public.is_allowed()) then raise exception 'guest OTP session is refused'; end if;
end $$;
```

The existing blocks, whose claims have no `amr`, are the check that a token without the claim keeps working. Leave them as they are.

- [ ] **Step 2: Run the checks to see them fail**

Run: `psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -f supabase/checks/web_access_rls.sql`
Expected: `ERROR:  guest password session is allowed`. (Needs the local stack: `npx supabase start`. The script ends in `rollback`, so it leaves nothing behind.)

- [ ] **Step 3: Write the migration**

```sql
-- The app signs people in with an email code or Google only. A password on an
-- account can only have been set by someone who signed the address up before
-- its owner did, so a session that used one is refused everywhere.
create function public.signed_in_without_password() returns boolean
language sql stable set search_path = ''
as $$
  select not coalesce(auth.jwt() -> 'amr', '[]'::jsonb) @> '[{"method":"password"}]'::jsonb;
$$;
```

Then `create or replace` both existing functions with the same language, volatility, `security definer` and `search_path = ''` they have today, changing only the bodies:

- `is_owner()`: the current `exists (...)` **and** `public.signed_in_without_password()`.
- `is_allowed()`: `public.is_owner() or (public.signed_in_without_password() and exists (...current guest query...))`.

End with the same grants the first migration uses, for the new function: `revoke execute ... from public, anon;` and `grant execute ... to authenticated;`.

- [ ] **Step 4: Apply it and run the checks**

Run: `npx supabase migration up && psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -f supabase/checks/web_access_rls.sql`
Expected: last row is `all checks passed`, no `ERROR`.

- [ ] **Step 5: Document it in `CLAUDE.md`, Sync section**

Add one bullet: `is_owner()` and `is_allowed()` refuse a session whose `amr` has a `password` entry; the app never issues one, and the PC server refuses the same tokens in `server/jwt.rs`.

- [ ] **Step 6: Commit**

```bash
git add tauri/supabase/migrations/20261231120000_reject_password_sessions.sql tauri/supabase/checks/web_access_rls.sql CLAUDE.md
git commit -m "fix(tauri): refuse password sessions in the access checks"
```

---

### Task 4: Refuse password sessions in the PC server

The allowlist cache answers by user id for 5 minutes, so the token has to be refused before the cache is consulted. `verify_token` is the one place every `/api/*` request passes first.

**Files:**
- Modify: `tauri/src-tauri/src/server/jwt.rs:13-19` (`Claims`), `:89-104` (`verify_token`)
- Test: `tauri/src-tauri/src/server/jwt.rs` (existing `tests` module)

**Interfaces:**
- Produces: `verify_token` returns `Err(AuthError::Invalid)` for a token whose `amr` array has an entry with `"method": "password"`. `Claims` gains a private field `amr: Vec<serde_json::Value>` with `#[serde(default)]`; its public fields are unchanged.

- [ ] **Step 1: Write the failing tests**

```rust
fn claims_with_amr(amr: serde_json::Value) -> serde_json::Value {
    json!({
        "sub": "user-1", "aud": AUDIENCE,
        "iss": format!("{SUPABASE_URL}/auth/v1"), "exp": in_one_hour(),
        "amr": amr,
    })
}

#[tokio::test]
async fn rejects_a_password_session() {
    let token = token(claims_with_amr(json!([{ "method": "password", "timestamp": 1 }])));
    assert!(verify_token(&cache_with_test_key(), &token).await.is_err());
}

#[tokio::test]
async fn rejects_a_password_session_that_added_mfa() {
    let token = token(claims_with_amr(json!([
        { "method": "totp", "timestamp": 2 },
        { "method": "password", "timestamp": 1 },
    ])));
    assert!(verify_token(&cache_with_test_key(), &token).await.is_err());
}

#[tokio::test]
async fn accepts_an_otp_session() {
    let token = token(claims_with_amr(json!([{ "method": "otp", "timestamp": 1 }])));
    assert!(verify_token(&cache_with_test_key(), &token).await.is_ok());
}
```

`accepts_a_valid_token` already covers a token with no `amr`; it must keep passing untouched.

- [ ] **Step 2: Run them to see the two rejections fail**

Run: `cargo test server::jwt`
Expected: `rejects_a_password_session` and `rejects_a_password_session_that_added_mfa` FAIL; the rest pass.

- [ ] **Step 3: Implement**

Add the `amr` field, a private `fn signed_in_with_password(&self) -> bool` on `Claims` (true when any entry's `method` is the string `password`), and return `Err(AuthError::Invalid)` from `verify_token` when it is true. One comment at the check, saying the allowlist cache is per user and so cannot tell two sessions of one user apart.

- [ ] **Step 4: Run the suite and clippy**

Run: `cargo test && cargo clippy --all-targets`
Expected: all tests pass, no warnings.

- [ ] **Step 5: Commit**

```bash
git add tauri/src-tauri/src/server/jwt.rs
git commit -m "fix(tauri): refuse password sessions on the pc server"
```

---

## Rollout (after the tasks, each needs the owner's go-ahead)

1. **Database, before the branch is pushed:** `npx supabase db push` to the hosted project applies Task 3. It takes effect at once and does not depend on any client release. The repository is public and this document describes how F2 is exploited, so the database goes first. While there, confirm in the hosted Auth settings that manual identity linking is off (it is in the local `config.toml`): with it on, a password session could attach its own Google identity and come back as an OAuth session.
2. **Web:** merging deploys Task 2 to Vercel. Before relying on it, confirm that `VITE_SUPABASE_URL` in the Vercel project is a `https://<ref>.supabase.co` address; a custom domain would need adding to `connect-src`. Then, in the production web app with DevTools open, check that the console shows no CSP violation while doing each of: sign in by email code, sign in with Google, play an `.mp4`, play an `.mkv` in Chrome (hls.js, loaded from the app's own origin), switch a subtitle track on. The Cast button is gone on purpose: its SDK loads from gstatic.com, which the policy does not allow. On an iPhone in fullscreen, a subtitle containing `&amp;` should show `&`; a literal `<` shows as `&lt;` there, which is the accepted cost of keeping it inert in the in-page renderer. If any fails, Vercel's instant rollback restores the previous deployment.
3. **Desktop:** Tasks 1 and 4 ship with the next desktop release. Until the owner's PC runs it, the web player is protected from F1 by the CSP alone.

This playback check cannot be done before deploying: a preview deployment's origin is not in the PC server's CORS list, and local `dev:web` runs Vite's dev server, which the policy would break.

## Not in this plan

- Stopping password sign-up at the Auth server (a `password_verification_attempt` hook). The SQL and server checks make such a session useless, and they travel with the repo's migrations instead of depending on dashboard settings.
- `/auth/callback` being reachable through the tunnel, the 12-hour life of signed media URLs after a guest is removed, and the root `README.md` still saying nothing leaves the machine. All were noted in the review as below the bar.
