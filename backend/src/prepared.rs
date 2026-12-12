use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Write;

use axum::body::Bytes;
use axum::http::header::{
    ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_TYPE, ETAG, IF_NONE_MATCH, VARY,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use flate2::Compression;
use flate2::write::GzEncoder;
use serde::Serialize;

const VARY_ACCEPT_ENCODING: HeaderValue = HeaderValue::from_static("accept-encoding");
const ENCODING_GZIP: HeaderValue = HeaderValue::from_static("gzip");

pub struct Prepared {
    body: Bytes,
    gzip: Bytes,
    etag: HeaderValue,
    gzip_etag: HeaderValue,
    content_type: HeaderValue,
}

fn accepts_gzip(headers: &HeaderMap) -> bool {
    for value in headers.get_all(ACCEPT_ENCODING) {
        let Ok(text) = value.to_str() else {
            continue;
        };
        for item in text.split(',') {
            let mut parts = item.split(';');
            let coding = parts.next().unwrap_or("").trim();
            if !coding.eq_ignore_ascii_case("gzip") {
                continue;
            }
            let mut q = 1.0f32;
            for param in parts {
                if let Some((k, v)) = param.split_once('=')
                    && k.trim().eq_ignore_ascii_case("q")
                    && let Ok(parsed) = v.trim().parse::<f32>()
                {
                    q = parsed;
                }
            }
            if q > 0.0 {
                return true;
            }
        }
    }
    false
}

fn matches_if_none_match(headers: &HeaderMap, etag: &str) -> bool {
    for value in headers.get_all(IF_NONE_MATCH) {
        let Ok(text) = value.to_str() else {
            continue;
        };
        for candidate in text.split(',') {
            let candidate = candidate.trim();
            if candidate == "*" {
                return true;
            }
            let stripped = candidate.strip_prefix("W/").unwrap_or(candidate);
            if stripped == etag {
                return true;
            }
        }
    }
    false
}

impl Prepared {
    pub fn new<T: Serialize>(value: &T) -> Prepared {
        Prepared::with_type(
            serde_json::to_vec(value).unwrap(),
            HeaderValue::from_static("application/json"),
        )
    }

    pub fn binary(body: Vec<u8>) -> Prepared {
        Prepared::with_type(body, HeaderValue::from_static("application/octet-stream"))
    }

    fn with_type(body: Vec<u8>, content_type: HeaderValue) -> Prepared {
        let mut hasher = DefaultHasher::new();
        body.hash(&mut hasher);
        let hash = hasher.finish();
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&body).unwrap();
        Prepared {
            gzip: Bytes::from(encoder.finish().unwrap()),
            body: Bytes::from(body),
            etag: HeaderValue::from_str(&format!("\"{hash:x}\"")).unwrap(),
            gzip_etag: HeaderValue::from_str(&format!("\"{hash:x}-gz\"")).unwrap(),
            content_type,
        }
    }

    pub fn response(&self, headers: &HeaderMap) -> Response {
        let is_gzip = accepts_gzip(headers);
        let etag = if is_gzip { &self.gzip_etag } else { &self.etag };
        if matches_if_none_match(headers, etag.to_str().unwrap_or("")) {
            return (
                StatusCode::NOT_MODIFIED,
                [(ETAG, etag.clone()), (VARY, VARY_ACCEPT_ENCODING)],
            )
                .into_response();
        }
        let base_headers = [
            (ETAG, etag.clone()),
            (CONTENT_TYPE, self.content_type.clone()),
            (VARY, VARY_ACCEPT_ENCODING),
        ];
        if is_gzip {
            (
                base_headers,
                [(CONTENT_ENCODING, ENCODING_GZIP)],
                self.gzip.clone(),
            )
                .into_response()
        } else {
            (base_headers, self.body.clone()).into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiated_etags_and_q_values_are_respected() {
        let prepared = Prepared::binary(b"hello transit world".to_vec());

        // q=0 rejects gzip
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("gzip;q=0, br"));
        let res = prepared.response(&headers);
        assert_eq!(res.status(), StatusCode::OK);
        assert!(res.headers().get(CONTENT_ENCODING).is_none());
        let plain_etag = res.headers().get(ETAG).unwrap().to_str().unwrap().to_string();
        assert!(!plain_etag.ends_with("-gz\""));

        // Case-insensitive GZIP gets -gz ETag
        let mut gz_headers = HeaderMap::new();
        gz_headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("deflate, GZIP;q=0.8"));
        let gz_res = prepared.response(&gz_headers);
        assert_eq!(gz_res.status(), StatusCode::OK);
        assert_eq!(gz_res.headers().get(CONTENT_ENCODING).unwrap(), "gzip");
        let gz_etag = gz_res.headers().get(ETAG).unwrap().to_str().unwrap().to_string();
        assert_ne!(plain_etag, gz_etag);

        // Plain ETag must not 304 a gzip response, but weak gzip ETag in a list must
        gz_headers.insert(IF_NONE_MATCH, HeaderValue::from_str(&plain_etag).unwrap());
        assert_eq!(prepared.response(&gz_headers).status(), StatusCode::OK);

        let list = format!("\"other\", W/{gz_etag}");
        gz_headers.insert(IF_NONE_MATCH, HeaderValue::from_str(&list).unwrap());
        assert_eq!(prepared.response(&gz_headers).status(), StatusCode::NOT_MODIFIED);
    }
}
