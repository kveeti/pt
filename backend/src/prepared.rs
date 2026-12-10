use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Write;

use axum::body::Bytes;
use axum::http::header::{
    ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_TYPE, ETAG, IF_NONE_MATCH, VARY,
};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use flate2::Compression;
use flate2::write::GzEncoder;
use serde::Serialize;

pub struct Prepared {
    body: Bytes,
    gzip: Bytes,
    etag: String,
    content_type: &'static str,
}

impl Prepared {
    pub fn new<T: Serialize>(value: &T) -> Prepared {
        Prepared::with_type(serde_json::to_vec(value).unwrap(), "application/json")
    }

    pub fn binary(body: Vec<u8>) -> Prepared {
        Prepared::with_type(body, "application/octet-stream")
    }

    fn with_type(body: Vec<u8>, content_type: &'static str) -> Prepared {
        let mut hasher = DefaultHasher::new();
        body.hash(&mut hasher);
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&body).unwrap();
        Prepared {
            gzip: Bytes::from(encoder.finish().unwrap()),
            body: Bytes::from(body),
            etag: format!("\"{:x}\"", hasher.finish()),
            content_type,
        }
    }

    pub fn response(&self, headers: &HeaderMap) -> Response {
        let is_unchanged = headers
            .get(IF_NONE_MATCH)
            .is_some_and(|value| value.as_bytes() == self.etag.as_bytes());
        if is_unchanged {
            return (
                StatusCode::NOT_MODIFIED,
                [(ETAG, self.etag.clone()), (VARY, "accept-encoding".to_string())],
            )
                .into_response();
        }
        let is_gzip_accepted = headers
            .get(ACCEPT_ENCODING)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.contains("gzip"));
        let headers = [
            (ETAG, self.etag.clone()),
            (CONTENT_TYPE, self.content_type.to_string()),
            (VARY, "accept-encoding".to_string()),
        ];
        if is_gzip_accepted {
            (
                headers,
                [(CONTENT_ENCODING, "gzip")],
                self.gzip.clone(),
            )
                .into_response()
        } else {
            (headers, self.body.clone()).into_response()
        }
    }
}
