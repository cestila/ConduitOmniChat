//! `conduit:fetchLinkPreview` (T4c): port de `gui/main.js:698-793`.
//!
//! Conserva la validación de URL (sólo http/https y hosts no privados/locales),
//! el cache FIFO de 200 entradas (sólo se cachean previews válidos), el timeout
//! de 4 s (`AbortSignal.timeout(4000)`), el `User-Agent`
//! `ConduitOmniChat/1.0 (+link-preview)`, la lectura de hasta 131072 caracteres
//! de HTML, la extracción de meta tags (`og:*`/`twitter:*`/`description`),
//! `<title>` como fallback, el recorte de title/description/siteName y la forma
//! exacta `{ url, title, description, image, siteName, domain }`. Cualquier
//! error (red, timeout, HTTP no-2xx, content-type no HTML, HTML sin título ni
//! descripción) devuelve `null`, igual que el shell Electron.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use url::Url;

/// `AbortSignal.timeout(4000)` de `gui/main.js:735`.
pub const FETCH_TIMEOUT_MS: u64 = 4000;
/// `headers: { 'User-Agent': ... }` de `gui/main.js:736`.
pub const USER_AGENT: &str = "ConduitOmniChat/1.0 (+link-preview)";
/// `(await res.text()).slice(0, 131072)` de `gui/main.js:746`.
pub const MAX_HTML_CHARS: usize = 131_072;
/// Tope del cache FIFO (`gui/main.js:764-768`).
pub const MAX_CACHE_ENTRIES: usize = 200;
/// Recortes de campos (`gui/main.js:758-763`).
pub const MAX_TITLE_CHARS: usize = 160;
pub const MAX_DESCRIPTION_CHARS: usize = 240;
pub const MAX_SITE_NAME_CHARS: usize = 80;

/// URL validada: forma normalizada (`new URL(...).toString()`), hostname y
/// dominio sin `www.`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewTarget {
    pub normalized_url: String,
    pub hostname: String,
    pub domain: String,
}

/// Tope de bytes leídos del body: alcanza para `MAX_HTML_CHARS` caracteres
/// UTF-8 de 4 bytes (el JS lee el body completo y recorta después).
pub const MAX_HTML_BYTES: usize = MAX_HTML_CHARS * 4;

/// `isPrivateOrLocalHost` de `gui/main.js:700-708` (más `::1` con corchetes,
/// `0.0.0.0` y loopback/unspecified de IPv6).
pub fn is_private_or_local_host(hostname: &str) -> bool {
    let host = hostname
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if host.is_empty() || host == "localhost" || host == "::1" || host.ends_with(".local") {
        return true;
    }
    if host.starts_with("127.")
        || host.starts_with("10.")
        || host.starts_with("192.168.")
        || host.starts_with("169.254.")
    {
        return true;
    }
    if let Some(rest) = host.strip_prefix("172.") {
        if let Some(octet) = rest.split('.').next() {
            if let Ok(value) = octet.parse::<u32>() {
                if (16..=31).contains(&value) {
                    return true;
                }
            }
        }
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return ip.is_loopback() || ip.is_unspecified();
    }
    false
}

/// Valida y normaliza el argumento de `conduit:fetchLinkPreview`: `None` para
/// no-string, URL inválida, esquema distinto de http/https o host privado/local.
pub fn preview_target(raw: &Value) -> Option<PreviewTarget> {
    let raw = raw.as_str()?;
    if raw.is_empty() {
        return None;
    }
    let parsed = Url::parse(raw).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    let hostname = parsed.host_str()?.to_string();
    if is_private_or_local_host(&hostname) {
        return None;
    }
    let domain = hostname
        .strip_prefix("www.")
        .unwrap_or(&hostname)
        .to_string();
    Some(PreviewTarget {
        normalized_url: parsed.to_string(),
        hostname,
        domain,
    })
}

fn static_regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("static link-preview regex must compile")
}

/// `decodeHtmlEntities` de `gui/main.js:710-719` (reemplazos secuenciales,
/// case-insensitive, con `trim`).
pub fn decode_html_entities(input: &str) -> String {
    let mut out = input.to_string();
    for (pattern, replacement) in [
        (r"(?i)&amp;", "&"),
        (r"(?i)&lt;", "<"),
        (r"(?i)&gt;", ">"),
        (r"(?i)&quot;", "\""),
        (r"(?i)&#39;|&apos;", "'"),
    ] {
        out = static_regex(pattern)
            .replace_all(&out, replacement)
            .into_owned();
    }
    out.trim().to_string()
}

/// `extractMetaContent` de `gui/main.js:721-733`: busca `property`/`name` y
/// `content` en cualquiera de los dos órdenes.
pub fn extract_meta_content(html: &str, keys: &[&str]) -> String {
    for key in keys {
        let escaped = regex::escape(key);
        for pattern in [
            format!(
                r#"(?i)<meta[^>]+(?:property|name)=["']{}["'][^>]+content=["']([^"']+)["']"#,
                escaped
            ),
            format!(
                r#"(?i)<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']{}["']"#,
                escaped
            ),
        ] {
            if let Some(captures) = static_regex(&pattern).captures(html) {
                if let Some(value) = captures.get(1) {
                    if !value.as_str().is_empty() {
                        return decode_html_entities(value.as_str());
                    }
                }
            }
        }
    }
    String::new()
}

/// Título del HTML: `og:title`/`twitter:title` y si no, `<title>`.
pub fn extract_title(html: &str) -> String {
    let meta = extract_meta_content(html, &["og:title", "twitter:title"]);
    if !meta.is_empty() {
        return meta;
    }
    static_regex(r"(?is)<title[^>]*>([\s\S]*?)</title>")
        .captures(html)
        .and_then(|captures| captures.get(1))
        .map(|capture| decode_html_entities(capture.as_str()))
        .unwrap_or_default()
}

/// `(await res.text()).slice(0, 131072)`.
pub fn slice_html(html: &str) -> String {
    html.chars().take(MAX_HTML_CHARS).collect()
}

fn truncate_chars(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

/// Preview final (`gui/main.js:748-763`) o `None` si no hay título ni
/// descripción.
pub fn build_preview(target: &PreviewTarget, html: &str) -> Option<Value> {
    let html = slice_html(html);
    let title = extract_title(&html);
    let description = extract_meta_content(
        &html,
        &["og:description", "twitter:description", "description"],
    );
    let mut image = extract_meta_content(&html, &["og:image", "twitter:image"]);
    if !image.is_empty() && url_scheme_is_not_http(&image) {
        image = match Url::parse(&target.normalized_url)
            .ok()
            .and_then(|base| base.join(&image).ok())
        {
            Some(resolved) => resolved.to_string(),
            None => String::new(),
        };
    }
    let site_name = extract_meta_content(&html, &["og:site_name"]);
    if title.is_empty() && description.is_empty() {
        return None;
    }
    Some(json!({
        "url": target.normalized_url,
        "title": truncate_chars(&title, MAX_TITLE_CHARS),
        "description": truncate_chars(&description, MAX_DESCRIPTION_CHARS),
        "image": image,
        "siteName": truncate_chars(&site_name, MAX_SITE_NAME_CHARS),
        "domain": target.domain,
    }))
}

/// `!/^https?:\/\//i.test(image)` de `gui/main.js:751`.
fn url_scheme_is_not_http(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    !(lower.starts_with("http://") || lower.starts_with("https://"))
}

/// Cache FIFO de previews válidos (`gui/main.js:698,727-729,764-768`).
#[derive(Debug, Default)]
pub struct LinkPreviewCache {
    max_entries: usize,
    order: VecDeque<String>,
    entries: HashMap<String, Value>,
}

impl LinkPreviewCache {
    pub fn new(max_entries: usize) -> Self {
        Self {
            max_entries,
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Lectura sin refrescar el orden (el JS no reinserta en `get`).
    pub fn get(&self, url: &str) -> Option<Value> {
        self.entries.get(url).cloned()
    }

    /// Inserta al final; si ya está lleno, descarta la entrada más vieja.
    pub fn insert(&mut self, url: &str, preview: &Value) {
        if self.max_entries == 0 {
            return;
        }
        if !self.entries.contains_key(url) {
            while self.entries.len() >= self.max_entries {
                match self.order.pop_front() {
                    Some(oldest) => {
                        self.entries.remove(&oldest);
                    }
                    None => break,
                }
            }
            self.order.push_back(url.to_string());
        }
        self.entries.insert(url.to_string(), preview.clone());
    }
}

/// Orquesta cache → fetch de HTML → preview sin retener el lock durante la red
/// (equivalente al `await fetch(...)` intercalado de `gui/main.js:727-771`).
pub fn resolve_preview<G, P, F>(
    raw: &Value,
    cache_get: G,
    cache_put: P,
    fetch_html: F,
) -> Value
where
    G: Fn(&str) -> Option<Value>,
    P: Fn(&str, &Value),
    F: Fn(&str) -> Option<String>,
{
    let target = match preview_target(raw) {
        Some(target) => target,
        None => return Value::Null,
    };
    if let Some(hit) = cache_get(&target.normalized_url) {
        return hit;
    }
    let html = match fetch_html(&target.normalized_url) {
        Some(html) => html,
        None => return Value::Null,
    };
    let preview = match build_preview(&target, &html) {
        Some(preview) => preview,
        None => return Value::Null,
    };
    cache_put(&target.normalized_url, &preview);
    preview
}

/// Estado gestionado con el cache de previews.
#[derive(Debug)]
pub struct LinkPreviewState(pub Mutex<LinkPreviewCache>);

impl Default for LinkPreviewState {
    fn default() -> Self {
        Self(Mutex::new(LinkPreviewCache::new(MAX_CACHE_ENTRIES)))
    }
}

async fn fetch_html_async(url: &str) -> Option<String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(FETCH_TIMEOUT_MS))
        // Mismo seguimiento que `fetch`, pero cada salto se revalida contra la
        // allowlist de hosts para no convertir el canal en un SSRF por redirect.
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 10 {
                return attempt.error("too many redirects");
            }
            let target = attempt.url();
            let scheme_ok = target.scheme() == "http" || target.scheme() == "https";
            let host_ok = target
                .host_str()
                .map(|host| !is_private_or_local_host(host))
                .unwrap_or(false);
            if scheme_ok && host_ok {
                attempt.follow()
            } else {
                attempt.error("redirect to a disallowed host")
            }
        }))
        .build()
        .ok()?;
    let mut response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !content_type.contains("text/html") && !content_type.contains("application/xhtml+xml") {
        return None;
    }
    let mut body: Vec<u8> = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if body.len() >= MAX_HTML_BYTES {
            break;
        }
        body.extend_from_slice(&chunk);
    }
    Some(String::from_utf8_lossy(&body).into_owned())
}

/// Fetch real del HTML con el mismo timeout que `AbortSignal.timeout(4000)`.
fn fetch_html(url: &str) -> Option<String> {
    let url = url.to_string();
    crate::grpc::run_blocking(async move { fetch_html_async(&url).await })
}

/// `conduit:fetchLinkPreview`: `null` en cualquier fallo.
pub fn handle_fetch_link_preview(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let raw = args.get(0).cloned().unwrap_or(Value::Null);
    let state = app.try_state::<LinkPreviewState>();
    let preview = resolve_preview(
        &raw,
        |url| {
            state
                .as_ref()
                .and_then(|state| state.0.lock().ok()?.get(url))
        },
        |url, preview| {
            if let Some(state) = &state {
                if let Ok(mut cache) = state.0.lock() {
                    cache.insert(url, preview);
                }
            }
        },
        fetch_html,
    );
    Ok(preview)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target_for(url: &str) -> PreviewTarget {
        preview_target(&json!(url)).expect("url must be accepted")
    }

    #[test]
    fn link_preview_constants_match_main_js() {
        assert_eq!(FETCH_TIMEOUT_MS, 4000);
        assert_eq!(USER_AGENT, "ConduitOmniChat/1.0 (+link-preview)");
        assert_eq!(MAX_HTML_CHARS, 131_072);
        assert_eq!(MAX_CACHE_ENTRIES, 200);
        assert_eq!(MAX_TITLE_CHARS, 160);
        assert_eq!(MAX_DESCRIPTION_CHARS, 240);
        assert_eq!(MAX_SITE_NAME_CHARS, 80);
    }

    #[test]
    fn private_or_local_hosts_match_the_main_js_list() {
        for host in [
            "",
            "localhost",
            "LOCALHOST",
            "foo.local",
            "::1",
            "[::1]",
            "127.0.0.1",
            "127.8.9.10",
            "10.1.2.3",
            "192.168.0.5",
            "169.254.1.1",
            "172.16.0.1",
            "172.31.255.255",
            "0.0.0.0",
        ] {
            assert!(is_private_or_local_host(host), "host={}", host);
        }
        for host in [
            "example.com",
            "8.8.8.8",
            "172.15.0.1",
            "172.32.0.1",
            "notlocalhost.com",
            "192.169.1.1",
        ] {
            assert!(!is_private_or_local_host(host), "host={}", host);
        }
    }

    #[test]
    fn preview_target_rejects_non_http_and_private_urls() {
        for raw in [
            json!(null),
            json!(42),
            json!({}),
            json!(""),
            json!("no es una url"),
            json!("ftp://example.com/x"),
            json!("file:///etc/passwd"),
            json!("http://localhost/x"),
            json!("http://127.0.0.1/x"),
            json!("http://[::1]/x"),
            json!("http://192.168.1.5/x"),
            json!("http://10.0.0.1/x"),
            json!("http://172.20.1.1/x"),
            json!("http://printer.local/x"),
        ] {
            assert_eq!(preview_target(&raw), None, "raw={}", raw);
        }
    }

    #[test]
    fn preview_target_normalizes_and_strips_www_from_the_domain() {
        let target = target_for("https://Example.com/Path?x=1");
        assert_eq!(
            target,
            PreviewTarget {
                normalized_url: "https://example.com/Path?x=1".to_string(),
                hostname: "example.com".to_string(),
                domain: "example.com".to_string(),
            }
        );

        let target = target_for("https://www.example.com");
        assert_eq!(target.normalized_url, "https://www.example.com/");
        assert_eq!(target.hostname, "www.example.com");
        assert_eq!(target.domain, "example.com");
    }

    #[test]
    fn decode_html_entities_replaces_sequentially_like_main_js() {
        assert_eq!(
            decode_html_entities("  &amp; A &lt;b&gt; &quot;c&quot; &#39;d&#39; &apos;e&apos;  "),
            "& A <b> \"c\" 'd' 'e'"
        );
        assert_eq!(decode_html_entities("&AMP;&LT;"), "&<");
        assert_eq!(decode_html_entities(""), "");
    }

    #[test]
    fn extract_meta_content_reads_both_attribute_orders_and_decodes() {
        let html = r#"<html><head>
            <meta property="og:title" content="Hola &amp; chau">
            <meta content="Descripcion" name="description">
            <meta name="twitter:title" content="Twitter title">
        </head></html>"#;
        assert_eq!(extract_meta_content(html, &["og:title", "twitter:title"]), "Hola & chau");
        assert_eq!(
            extract_meta_content(html, &["og:description", "twitter:description", "description"]),
            "Descripcion"
        );
        assert_eq!(extract_meta_content(html, &["og:site_name"]), "");
        assert_eq!(
            extract_meta_content(
                r#"<meta name="twitter:title" content="Sólo twitter">"#,
                &["og:title", "twitter:title"]
            ),
            "Sólo twitter"
        );
    }

    #[test]
    fn extract_title_prefers_meta_and_falls_back_to_the_title_tag() {
        let html = r#"<html><head><meta property="og:title" content="OG"></head>
            <body><title>Tag</title></body></html>"#;
        assert_eq!(extract_title(html), "OG");

        let html = "<html><head><title>  P&aacute;gina &amp; m&aacute;s  </title></head></html>";
        assert_eq!(extract_title(html), "P&aacute;gina & m&aacute;s");

        let html = "<title>\n  Multi\n  linea\n</title>";
        assert_eq!(extract_title(html), "Multi\n  linea");
    }

    #[test]
    fn slice_html_keeps_the_first_131072_chars() {
        let html = "a".repeat(MAX_HTML_CHARS + 10);
        let sliced = slice_html(&html);
        assert_eq!(sliced.chars().count(), MAX_HTML_CHARS);
        assert!(html.starts_with(&sliced));
        assert_eq!(slice_html("corto"), "corto");
    }

    #[test]
    fn build_preview_returns_the_exact_shape_and_resolves_relative_images() {
        let target = target_for("https://example.com/post");
        let html = r#"<html><head>
            <meta property="og:title" content="Titulo">
            <meta property="og:description" content="Descripcion">
            <meta property="og:image" content="/img/a.png">
            <meta property="og:site_name" content="Sitio">
        </head></html>"#;
        let preview = build_preview(&target, html).expect("preview");
        assert_eq!(
            preview,
            json!({
                "url": "https://example.com/post",
                "title": "Titulo",
                "description": "Descripcion",
                "image": "https://example.com/img/a.png",
                "siteName": "Sitio",
                "domain": "example.com",
            })
        );

        let html = r#"<meta property="og:title" content="T"><meta property="og:image" content="https://cdn.example.com/x.jpg">"#;
        assert_eq!(build_preview(&target, html).unwrap()["image"], json!("https://cdn.example.com/x.jpg"));
    }

    #[test]
    fn build_preview_returns_none_without_title_or_description_and_truncates_fields() {
        let target = target_for("https://example.com/post");
        assert_eq!(build_preview(&target, "<html><body>nada</body></html>"), None);
        assert_eq!(
            build_preview(&target, r#"<meta name="description" content="sólo desc">"#).unwrap()["title"],
            json!("")
        );

        let long_title = "t".repeat(200);
        let long_description = "d".repeat(300);
        let long_site = "s".repeat(120);
        let html = format!(
            r#"<meta property="og:title" content="{t}"><meta property="og:description" content="{d}"><meta property="og:site_name" content="{s}">"#,
            t = long_title,
            d = long_description,
            s = long_site
        );
        let preview = build_preview(&target, &html).expect("preview");
        assert_eq!(preview["title"].as_str().unwrap().chars().count(), MAX_TITLE_CHARS);
        assert_eq!(preview["description"].as_str().unwrap().chars().count(), MAX_DESCRIPTION_CHARS);
        assert_eq!(preview["siteName"].as_str().unwrap().chars().count(), MAX_SITE_NAME_CHARS);
    }

    #[test]
    fn cache_is_fifo_and_evicts_the_oldest_entry_at_the_limit() {
        let mut cache = LinkPreviewCache::new(3);
        cache.insert("u1", &json!({ "url": "u1" }));
        cache.insert("u2", &json!({ "url": "u2" }));
        cache.insert("u3", &json!({ "url": "u3" }));
        assert_eq!(cache.len(), 3);
        assert_eq!(cache.get("u2"), Some(json!({ "url": "u2" })));
        cache.insert("u4", &json!({ "url": "u4" }));
        assert_eq!(cache.len(), 3);
        assert_eq!(cache.get("u1"), None, "el más viejo debe salir aunque se haya leído");
        assert_eq!(cache.get("u2"), Some(json!({ "url": "u2" })));
        assert_eq!(cache.get("u4"), Some(json!({ "url": "u4" })));

        let mut full = LinkPreviewCache::new(MAX_CACHE_ENTRIES);
        for i in 0..MAX_CACHE_ENTRIES {
            full.insert(&format!("u{}", i), &json!({ "i": i }));
        }
        full.insert("nuevo", &json!({ "nuevo": true }));
        assert_eq!(full.len(), MAX_CACHE_ENTRIES);
        assert_eq!(full.get("u0"), None);
        assert_eq!(full.get("u1"), Some(json!({ "i": 1 })));
        assert_eq!(full.get("nuevo"), Some(json!({ "nuevo": true })));
    }

    #[test]
    fn resolve_preview_hits_the_cache_and_never_caches_failures() {
        use std::cell::{Cell, RefCell};

        let cache = RefCell::new(LinkPreviewCache::new(10));
        let fetches = RefCell::new(Vec::<String>::new());
        let html = r#"<meta property="og:title" content="Hola"><meta property="og:description" content="Chau">"#;
        let fetch_ok = |url: &str| {
            fetches.borrow_mut().push(url.to_string());
            Some(html.to_string())
        };

        let first = resolve_preview(
            &json!("https://example.com/a"),
            |url| cache.borrow().get(url),
            |url, preview| cache.borrow_mut().insert(url, preview),
            fetch_ok,
        );
        assert_eq!(first["title"], json!("Hola"));
        assert_eq!(fetches.borrow().len(), 1);

        let second = resolve_preview(
            &json!("https://example.com/a"),
            |url| cache.borrow().get(url),
            |url, preview| cache.borrow_mut().insert(url, preview),
            fetch_ok,
        );
        assert_eq!(second, first);
        assert_eq!(fetches.borrow().len(), 1, "el cache evita el segundo fetch");
        assert_eq!(cache.borrow().get("https://example.com/a"), Some(first));

        // Un fetch fallido o un HTML sin preview no se cachea.
        let failed = resolve_preview(
            &json!("https://example.com/b"),
            |url| cache.borrow().get(url),
            |url, preview| cache.borrow_mut().insert(url, preview),
            |_| None,
        );
        assert_eq!(failed, Value::Null);
        assert_eq!(cache.borrow().get("https://example.com/b"), None);

        let empty = resolve_preview(
            &json!("https://example.com/c"),
            |url| cache.borrow().get(url),
            |url, preview| cache.borrow_mut().insert(url, preview),
            |_| Some("<html>sin meta</html>".to_string()),
        );
        assert_eq!(empty, Value::Null);
        assert_eq!(cache.borrow().get("https://example.com/c"), None);

        let invalid_fetches = Cell::new(0);
        let invalid = resolve_preview(
            &json!("http://localhost/x"),
            |url| cache.borrow().get(url),
            |url, preview| cache.borrow_mut().insert(url, preview),
            |_| {
                invalid_fetches.set(invalid_fetches.get() + 1);
                Some(html.to_string())
            },
        );
        assert_eq!(invalid, Value::Null);
        assert_eq!(invalid_fetches.get(), 0, "una URL inválida no sale a la red");
    }
}
