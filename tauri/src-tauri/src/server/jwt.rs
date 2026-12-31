use std::time::{Duration, Instant};

use jsonwebtoken::jwk::{Jwk, JwkSet};
use jsonwebtoken::{decode, decode_header, Algorithm, DecodingKey, Validation};
use serde::Deserialize;
use tokio::sync::RwLock;

const KEYS_TTL: Duration = Duration::from_secs(10 * 60);
// Bounds how often a token with an unknown `kid` can make us refetch.
const MIN_REFETCH_INTERVAL: Duration = Duration::from_secs(30);
const AUDIENCE: &str = "authenticated";

#[derive(Debug, Deserialize)]
pub struct Claims {
    pub sub: String,
    #[serde(default)]
    #[allow(dead_code, reason = "part of the shared contract; no route reads it yet")]
    pub email: String,
    #[serde(default)]
    amr: Vec<serde_json::Value>,
}

impl Claims {
    fn signed_in_with_password(&self) -> bool {
        self.amr
            .iter()
            .any(|entry| entry.get("method").and_then(|method| method.as_str()) == Some("password"))
    }
}

#[derive(Debug)]
pub enum AuthError {
    Invalid,
    KeysUnavailable,
}

struct FetchedKeys {
    keys: JwkSet,
    fetched_at: Instant,
}

pub struct JwksCache {
    url: String,
    issuer: String,
    http: reqwest::Client,
    cached: RwLock<Option<FetchedKeys>>,
}

impl JwksCache {
    pub fn new(supabase_url: &str, http: reqwest::Client) -> Self {
        let auth_url = format!("{}/auth/v1", supabase_url.trim_end_matches('/'));
        Self {
            url: format!("{auth_url}/.well-known/jwks.json"),
            issuer: auth_url,
            http,
            cached: RwLock::new(None),
        }
    }

    async fn key(&self, kid: &str) -> Result<Jwk, AuthError> {
        if let Some(jwk) = self.cached_key(kid, KEYS_TTL).await {
            return Ok(jwk);
        }
        let mut cached = self.cached.write().await;
        let recently_fetched = cached
            .as_ref()
            .is_some_and(|c| c.fetched_at.elapsed() < MIN_REFETCH_INTERVAL);
        if !recently_fetched {
            *cached = Some(self.fetch().await?);
        }
        cached
            .as_ref()
            .and_then(|c| c.keys.find(kid).cloned())
            .ok_or(AuthError::Invalid)
    }

    async fn cached_key(&self, kid: &str, max_age: Duration) -> Option<Jwk> {
        let cached = self.cached.read().await;
        let fresh = cached.as_ref().filter(|c| c.fetched_at.elapsed() < max_age)?;
        fresh.keys.find(kid).cloned()
    }

    async fn fetch(&self) -> Result<FetchedKeys, AuthError> {
        let response = self
            .http
            .get(&self.url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|_| AuthError::KeysUnavailable)?;
        let keys = response
            .json::<JwkSet>()
            .await
            .map_err(|_| AuthError::KeysUnavailable)?;
        Ok(FetchedKeys { keys, fetched_at: Instant::now() })
    }
}

pub async fn verify_token(jwks: &JwksCache, token: &str) -> Result<Claims, AuthError> {
    let header = decode_header(token).map_err(|_| AuthError::Invalid)?;
    // Only asymmetric algorithms: an HS256 token would mean the project still
    // uses the legacy shared secret, which never lives on this machine.
    if !matches!(header.alg, Algorithm::ES256 | Algorithm::RS256) {
        return Err(AuthError::Invalid);
    }
    let kid = header.kid.ok_or(AuthError::Invalid)?;
    let jwk = jwks.key(&kid).await?;
    let key = DecodingKey::from_jwk(&jwk).map_err(|_| AuthError::Invalid)?;
    let mut validation = Validation::new(header.alg);
    validation.set_issuer(&[&jwks.issuer]);
    validation.set_audience(&[AUDIENCE]);
    let data = decode::<Claims>(token, &key, &validation).map_err(|_| AuthError::Invalid)?;
    // Refused here and not left to the allowlist: its cache is per user, so it
    // cannot tell a password session from the same user's own sign-in.
    if data.claims.signed_in_with_password() {
        return Err(AuthError::Invalid);
    }
    Ok(data.claims)
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{encode, EncodingKey, Header};
    use serde_json::json;

    // Throwaway P-256 key generated for these tests only.
    const TEST_KEY_PEM: &str = "-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQga/FdZlLYCypmyPN8
u9pEnMt7C2qIYxOo7gamIwtWTXahRANCAAQdfID2P+xDap9DYEl4/kHD7iHr655N
yDsSQpenA9wkU+VT8fnhBljfD+BmRiTlO4BFyyMChK5D9s6bmB4wVGXS
-----END PRIVATE KEY-----";
    const SUPABASE_URL: &str = "http://127.0.0.1:54321";
    const KID: &str = "test-key";

    fn cache_with_test_key() -> JwksCache {
        let encoding = EncodingKey::from_ec_pem(TEST_KEY_PEM.as_bytes()).unwrap();
        let mut jwk = Jwk::from_encoding_key(&encoding, Algorithm::ES256).unwrap();
        jwk.common.key_id = Some(KID.into());
        let cache = JwksCache::new(SUPABASE_URL, reqwest::Client::new());
        *cache.cached.try_write().unwrap() = Some(FetchedKeys {
            keys: JwkSet { keys: vec![jwk] },
            fetched_at: Instant::now(),
        });
        cache
    }

    fn token(claims: serde_json::Value) -> String {
        let mut header = Header::new(Algorithm::ES256);
        header.kid = Some(KID.into());
        let key = EncodingKey::from_ec_pem(TEST_KEY_PEM.as_bytes()).unwrap();
        encode(&header, &claims, &key).unwrap()
    }

    fn in_one_hour() -> u64 {
        jsonwebtoken::get_current_timestamp() + 3600
    }

    #[tokio::test]
    async fn accepts_a_valid_token() {
        let token = token(json!({
            "sub": "user-1", "email": "a@example.com", "aud": AUDIENCE,
            "iss": format!("{SUPABASE_URL}/auth/v1"), "exp": in_one_hour(),
        }));
        let claims = verify_token(&cache_with_test_key(), &token).await.unwrap();
        assert_eq!(claims.sub, "user-1");
        assert_eq!(claims.email, "a@example.com");
    }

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

    #[tokio::test]
    async fn rejects_another_issuer() {
        let token = token(json!({
            "sub": "user-1", "aud": AUDIENCE,
            "iss": "https://evil.example/auth/v1", "exp": in_one_hour(),
        }));
        assert!(verify_token(&cache_with_test_key(), &token).await.is_err());
    }

    #[tokio::test]
    async fn rejects_another_audience() {
        let token = token(json!({
            "sub": "user-1", "aud": "anon",
            "iss": format!("{SUPABASE_URL}/auth/v1"), "exp": in_one_hour(),
        }));
        assert!(verify_token(&cache_with_test_key(), &token).await.is_err());
    }

    #[tokio::test]
    async fn rejects_an_expired_token() {
        let token = token(json!({
            "sub": "user-1", "aud": AUDIENCE,
            "iss": format!("{SUPABASE_URL}/auth/v1"), "exp": 1_000,
        }));
        assert!(verify_token(&cache_with_test_key(), &token).await.is_err());
    }

    #[tokio::test]
    async fn rejects_a_symmetric_token() {
        let token = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "sub": "user-1", "aud": AUDIENCE, "exp": in_one_hour() }),
            &EncodingKey::from_secret(b"guessable"),
        )
        .unwrap();
        assert!(verify_token(&cache_with_test_key(), &token).await.is_err());
    }
}
