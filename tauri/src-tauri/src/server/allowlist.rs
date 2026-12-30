use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const ALLOWED_TTL: Duration = Duration::from_secs(5 * 60);

/// Asks Supabase whether the caller's email is on the allowlist, remembering
/// positive answers briefly so every tree request doesn't round-trip.
pub struct Allowlist {
    rpc_url: String,
    api_key: String,
    http: reqwest::Client,
    allowed_at: Mutex<HashMap<String, Instant>>,
}

impl Allowlist {
    pub fn new(supabase_url: &str, api_key: &str, http: reqwest::Client) -> Self {
        Self {
            rpc_url: format!("{}/rest/v1/rpc/is_allowed", supabase_url.trim_end_matches('/')),
            api_key: api_key.to_string(),
            http,
            allowed_at: Mutex::new(HashMap::new()),
        }
    }

    pub async fn is_allowed(&self, user_id: &str, token: &str) -> bool {
        if self.recently_allowed(user_id) {
            return true;
        }
        if !self.ask_supabase(token).await {
            return false;
        }
        self.allowed_at
            .lock()
            .unwrap()
            .insert(user_id.to_string(), Instant::now());
        true
    }

    fn recently_allowed(&self, user_id: &str) -> bool {
        self.allowed_at
            .lock()
            .unwrap()
            .get(user_id)
            .is_some_and(|at| at.elapsed() < ALLOWED_TTL)
    }

    async fn ask_supabase(&self, token: &str) -> bool {
        let response = self
            .http
            .post(&self.rpc_url)
            .header("apikey", &self.api_key)
            .bearer_auth(token)
            .json(&serde_json::json!({}))
            .send()
            .await
            .and_then(|r| r.error_for_status());
        let Ok(response) = response else {
            return false;
        };
        response.json::<bool>().await.unwrap_or(false)
    }
}
