//! Ephemeral loopback HTTP server for native GStreamer `Range` media streaming
//! and YouTube iframe embeds with a valid HTTP `Origin`/`Referer`.
//!
//! Uses only `std::net` + `std::io` + `std::thread` (no extra crate deps).
//! Every request must start with `/<random-32-hex-token>/` so other local
//! processes cannot probe media files or embeds.

use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::local_media::{
    self, MediaGrantState, MediaPolicy, RangeOutcome,
};

const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const MAX_REQUEST_LINE_BYTES: usize = 16 * 1024;
const MAX_HEADERS: usize = 64;

pub struct LocalMediaServer {
    base_url: String,
}

impl LocalMediaServer {
    pub fn base_url(&self) -> &str {
        &self.base_url
    }
}

fn generate_token() -> String {
    let mut bytes = [0u8; 16];
    #[cfg(unix)]
    {
        if let Ok(mut f) = File::open("/dev/urandom") {
            if f.read_exact(&mut bytes).is_ok() {
                return bytes.iter().map(|b| format!("{:02x}", b)).collect();
            }
        }
    }
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u64;
    let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
    format!("{:016x}{:08x}{:08x}", nanos as u64, pid as u32, seq as u32)
}

pub fn is_valid_youtube_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn youtube_embed_html(video_id: &str, origin: &str) -> String {
    format!(
        "<!doctype html>\
<html lang=\"en\">\
<head>\
<meta charset=\"utf-8\">\
<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
<meta name=\"referrer\" content=\"strict-origin-when-cross-origin\">\
<title>YouTube</title>\
<style>html,body{{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden}}iframe{{width:100%;height:100%;border:0;display:block}}</style>\
</head>\
<body>\
<iframe src=\"https://www.youtube.com/embed/{video_id}?autoplay=1&amp;rel=0&amp;playsinline=1&amp;origin={origin}\" \
referrerpolicy=\"strict-origin-when-cross-origin\" \
allow=\"accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen\" \
allowfullscreen></iframe>\
</body>\
</html>",
        video_id = video_id,
        origin = origin,
    )
}

/// Starts the loopback HTTP media/embed server bound to `127.0.0.1:0`.
pub fn start(grants: MediaGrantState) -> Option<LocalMediaServer> {
    let listener = TcpListener::bind("127.0.0.1:0").ok()?;
    let addr = listener.local_addr().ok()?;
    let token = generate_token();
    let origin = format!("http://127.0.0.1:{}", addr.port());
    let base_url = format!("{}/{}", origin, token);
    let server_token = token.clone();
    let server_origin = origin.clone();

    thread::Builder::new()
        .name("conduit-local-media-server".to_string())
        .spawn(move || {
            for incoming in listener.incoming() {
                let Ok(stream) = incoming else { continue };
                let conn_token = server_token.clone();
                let conn_origin = server_origin.clone();
                let conn_grants = grants.clone();
                let _ = thread::spawn(move || {
                    handle_connection(stream, &conn_token, &conn_origin, &conn_grants);
                });
            }
        })
        .ok()?;

    Some(LocalMediaServer { base_url })
}

fn write_simple_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
) {
    let header = format!(
        "HTTP/1.1 {status}\r\n\
Content-Type: {content_type}\r\n\
Content-Length: {}\r\n\
Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Headers: Range\r\n\
Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n\
Connection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    if !body.is_empty() {
        let _ = stream.write_all(body);
    }
    let _ = stream.flush();
}

fn write_options_response(stream: &mut TcpStream) {
    let header = "HTTP/1.1 204 No Content\r\n\
Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n\
Access-Control-Allow-Headers: Range\r\n\
Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n\
Content-Length: 0\r\n\
Connection: close\r\n\r\n";
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.flush();
}

fn write_range_not_satisfiable(stream: &mut TcpStream, file_len: u64) {
    let header = format!(
        "HTTP/1.1 416 Range Not Satisfiable\r\n\
Content-Range: bytes */{file_len}\r\n\
Content-Length: 0\r\n\
Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Headers: Range\r\n\
Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n\
Connection: close\r\n\r\n"
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.flush();
}

fn handle_media_request(
    stream: &mut TcpStream,
    method: &str,
    path_tail: &str,
    range_header: Option<&str>,
    grants: &MediaGrantState,
) {
    let clean_tail = path_tail.split('?').next().unwrap_or(path_tail);
    let url = format!("local-media://localhost{}", clean_tail);
    let Ok(path) = local_media::local_media_url_to_path(&url) else {
        write_simple_response(
            stream,
            "404 Not Found",
            "text/plain; charset=utf-8",
            b"FILE_NOT_FOUND",
        );
        return;
    };
    let policy = MediaPolicy {
        grants: grants.snapshot(),
        ..local_media::default_media_policy()
    };
    let Ok(canonical) = local_media::resolve_media_path(&path, &policy) else {
        write_simple_response(
            stream,
            "404 Not Found",
            "text/plain; charset=utf-8",
            b"FILE_NOT_FOUND",
        );
        return;
    };
    let Ok(meta) = std::fs::metadata(&canonical) else {
        write_simple_response(
            stream,
            "404 Not Found",
            "text/plain; charset=utf-8",
            b"FILE_NOT_FOUND",
        );
        return;
    };
    let file_len = meta.len();
    let content_type = local_media::content_type_for_path(&canonical);
    let outcome = range_header
        .map(|value| local_media::parse_byte_range(value, file_len))
        .unwrap_or(RangeOutcome::Full);

    let (status_line, start, end, content_range_line) = match outcome {
        RangeOutcome::Unsatisfiable => {
            write_range_not_satisfiable(stream, file_len);
            return;
        }
        RangeOutcome::Partial(start, end) => (
            "206 Partial Content",
            start,
            end,
            format!("Content-Range: bytes {start}-{end}/{file_len}\r\n"),
        ),
        RangeOutcome::Full => (
            "200 OK",
            0,
            file_len.saturating_sub(1),
            String::new(),
        ),
    };

    let body_len = if file_len == 0 && matches!(outcome, RangeOutcome::Full) {
        0
    } else {
        end.saturating_sub(start).saturating_add(1)
    };

    let header = format!(
        "HTTP/1.1 {status_line}\r\n\
Content-Type: {content_type}\r\n\
Accept-Ranges: bytes\r\n\
Content-Length: {body_len}\r\n\
{content_range_line}\
Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Headers: Range\r\n\
Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n\
Connection: close\r\n\r\n"
    );
    if stream.write_all(header.as_bytes()).is_err() {
        return;
    }

    if method == "HEAD" || body_len == 0 {
        let _ = stream.flush();
        return;
    }

    let Ok(mut file) = File::open(&canonical) else {
        return;
    };
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return;
    }

    let mut remaining = body_len;
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    while remaining > 0 {
        let to_read = (remaining as usize).min(buf.len());
        match file.read(&mut buf[..to_read]) {
            Ok(0) => break,
            Ok(n) => {
                if stream.write_all(&buf[..n]).is_err() {
                    break;
                }
                remaining = remaining.saturating_sub(n as u64);
            }
            Err(_) => break,
        }
    }
    let _ = stream.flush();
}

fn handle_youtube_embed_request(stream: &mut TcpStream, method: &str, video_id: &str, origin: &str) {
    let clean_id = video_id.split('?').next().unwrap_or(video_id);
    if !is_valid_youtube_id(clean_id) {
        write_simple_response(
            stream,
            "400 Bad Request",
            "text/plain; charset=utf-8",
            b"INVALID_YOUTUBE_ID",
        );
        return;
    }
    let body = youtube_embed_html(clean_id, origin);
    let header = format!(
        "HTTP/1.1 200 OK\r\n\
Content-Type: text/html; charset=utf-8\r\n\
Referrer-Policy: strict-origin-when-cross-origin\r\n\
Cache-Control: no-store\r\n\
Content-Length: {}\r\n\
Connection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    if method != "HEAD" {
        let _ = stream.write_all(body.as_bytes());
    }
    let _ = stream.flush();
}

fn handle_connection(mut stream: TcpStream, token: &str, origin: &str, grants: &MediaGrantState) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let Ok(reader_stream) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(reader_stream);

    let mut request_line = String::new();
    match reader.read_line(&mut request_line) {
        Ok(n) if n > 0 && n <= MAX_REQUEST_LINE_BYTES => {}
        _ => return,
    }
    let mut parts = request_line.split_whitespace();
    let Some(method) = parts.next() else { return };
    let Some(target) = parts.next() else { return };

    let mut range_header: Option<String> = None;
    for _ in 0..MAX_HEADERS {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                if trimmed.is_empty() {
                    break;
                }
                if let Some((name, value)) = trimmed.split_once(':') {
                    if name.trim().eq_ignore_ascii_case("range") {
                        range_header = Some(value.trim().to_string());
                    }
                }
            }
            Err(_) => return,
        }
    }

    let expected_prefix = format!("/{}/", token);
    let Some(route) = target.strip_prefix(&expected_prefix) else {
        write_simple_response(
            &mut stream,
            "403 Forbidden",
            "text/plain; charset=utf-8",
            b"FORBIDDEN",
        );
        return;
    };

    if method == "OPTIONS" {
        write_options_response(&mut stream);
        return;
    }
    if method != "GET" && method != "HEAD" {
        write_simple_response(
            &mut stream,
            "405 Method Not Allowed",
            "text/plain; charset=utf-8",
            b"METHOD_NOT_ALLOWED",
        );
        return;
    }

    if let Some(media_tail) = route.strip_prefix("media/") {
        let abs_tail = format!("/{}", media_tail);
        handle_media_request(&mut stream, method, &abs_tail, range_header.as_deref(), grants);
        return;
    }

    if let Some(video_id) = route.strip_prefix("embed/youtube/") {
        handle_youtube_embed_request(&mut stream, method, video_id, origin);
        return;
    }

    write_simple_response(
        &mut stream,
        "404 Not Found",
        "text/plain; charset=utf-8",
        b"NOT_FOUND",
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    fn send_raw_http(base_url: &str, method: &str, path: &str, extra_headers: &[(&str, &str)]) -> (String, Vec<u8>) {
        let host_port = base_url
            .strip_prefix("http://")
            .unwrap()
            .split('/')
            .next()
            .unwrap();
        let mut stream = TcpStream::connect(host_port).expect("connect loopback server");
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n");
        for (k, v) in extra_headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        req.push_str("\r\n");
        stream.write_all(req.as_bytes()).unwrap();
        stream.flush().unwrap();

        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).unwrap();
        let split = resp
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("HTTP header separator");
        let head = String::from_utf8_lossy(&resp[..split]).to_string();
        let body = resp[split + 4..].to_vec();
        (head, body)
    }

    fn base_path(base_url: &str) -> &str {
        let rest = base_url.strip_prefix("http://").unwrap();
        let idx = rest.find('/').unwrap();
        &rest[idx..]
    }

    #[test]
    fn rejects_invalid_token_with_403() {
        let grants = MediaGrantState::default();
        let server = start(grants).expect("server starts");
        let (head, _) = send_raw_http(server.base_url(), "GET", "/wrong-token/embed/youtube/dQw4w9WgXcQ", &[]);
        assert!(head.starts_with("HTTP/1.1 403 Forbidden"), "head={head}");
    }

    #[test]
    fn streams_flac_full_range_and_head_requests_with_grant_check() {
        let dir = TempDir::new("conduit-media-srv-");
        let flac_path = dir.path().join("track.flac");
        let payload = b"fLaC0123456789abcdef".to_vec();
        std::fs::write(&flac_path, &payload).unwrap();

        let grants = MediaGrantState::default();
        let server = start(grants.clone()).expect("server starts");
        let prefix = base_path(server.base_url());
        let media_req_path = format!("{prefix}/media{}", flac_path.to_str().unwrap());

        // Without grant, path outside media_root/staging is 404.
        let (denied_head, _) = send_raw_http(server.base_url(), "GET", &media_req_path, &[]);
        assert!(denied_head.starts_with("HTTP/1.1 404 Not Found"), "head={denied_head}");

        // Grant it and verify 200, 206, and HEAD.
        grants.grant(&flac_path).expect("grant succeeds");

        let (full_head, full_body) = send_raw_http(server.base_url(), "GET", &media_req_path, &[]);
        assert!(full_head.starts_with("HTTP/1.1 200 OK"), "head={full_head}");
        assert!(full_head.contains("Content-Type: audio/flac"), "head={full_head}");
        assert!(full_head.contains("Accept-Ranges: bytes"), "head={full_head}");
        assert_eq!(full_body, payload);

        let (partial_head, partial_body) = send_raw_http(
            server.base_url(),
            "GET",
            &media_req_path,
            &[("Range", "bytes=0-3")],
        );
        assert!(partial_head.starts_with("HTTP/1.1 206 Partial Content"), "head={partial_head}");
        assert!(
            partial_head.contains(&format!("Content-Range: bytes 0-3/{}", payload.len())),
            "head={partial_head}"
        );
        assert_eq!(partial_body, b"fLaC");

        let (head_only, head_body) = send_raw_http(server.base_url(), "HEAD", &media_req_path, &[]);
        assert!(head_only.starts_with("HTTP/1.1 200 OK"), "head={head_only}");
        assert!(
            head_only.contains(&format!("Content-Length: {}", payload.len())),
            "head={head_only}"
        );
        assert!(head_body.is_empty());
    }

    #[test]
    fn serves_youtube_embed_html_with_referrer_policy_and_rejects_bad_ids() {
        let grants = MediaGrantState::default();
        let server = start(grants).expect("server starts");
        let prefix = base_path(server.base_url());

        let (ok_head, ok_body) = send_raw_http(
            server.base_url(),
            "GET",
            &format!("{prefix}/embed/youtube/dQw4w9WgXcQ"),
            &[],
        );
        assert!(ok_head.starts_with("HTTP/1.1 200 OK"), "head={ok_head}");
        assert!(
            ok_head.contains("Referrer-Policy: strict-origin-when-cross-origin"),
            "head={ok_head}"
        );
        let html = String::from_utf8(ok_body).unwrap();
        assert!(html.contains("https://www.youtube.com/embed/dQw4w9WgXcQ"), "html={html}");
        assert!(html.contains("referrerpolicy=\"strict-origin-when-cross-origin\""), "html={html}");

        for bad in ["short", "../bad12345", "invalid!chr"] {
            let (bad_head, _) = send_raw_http(
                server.base_url(),
                "GET",
                &format!("{prefix}/embed/youtube/{bad}"),
                &[],
            );
            assert!(
                bad_head.starts_with("HTTP/1.1 400 Bad Request"),
                "bad={bad} head={bad_head}"
            );
        }
    }
}
