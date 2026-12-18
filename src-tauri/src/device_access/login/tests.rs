use super::*;
use Provider::{Kontur, RustDesk};

const GOOGLE: &str = "accounts.google.com/o/oauth2/v2/auth";

fn request(endpoint: &str, scope: &str) -> Url {
    let mut url = Url::parse(&format!("https://{endpoint}")).unwrap();
    url.query_pairs_mut().extend_pairs([
        ("client_id", "test-client"),
        ("state", "test-state"),
        ("nonce", "test-nonce"),
        ("response_type", "code"),
        (
            "redirect_uri",
            "https://admin.rustdesk.com/api/oidc/callback",
        ),
        ("code_challenge", "test-challenge"),
        ("code_challenge_method", "S256"),
        ("scope", scope),
    ]);
    url
}

#[test]
fn identity_pages_are_only_for_rustdesk_browser_sign_in() {
    for (endpoint, scope, identity) in [
        (GOOGLE, "openid email profile", "Google"),
        ("accounts.google.com/o/oauth2/auth", "openid", "Google"),
        (
            "github.com/login/oauth/authorize",
            "read:user user:email",
            "GitHub",
        ),
        (
            "login.microsoftonline.com/common/oauth2/v2.0/authorize",
            "openid User.Read",
            "Microsoft",
        ),
    ] {
        let url = request(endpoint, scope);
        assert_eq!(provider_for(RustDesk, &url), Some(identity));
        assert_eq!(provider_for(Kontur, &url), None);
        for operator in [RustDesk, Kontur] {
            assert!(!operator.permits(&url, true));
            assert!(!operator.permits_download(&url));
        }
    }
}

#[test]
fn rejects_substitute_endpoints_callbacks_and_grants() {
    let url = request(GOOGLE, "openid email");
    for (from, to) in [
        ("https:", "http:"),
        ("accounts.google.com", "accounts.google.com.invalid"),
        ("accounts.google.com", "accounts.google.com:8443"),
        ("accounts.google.com", "user@accounts.google.com"),
        (GOOGLE, "accounts.google.com/login/oauth/authorize"),
        ("admin.rustdesk.com", "admin.rustdesk.com.invalid"),
        ("callback", "callback%3Fnext%3Dother"),
        ("response_type=code", "response_type=token"),
        ("S256", "plain"),
        ("&nonce=test-nonce", ""),
        ("test-state", "%20"),
        ("test-state", "test%0Astate"),
        ("openid+email", "openid+read%3Auser"),
        ("openid+email", "openid+repo"),
    ] {
        let changed = Url::parse(&url.as_str().replace(from, to)).unwrap();
        assert_eq!(provider_for(RustDesk, &changed), None, "{to}");
    }
}

#[test]
fn rejects_duplicate_or_extra_parameters_and_fragments() {
    let url = request(GOOGLE, "openid");
    for suffix in [
        "&state=second",
        "&%73tate=test-state",
        "&redirect_uri=https://admin.rustdesk.com/api/oidc/callback",
        "&prompt=consent",
        "#fragment",
    ] {
        let changed = Url::parse(&format!("{url}{suffix}")).unwrap();
        assert_eq!(provider_for(RustDesk, &changed), None, "{suffix}");
    }
}

#[test]
fn one_pending_dialog_per_window_and_no_immediate_replay() {
    let google = request(GOOGLE, "openid");
    let github = request("github.com/login/oauth/authorize", "read:user");
    let now = Instant::now();
    let prompts = Prompts::default();
    assert!(prompts.begin(&google, now));
    assert!(!prompts.begin(&google, now));
    assert!(!prompts.begin(&github, now));
    assert!(Prompts::default().begin(&google, now));
    prompts.finish();
    assert!(!prompts.begin(&google, now + Duration::from_secs(1)));
    assert!(prompts.begin(&google, now + Duration::from_secs(11)));
    prompts.finish();
    assert!(prompts.begin(&github, now + Duration::from_secs(12)));
}
