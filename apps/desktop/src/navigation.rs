use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use url::{Host, Url};

// RFC 3986 unreserved characters stay literal; everything else is escaped for query values.
const URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

pub fn encode_uri_component(input: &str) -> String {
    utf8_percent_encode(input, URI_COMPONENT).to_string()
}

pub fn valid_thread_id(id: &str) -> bool {
    !id.starts_with('-')
        && !id.trim().is_empty()
        && id.chars().count() <= 512
        && !id.chars().any(char::is_control)
}

pub fn thread_from_uri(uri: &str) -> Option<String> {
    let segment = uri.strip_prefix("hobotnica://thread/")?;
    if segment.len() > 6144
        || !segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=:@%".contains(&byte))
        || !segment.split('%').skip(1).all(|escape| {
            escape
                .as_bytes()
                .get(..2)
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return None;
    }
    let thread = percent_encoding::percent_decode_str(segment)
        .decode_utf8()
        .ok()?;
    valid_thread_id(&thread).then(|| thread.into_owned())
}

pub fn is_loopback_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(addr)) => addr.is_loopback(),
        Some(Host::Ipv6(addr)) => addr.is_loopback(),
        None => false,
    }
}

pub fn launch_nonce(url: &Url) -> Option<String> {
    url.fragment()
        .and_then(|fragment| {
            url::form_urlencoded::parse(fragment.as_bytes()).find(|(key, _)| key == "nonce")
        })
        .map(|(_, value)| value.into_owned())
        .filter(|nonce| !nonce.is_empty())
}

pub fn with_fresh_nonce(target: &Url, nonce: &str) -> Option<Url> {
    if nonce.len() != 43
        || !nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let mut launch = target.clone();
    let fragment = target.fragment().map_or_else(
        || format!("nonce={nonce}"),
        |fragment| format!("nonce={nonce}&{fragment}"),
    );
    launch.set_fragment(Some(&fragment));
    Some(launch)
}

pub fn url_origin_root(url: &Url) -> Url {
    Url::parse(&url.origin().ascii_serialization()).expect("configured HTTP origin")
}

pub fn with_thread_fragment(mut url: Url, thread: &str, preserve_fragment: bool) -> Url {
    let thread = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("thread", thread)
        .finish();
    let fragment = url
        .fragment()
        .filter(|_| preserve_fragment)
        .map_or_else(|| thread.clone(), |existing| format!("{existing}&{thread}"));
    url.set_fragment(Some(&fragment));
    url
}

pub fn sanitize_launch_target(mut url: Url) -> Url {
    let _ = url.set_username("");
    let _ = url.set_password(None);
    if let Some(fragment) = url.fragment() {
        let fragment = fragment
            .split('&')
            .filter(|part| {
                !url::form_urlencoded::parse(part.as_bytes())
                    .any(|(key, _)| matches!(key.as_ref(), "nonce" | "token" | "thread"))
            })
            .collect::<Vec<_>>()
            .join("&");
        url.set_fragment((!fragment.is_empty()).then_some(fragment.as_str()));
    }
    let query: Vec<_> = url
        .query_pairs()
        .filter(|(key, _)| key != "nonce" && key != "token")
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    url.set_query(None);
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    url
}

pub fn recovery_target(base: &Url, current: Option<&Url>) -> Url {
    current
        .filter(|url| url.scheme() == base.scheme() && url.origin() == base.origin())
        .cloned()
        .map(sanitize_launch_target)
        .unwrap_or_else(|| base.clone())
}

pub fn is_local_fallback(candidate: &Url) -> bool {
    candidate.scheme() == "tauri"
        && candidate.host_str() == Some("localhost")
        && candidate.port().is_none()
        && candidate.username().is_empty()
        && candidate.password().is_none()
}

fn fallback_has(url: &Url, key: &str, value: &str) -> bool {
    is_local_fallback(url)
        && url
            .query_pairs()
            .any(|(name, found)| name == key && found == value)
}

pub fn is_fallback_retry(url: &Url) -> bool {
    fallback_has(url, "retry", "1")
}

pub fn is_connecting_fallback(url: &Url) -> bool {
    fallback_has(url, "reason", "connecting")
}

pub fn needs_launch(current: Option<&Url>, manual: bool) -> bool {
    current.is_none_or(|url| {
        url.as_str() == "about:blank"
            || (is_local_fallback(url) && (manual || !fallback_has(url, "reason", "crashed")))
    })
}

/// Allow the configured loopback server, Tauri's local fallback, and internal browser frames.
pub fn is_same_app_origin(candidate: &Url, allowed_base: &Url) -> bool {
    let inner;
    let candidate = if candidate.scheme() == "blob" {
        let Ok(parsed) = Url::parse(candidate.path()) else {
            return false;
        };
        if !matches!(parsed.scheme(), "http" | "https" | "tauri") {
            return false;
        }
        inner = parsed;
        &inner
    } else {
        candidate
    };

    if is_local_fallback(candidate) {
        return candidate
            .query_pairs()
            .filter(|(key, _)| key == "target")
            .all(|(_, target)| {
                Url::parse(&target).is_ok_and(|url| is_same_server_origin(&url, allowed_base))
            });
    }

    match candidate.scheme() {
        "about" => matches!(candidate.as_str(), "about:blank" | "about:srcdoc"),
        "http" | "https" => is_same_server_origin(candidate, allowed_base),
        _ => false,
    }
}

/// The configured base is always loopback, so any loopback alias on its scheme and port matches.
pub fn is_same_server_origin(candidate: &Url, allowed_base: &Url) -> bool {
    candidate.scheme() == allowed_base.scheme()
        && candidate.port_or_known_default() == allowed_base.port_or_known_default()
        && (candidate.host() == allowed_base.host()
            || matches!(
                candidate.host_str(),
                Some("127.0.0.1" | "localhost" | "[::1]")
            ))
}

pub fn is_allowed_external_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "mailto")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_query_values_with_only_unreserved_characters_literal() {
        assert_eq!(
            encode_uri_component("http://127.0.0.1:3873/a b?x=1&y=🦑"),
            "http%3A%2F%2F127.0.0.1%3A3873%2Fa%20b%3Fx%3D1%26y%3D%F0%9F%A6%91"
        );
        assert_eq!(encode_uri_component("-_.~!*'()"), "-_.~%21%2A%27%28%29");
    }

    #[test]
    fn builds_launch_url_on_the_configured_target() {
        let target = Url::parse("http://localhost:5833/thread/123?foo=1").unwrap();
        let nonce = "a".repeat(43);
        let url = with_fresh_nonce(&target, &nonce).unwrap();
        assert_eq!(url.as_str(), format!("{target}#nonce={nonce}"));
        assert_eq!(launch_nonce(&url).as_deref(), Some(nonce.as_str()));
        assert!(with_fresh_nonce(&target, "nonce&extra=bad").is_none());
        assert!(launch_nonce(&target).is_none());
    }

    #[test]
    fn resumes_only_same_origin_paths_without_launch_credentials() {
        let base = Url::parse("http://127.0.0.1:5833/").unwrap();
        let nonce = "a".repeat(43);
        let current = Url::parse(&format!(
            "http://user:pass@127.0.0.1:5833/thread/123?foo=1&nonce=stale&token=secret#nonce={nonce}&thread=parent%3Achild&section"
        ))
        .unwrap();
        assert_eq!(
            recovery_target(&base, Some(&current)).as_str(),
            "http://127.0.0.1:5833/thread/123?foo=1#section"
        );
        for url in [
            "http://localhost:5833/thread/123",
            "http://127.0.0.1:5834/thread/123",
            "blob:http://127.0.0.1:5833/thread/123",
            "tauri://localhost/index.html?resume=http://example.invalid",
        ] {
            assert_eq!(
                recovery_target(&base, Some(&Url::parse(url).unwrap())),
                base
            );
        }
    }

    #[test]
    fn distinguishes_offline_auto_recovery_from_manual_crash_recovery() {
        for (url, auto, manual) in [
            (None, true, true),
            (Some("about:blank"), true, true),
            (Some("about:srcdoc"), false, false),
            (Some("tauri://localhost/index.html"), true, true),
            (
                Some("tauri://localhost/index.html?reason=crashed"),
                false,
                true,
            ),
            (Some("tauri://other/index.html"), false, false),
            (Some("http://localhost:3873/thread/123"), false, false),
        ] {
            let url = url.map(|value| Url::parse(value).unwrap());
            assert_eq!(needs_launch(url.as_ref(), false), auto);
            assert_eq!(needs_launch(url.as_ref(), true), manual);
        }
    }

    #[test]
    fn classifies_internal_and_external_urls_safely() {
        let allowed = Url::parse("http://127.0.0.1:3873/").unwrap();
        let same = |url: &str| is_same_app_origin(&Url::parse(url).unwrap(), &allowed);

        for url in [
            "http://127.0.0.1:3873/thread/123",
            "http://localhost:3873/",
            "http://[::1]:3873/",
            "about:srcdoc",
            "blob:http://127.0.0.1:3873/550e8400-e29b-41d4-a716-446655440000",
        ] {
            assert!(same(url), "{url}");
        }
        for url in [
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/index.html",
            "tauri://other/index.html",
            "tauri://localhost:7443/index.html",
            "tauri://user@localhost/index.html",
            "blob:blob:http://127.0.0.1:3873/id",
            "blob:about:blank",
            "blob:https://evil.example/550e8400-e29b-41d4-a716-446655440000",
            "https://localhost:3873/",
            "http://127.0.0.2:3873/",
            "http://127.0.0.1:9999/",
            "https://github.com/org/repo",
        ] {
            assert!(!same(url), "{url}");
        }

        assert!(is_allowed_external_url(
            &Url::parse("https://github.com/org/repo").unwrap()
        ));
        assert!(is_allowed_external_url(
            &Url::parse("mailto:dev@example.com").unwrap()
        ));
        assert!(!is_allowed_external_url(
            &Url::parse("file:///etc/passwd").unwrap()
        ));
        assert!(!is_allowed_external_url(
            &Url::parse("javascript:alert(1)").unwrap()
        ));
    }

    #[test]
    fn validates_fallback_targets_against_the_configured_server() {
        let base = Url::parse("http://127.0.0.1:3873/").unwrap();
        let mut fallback = Url::parse("tauri://localhost/index.html").unwrap();
        for (target, allowed) in [
            ("http://127.0.0.1:3873/thread/123", true),
            ("http://localhost:3873/thread/123", true),
            ("http://127.0.0.1:3874/thread/123", false),
            ("https://127.0.0.1:3873/thread/123", false),
            ("http://cockpit.example:3873/thread/123", false),
            ("javascript:void(0)", false),
        ] {
            fallback.set_query(None);
            fallback.query_pairs_mut().append_pair("target", target);
            assert_eq!(is_same_app_origin(&fallback, &base), allowed, "{target}");
        }
    }

    #[test]
    fn rejects_malformed_thread_uris_before_decoding_an_id() {
        for segment in [
            "", "a/b", "a?b", "a#b", "a b", "a\n", "a%", "%z0", "%FF", "%00", "a%0A", "a%C2%85",
            "%20", "-id", "%2Did",
        ] {
            assert_eq!(
                thread_from_uri(&format!("hobotnica://thread/{segment}")),
                None,
                "{segment:?}"
            );
        }
        let max_id = "🦑".repeat(512);
        assert_eq!(
            thread_from_uri(&format!(
                "hobotnica://thread/{}",
                encode_uri_component(&max_id)
            )),
            Some(max_id),
        );
        assert!(thread_from_uri(&format!("hobotnica://thread/{}", "a".repeat(513))).is_none());
        assert_eq!(
            thread_from_uri("hobotnica://thread/a%2Fb%3Fc%23d%2B"),
            Some("a/b?c#d+".into())
        );
    }
}
