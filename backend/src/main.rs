mod alerts;
mod feed_health;
mod feeds;
mod foli;
mod gtfs;
mod http;
mod live;
mod metrics;
mod prepared;
mod protocol;
mod realtime;
mod telemetry;
mod tiles;
mod timetable;
mod tracker;
mod trains;

use std::io::Read;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{Days, NaiveTime, TimeZone, Utc};
use chrono_tz::Europe::Helsinki;
use feed_health::{FeedHealth, FeedKind};
use gtfs::{DIGITRANSIT_DATA_URL, Network, SOURCES, Source};
use live::Input;
use metrics::METRICS;
use opentelemetry::KeyValue;
use reqwest::StatusCode;
use reqwest::header::{
    CACHE_CONTROL, ETAG, HeaderMap, HeaderValue, IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED,
};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::sync::{Notify, Semaphore, mpsc, watch};
use tracing::Instrument as _;
use wtransport::endpoint::IncomingSession;
use wtransport::endpoint::endpoint_side::Server;
use wtransport::tls::Sha256DigestFmt;
use wtransport::tls::self_signed::time::{Duration as WtDuration, OffsetDateTime};
use wtransport::{Endpoint, Identity, ServerConfig};

const DEFAULT_WEBTRANSPORT_PORT: u16 = 8433;
const DEFAULT_PORT: u16 = 8000;
const MAX_CLIENTS: usize = 1024;
const MAX_CONCURRENT_DOWNLOADS: usize = 6;
const MAX_GTFS_ZIP_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_FEED_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const HSL_TU_MAX_PACKET_SIZE: usize = 4 * 1024 * 1024;
const RELOAD_TIME: NaiveTime = NaiveTime::from_hms_opt(4, 0, 0).unwrap();
const RELOAD_MARGIN: Duration = Duration::from_secs(10 * 60);
const RELOAD_RETRY: Duration = Duration::from_secs(10 * 60);
const CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
const MIN_CHECK_GAP_SECONDS: i64 = 15 * 60;
const MAX_CACHE_CONTROL_SECONDS: i64 = 6 * 60 * 60;
const REQUIRED_GTFS_FILES: [&str; 4] = ["stops.txt", "routes.txt", "trips.txt", "stop_times.txt"];
pub const CLIENT_NAME: &str = if cfg!(debug_assertions) {
    "pt.veetik.com-dev"
} else {
    "pt.veetik.com-prod"
};

pub async fn read_bounded_bytes(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> anyhow::Result<Vec<u8>> {
    if let Some(len) = response.content_length()
        && len > max_bytes as u64
    {
        anyhow::bail!("response body exceeds {max_bytes} byte limit ({len} bytes)");
    }
    let initial = response
        .content_length()
        .and_then(|len| usize::try_from(len).ok())
        .map_or(0, |len| len.min(max_bytes));
    let mut bytes = Vec::with_capacity(initial);
    while let Some(chunk) = response.chunk().await? {
        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            anyhow::bail!("response body exceeds {max_bytes} byte limit");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn serve_client(
    incoming: IncomingSession,
    inputs: mpsc::UnboundedSender<Input>,
    network: watch::Receiver<Arc<Network>>,
    feeds: watch::Receiver<Arc<str>>,
) -> anyhow::Result<()> {
    let connection = match tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        incoming.await?.accept().await
    })
    .await
    {
        Ok(Ok(connection)) => connection,
        Ok(Err(error)) => {
            METRICS
                .client_handshakes_failed
                .add(1, &[KeyValue::new("reason", "error")]);
            return Err(error.into());
        }
        Err(_) => {
            METRICS
                .client_handshakes_failed
                .add(1, &[KeyValue::new("reason", "timeout")]);
            return Err(anyhow::anyhow!("handshake timed out"));
        }
    };
    METRICS.client_sessions_active.add(1, &[]);
    let started_at = Instant::now();
    let result = live::serve(connection, inputs, network, feeds).await;
    METRICS.client_sessions_active.add(-1, &[]);
    let outcome = if result.is_ok() { "ok" } else { "error" };
    METRICS.client_session_duration.record(
        started_at.elapsed().as_secs_f64(),
        &[KeyValue::new("outcome", outcome)],
    );
    result
}

#[derive(Default, Serialize, Deserialize)]
struct Checked {
    next_check_at: i64,
    etag: Option<String>,
    last_modified: Option<String>,
}

fn files_identical(a_path: &str, b_path: &str) -> std::io::Result<bool> {
    let (Ok(mut a), Ok(mut b)) = (std::fs::File::open(a_path), std::fs::File::open(b_path)) else {
        return Ok(false);
    };
    if a.metadata()?.len() != b.metadata()?.len() {
        return Ok(false);
    }
    let mut buf_a = [0u8; 64 * 1024];
    let mut buf_b = [0u8; 64 * 1024];
    loop {
        let n_a = a.read(&mut buf_a)?;
        if n_a == 0 {
            return Ok(true);
        }
        b.read_exact(&mut buf_b[..n_a])?;
        if buf_a[..n_a] != buf_b[..n_a] {
            return Ok(false);
        }
    }
}

async fn cleanup_stale_tmp_files() {
    let Ok(mut entries) = tokio::fs::read_dir("gtfs").await else {
        return;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) == Some("tmp") {
            let _ = tokio::fs::remove_file(&path).await;
        }
    }
}

async fn write_file_atomic(path: &str, bytes: &[u8]) -> std::io::Result<()> {
    let temporary = format!("{path}.tmp");
    tokio::fs::write(&temporary, bytes).await?;
    tokio::fs::rename(&temporary, path).await
}

#[tracing::instrument(skip_all, fields(source = source.id))]
async fn download(
    client: &reqwest::Client,
    source: &Source,
    digitransit_key: Option<&str>,
    is_forced: bool,
) -> anyhow::Result<bool> {
    let path = source.gtfs_path();
    let checked_path = format!("gtfs/{}.json", source.id);
    let now = Utc::now().timestamp();
    let is_present = tokio::fs::try_exists(&path).await.unwrap_or(false);
    let checked: Checked = match tokio::fs::read(&checked_path).await {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(_) => Checked::default(),
    };
    if is_present && !is_forced && now < checked.next_check_at {
        return Ok(false);
    }
    let mut request = client.get(source.gtfs_url);
    if source.gtfs_url.starts_with(DIGITRANSIT_DATA_URL) {
        let key = digitransit_key.ok_or_else(|| anyhow::anyhow!("DIGITRANSIT_KEY missing"))?;
        request = request.header("digitransit-subscription-key", key);
    }
    tokio::fs::create_dir_all("gtfs").await?;
    let checked = Checked {
        next_check_at: now + MIN_CHECK_GAP_SECONDS,
        ..checked
    };
    write_file_atomic(&checked_path, &serde_json::to_vec(&checked)?).await?;

    if is_present {
        if let Some(etag) = &checked.etag {
            request = request.header(IF_NONE_MATCH, etag);
        }
        if let Some(last_modified) = &checked.last_modified {
            request = request.header(IF_MODIFIED_SINCE, last_modified);
        }
    }
    let mut response = request.send().await?.error_for_status()?;
    let header = |name| {
        response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    };
    let max_age = header(CACHE_CONTROL)
        .as_deref()
        .and_then(|value| {
            value.split(',').find_map(|part| {
                let (key, val) = part.trim().split_once('=')?;
                key.trim()
                    .eq_ignore_ascii_case("max-age")
                    .then(|| val.trim().parse::<i64>().ok())
                    .flatten()
            })
        })
        .unwrap_or(0)
        .clamp(0, MAX_CACHE_CONTROL_SECONDS);
    let is_not_modified = response.status() == StatusCode::NOT_MODIFIED;
    let next = if is_not_modified {
        Checked {
            next_check_at: now + max_age.max(MIN_CHECK_GAP_SECONDS),
            etag: header(ETAG).or(checked.etag),
            last_modified: header(LAST_MODIFIED).or(checked.last_modified),
        }
    } else {
        Checked {
            next_check_at: now + max_age.max(MIN_CHECK_GAP_SECONDS),
            etag: header(ETAG),
            last_modified: header(LAST_MODIFIED),
        }
    };
    let mut is_changed = false;
    if !is_not_modified {
        if let Some(len) = response.content_length()
            && len > MAX_GTFS_ZIP_BYTES
        {
            anyhow::bail!(
                "GTFS zip exceeds {MAX_GTFS_ZIP_BYTES} byte limit ({len} bytes)"
            );
        }
        tracing::info!(source = source.id, "downloading timetable");
        let temporary = format!("{path}.tmp");
        let mut file = tokio::fs::File::create(&temporary).await?;
        let mut written: u64 = 0;
        let write_result: anyhow::Result<()> = async {
            while let Some(chunk) = response.chunk().await? {
                written = written.saturating_add(chunk.len() as u64);
                if written > MAX_GTFS_ZIP_BYTES {
                    anyhow::bail!("GTFS zip exceeds {MAX_GTFS_ZIP_BYTES} byte limit");
                }
                file.write_all(&chunk).await?;
            }
            file.flush().await?;
            Ok(())
        }
        .await;
        drop(file);
        if let Err(error) = write_result {
            let _ = tokio::fs::remove_file(&temporary).await;
            return Err(error);
        }

        let temp_check = temporary.clone();
        let existing_path = path.clone();
        let verification = tokio::task::spawn_blocking(move || -> anyhow::Result<bool> {
            let file = std::fs::File::open(&temp_check)?;
            let mut archive = zip::ZipArchive::new(file)?;
            for required in REQUIRED_GTFS_FILES {
                archive
                    .by_name(required)
                    .map_err(|_| anyhow::anyhow!("GTFS zip missing {required}"))?;
            }
            drop(archive);
            let same = files_identical(&temp_check, &existing_path)?;
            Ok(!same)
        })
        .await?;
        match verification {
            Ok(true) => {
                tokio::fs::rename(&temporary, &path).await?;
                is_changed = true;
            }
            Ok(false) => {
                let _ = tokio::fs::remove_file(&temporary).await;
            }
            Err(error) => {
                let _ = tokio::fs::remove_file(&temporary).await;
                return Err(error);
            }
        }
    }
    write_file_atomic(&checked_path, &serde_json::to_vec(&next)?).await?;
    Ok(is_changed)
}

#[tracing::instrument]
fn load_network() -> anyhow::Result<Network> {
    let started_at = Instant::now();
    let today = Utc::now().with_timezone(&Helsinki).date_naive();
    tracing::info!(%today, "loading timetables");
    let fresh_until = Utc::now().timestamp() + (until_reload() + RELOAD_MARGIN).as_secs() as i64;
    let network = Network::new(today, fresh_until)?;
    tracing::info!(
        shapes = network.delta_shapes.len(),
        stops = network.timetable.stops.len(),
        elapsed = ?started_at.elapsed(),
        "loaded timetable"
    );
    METRICS.gtfs_loaded_at.record(Utc::now().timestamp(), &[]);
    if let Some(received_at) = network.digitransit_received_at {
        METRICS.gtfs_digitransit_received_at.record(received_at, &[]);
    }
    METRICS.gtfs_stops.record(network.timetable.stops.len() as u64, &[]);
    METRICS.gtfs_shapes.record(network.delta_shapes.len() as u64, &[]);
    Ok(network)
}

fn env_port(name: &str, default: u16) -> anyhow::Result<u16> {
    match std::env::var(name) {
        Ok(port) => Ok(port.parse()?),
        Err(_) => Ok(default),
    }
}

fn webtransport_config(port: u16) -> anyhow::Result<(ServerConfig, String)> {
    let now = OffsetDateTime::now_utc();
    let identity = Identity::self_signed_builder()
        .subject_alt_names(["localhost", "127.0.0.1", "::1"])
        .not_before(now - WtDuration::hours(1))
        .validity_days(13)
        .build()?;
    let certificate_hash = identity.certificate_chain().as_slice()[0]
        .hash()
        .fmt(Sha256DigestFmt::BytesArray);
    let config = ServerConfig::builder()
        .with_bind_default(port)
        .with_identity(identity)
        .keep_alive_interval(Some(Duration::from_secs(3)))
        .build();
    let details = format!("{{\"port\":{port},\"certificateHash\":{certificate_hash}}}");
    Ok((config, details))
}

fn next_reload_at() -> chrono::DateTime<chrono_tz::Tz> {
    let now = Utc::now().with_timezone(&Helsinki);
    let mut next = now.date_naive().and_time(RELOAD_TIME);
    if next <= now.naive_local() + chrono::TimeDelta::seconds(60) {
        next = next + Days::new(1);
    }
    Helsinki
        .from_local_datetime(&next)
        .earliest()
        .unwrap_or_else(|| now + chrono::TimeDelta::hours(1))
}

fn until_reload() -> Duration {
    let now = Utc::now().with_timezone(&Helsinki);
    (next_reload_at() - now)
        .to_std()
        .unwrap_or(Duration::from_secs(60 * 60))
}

fn rotate_certificate(
    endpoint: &Endpoint<Server>,
    webtransport: &watch::Sender<String>,
    port: u16,
) -> anyhow::Result<()> {
    let (config, details) = webtransport_config(port)?;
    endpoint.reload_config(config, false)?;
    webtransport.send_replace(details);
    Ok(())
}

#[tracing::instrument(skip_all)]
async fn download_sources(
    client: &reqwest::Client,
    digitransit_key: Option<&str>,
    sources: impl Iterator<Item = &'static Source>,
    is_forced: bool,
) -> Vec<&'static str> {
    let limit = Arc::new(Semaphore::new(MAX_CONCURRENT_DOWNLOADS));
    let mut set = tokio::task::JoinSet::new();
    let parent = tracing::Span::current();
    for source in sources {
        let client = client.clone();
        let key = digitransit_key.map(str::to_string);
        let limit = limit.clone();
        let span = parent.clone();
        set.spawn(
            async move {
                let Ok(_permit) = limit.acquire_owned().await else {
                    return None;
                };
                let (outcome, changed) =
                    match download(&client, source, key.as_deref(), is_forced).await {
                        Ok(true) => {
                            tracing::info!(source = source.id, "new timetable");
                            ("updated", Some(source.id))
                        }
                        Ok(false) => ("unchanged", None),
                        Err(error) => {
                            tracing::warn!(
                                source = source.id,
                                %error,
                                "download failed, keeping old timetable"
                            );
                            ("error", None)
                        }
                    };
                METRICS.gtfs_downloads.add(
                    1,
                    &[
                        KeyValue::new("source", source.id),
                        KeyValue::new("outcome", outcome),
                    ],
                );
                changed
            }
            .instrument(span),
        );
    }
    let mut changed = Vec::new();
    while let Some(result) = set.join_next().await {
        if let Ok(Some(id)) = result {
            changed.push(id);
        }
    }
    changed
}

#[tracing::instrument(skip_all, fields(trigger))]
async fn reload_network(
    network: &watch::Sender<Arc<Network>>,
    feed_health: &FeedHealth,
    trigger: &'static str,
) -> anyhow::Result<()> {
    let span = tracing::Span::current();
    let result = tokio::task::spawn_blocking(move || span.in_scope(load_network)).await?;
    let outcome = if result.is_ok() { "ok" } else { "error" };
    METRICS.gtfs_reloads.add(
        1,
        &[
            KeyValue::new("trigger", trigger),
            KeyValue::new("outcome", outcome),
        ],
    );
    let loaded = Arc::new(result?);
    feed_health.update_bounds(&loaded.city_bounds);
    network.send_replace(loaded);
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => tracing::info!("received SIGINT, shutting down"),
        _ = terminate => tracing::info!("received SIGTERM, shutting down"),
    }
}

#[expect(deprecated, reason = "using ring to avoid aws-lc-rs native dependency")]
pub(crate) fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    install_crypto_provider();
    let _telemetry = telemetry::Telemetry::start()?;
    let port = env_port("PORT", DEFAULT_PORT)?;
    let webtransport_port = env_port("WEBTRANSPORT_PORT", DEFAULT_WEBTRANSPORT_PORT)?;
    let mut headers = HeaderMap::new();
    headers.insert("digitraffic-user", HeaderValue::from_static(CLIENT_NAME));
    let client = reqwest::Client::builder()
        .user_agent(CLIENT_NAME)
        .default_headers(headers)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(90))
        .build()?;
    let digitransit_key = std::env::var("DIGITRANSIT_KEY")
        .ok()
        .filter(|key| !key.is_empty());

    cleanup_stale_tmp_files().await;
    tracing::info!(sources = SOURCES.len(), "checking timetable sources");
    download_sources(&client, digitransit_key.as_deref(), SOURCES.iter(), false).await;
    let loaded_result = tokio::task::spawn_blocking(load_network).await?;
    METRICS.gtfs_reloads.add(
        1,
        &[
            KeyValue::new("trigger", "startup"),
            KeyValue::new("outcome", if loaded_result.is_ok() { "ok" } else { "error" }),
        ],
    );
    let loaded = loaded_result?;
    let waltti_login = match (std::env::var("WALTTI_ID"), std::env::var("WALTTI_SECRET")) {
        (Ok(id), Ok(secret)) if !id.is_empty() && !secret.is_empty() => {
            Some(realtime::Login { id, secret })
        }
        _ => {
            tracing::warn!("waltti: WALTTI_ID or WALTTI_SECRET missing, skipping Waltti feeds");
            None
        }
    };
    let mqtt_freshness = Arc::new(realtime::MqttFreshness::new(
        feed_health::WALTTI_CITIES
            .into_iter()
            .chain(feed_health::MQTT_ONLY_CITIES),
        Utc::now().timestamp(),
    ));
    let feed_health = Arc::new(FeedHealth::new(
        &loaded.city_bounds,
        mqtt_freshness.clone(),
        waltti_login.is_some(),
        Utc::now().timestamp(),
    ));
    let (network_sender, network) = watch::channel(Arc::new(loaded));
    let (inputs, input_receiver) = mpsc::unbounded_channel();
    let (unmatched_sender, mut unmatched) = mpsc::unbounded_channel();
    let ignored_digitransit_cities = ["digitraffic", "foli"];

    tokio::spawn(feeds::follow(
        feeds::MqttFeed {
            name: "hsl",
            host: "mqtt.hsl.fi",
            use_tls: true,
            topics: &[
                "/hfp/v2/journey/ongoing/vp/#",
                "/hfp/v2/journey/ongoing/ars/#",
                "/hfp/v2/journey/ongoing/dep/#",
                "/hfp/v2/journey/ongoing/pas/#",
            ],
            max_packet_size: feeds::DEFAULT_MAX_PACKET_SIZE,
            health_city: "hsl",
            health_kind: FeedKind::Vehicles,
        },
        feeds::parse_hsl,
        inputs.clone(),
        feed_health.clone(),
    ));
    let digitransit_freshness = mqtt_freshness.clone();
    tokio::spawn(feeds::follow(
        feeds::MqttFeed {
            name: "digitransit",
            host: "mqtt.digitransit.fi",
            use_tls: true,
            topics: &["/gtfsrt/vp/#"],
            max_packet_size: feeds::DEFAULT_MAX_PACKET_SIZE,
            health_city: "digitransit",
            health_kind: FeedKind::Vehicles,
        },
        move |topic, payload| {
            let input = feeds::parse_digitransit(topic, payload, &ignored_digitransit_cities)?;
            if let Input::Vehicle(vehicle) = &input {
                digitransit_freshness.record(&vehicle.city, vehicle.time, Utc::now().timestamp());
            }
            Some(input)
        },
        inputs.clone(),
        feed_health.clone(),
    ));
    tokio::spawn(foli::poll(
        client.clone(),
        inputs.clone(),
        feed_health.clone(),
    ));
    tokio::spawn(feeds::follow(
        feeds::MqttFeed {
            name: "hsl-trip-updates",
            host: "pred.rt.hsl.fi",
            use_tls: true,
            topics: &["gtfsrt/v2/fi/hsl/tu"],
            max_packet_size: HSL_TU_MAX_PACKET_SIZE,
            health_city: "hsl",
            health_kind: FeedKind::TripUpdates,
        },
        realtime::parse_hsl_trip_updates,
        inputs.clone(),
        feed_health.clone(),
    ));
    tokio::spawn(realtime::poll(
        realtime::Poll {
            city: "tampere",
            kind: "trip-updates",
            health_kind: FeedKind::TripUpdates,
            url: "https://gtfsrt.blob.core.windows.net/tampere/tripupdate",
            every: Duration::from_secs(5),
            login: None,
            to_input: realtime::trip_updates,
        },
        client.clone(),
        inputs.clone(),
        feed_health.clone(),
    ));
    for &(city, url) in alerts::FEEDS {
        tokio::spawn(realtime::poll(
            realtime::Poll {
                city,
                kind: "alerts",
                health_kind: FeedKind::Alerts,
                url,
                every: alerts::EVERY,
                login: None,
                to_input: alerts::to_input,
            },
            client.clone(),
            inputs.clone(),
            feed_health.clone(),
        ));
    }
    if let Some(login) = waltti_login {
        for &(city, url) in alerts::WALTTI_FEEDS {
            tokio::spawn(realtime::poll(
                realtime::Poll {
                    city,
                    kind: "alerts",
                    health_kind: FeedKind::Alerts,
                    url,
                    every: alerts::EVERY,
                    login: Some(login.clone()),
                    to_input: alerts::to_input,
                },
                client.clone(),
                inputs.clone(),
                feed_health.clone(),
            ));
        }
        for &(city, url) in realtime::WALTTI_TRIP_UPDATES {
            tokio::spawn(realtime::poll(
                realtime::Poll {
                    city,
                    kind: "trip-updates",
                    health_kind: FeedKind::TripUpdates,
                    url,
                    every: realtime::WALTTI_TRIP_UPDATES_EVERY,
                    login: Some(login.clone()),
                    to_input: realtime::trip_updates,
                },
                client.clone(),
                inputs.clone(),
                feed_health.clone(),
            ));
        }
        for &(city, url) in realtime::WALTTI_VEHICLE_POSITIONS {
            tokio::spawn(realtime::poll_vehicles(
                realtime::VehiclePoll {
                    city,
                    url,
                    every: realtime::WALTTI_VEHICLE_POSITIONS_EVERY,
                    login: Some(login.clone()),
                },
                mqtt_freshness.clone(),
                client.clone(),
                inputs.clone(),
                feed_health.clone(),
            ));
        }
    }
    let train_snapshot_trigger = Arc::new(Notify::new());
    tokio::spawn(trains::run_snapshots(
        client.clone(),
        inputs.clone(),
        train_snapshot_trigger.clone(),
    ));
    tokio::spawn(alerts::poll_train_notices(
        client.clone(),
        inputs.clone(),
        feed_health.clone(),
    ));
    tokio::spawn(feeds::follow(
        feeds::MqttFeed {
            name: "digitraffic-trains",
            host: trains::MQTT_HOST,
            use_tls: false,
            topics: trains::MQTT_TOPICS,
            max_packet_size: trains::MAX_PACKET_SIZE,
            health_city: "digitraffic",
            health_kind: FeedKind::Vehicles,
        },
        trains::parse_mqtt,
        inputs.clone(),
        feed_health.clone(),
    ));
    tokio::spawn(live::run(network.clone(), input_receiver, unmatched_sender));

    let (config, webtransport) = webtransport_config(webtransport_port)?;
    let (webtransport_sender, webtransport) = watch::channel(webtransport);
    let endpoint = Arc::new(Endpoint::server(config)?);

    let reload_endpoint = endpoint.clone();
    let reload_health = feed_health.clone();
    tokio::spawn(async move {
        let mut target = next_reload_at();
        let mut daily_retry_at: Option<tokio::time::Instant> = None;
        let mut checks = tokio::time::interval_at(
            tokio::time::Instant::now() + CHECK_INTERVAL,
            CHECK_INTERVAL,
        );
        loop {
            let wait = (target - Utc::now().with_timezone(&Helsinki))
                .to_std()
                .unwrap_or_default();
            tokio::select! {
                _ = tokio::time::sleep(wait) => {
                    if Utc::now().with_timezone(&Helsinki) < target {
                        continue;
                    }
                    let rotated =
                        rotate_certificate(&reload_endpoint, &webtransport_sender, webtransport_port);
                    if let Err(error) = rotated {
                        tracing::error!(%error, "certificate rotation failed");
                    }
                    download_sources(&client, digitransit_key.as_deref(), SOURCES.iter(), true).await;
                    match reload_network(&network_sender, &reload_health, "daily").await {
                        Ok(()) => {
                            daily_retry_at = None;
                            train_snapshot_trigger.notify_one();
                        }
                        Err(error) => {
                            tracing::error!(%error, retry_in = ?RELOAD_RETRY, "daily reload failed");
                            daily_retry_at = Some(tokio::time::Instant::now() + RELOAD_RETRY);
                        }
                    }
                    target = next_reload_at();
                }
                _ = async {
                    if let Some(at) = daily_retry_at {
                        tokio::time::sleep_until(at).await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    match reload_network(&network_sender, &reload_health, "daily_retry").await {
                        Ok(()) => {
                            daily_retry_at = None;
                            train_snapshot_trigger.notify_one();
                        }
                        Err(error) => {
                            tracing::error!(%error, retry_in = ?RELOAD_RETRY, "daily reload retry failed");
                            daily_retry_at = Some(tokio::time::Instant::now() + RELOAD_RETRY);
                        }
                    }
                }
                _ = checks.tick() => {
                    let changed =
                        download_sources(&client, digitransit_key.as_deref(), SOURCES.iter(), false).await;
                    if !changed.is_empty() {
                        match reload_network(&network_sender, &reload_health, "hourly").await {
                            Ok(()) => {
                                daily_retry_at = None;
                                if changed.contains(&"digitraffic") {
                                    train_snapshot_trigger.notify_one();
                                }
                            }
                            Err(error) => tracing::error!(%error, "reload failed"),
                        }
                    }
                }
                Some(city) = unmatched.recv() => {
                    let sources = SOURCES.iter().filter(|source| source.id == city);
                    let changed =
                        download_sources(&client, digitransit_key.as_deref(), sources, false).await;
                    if !changed.is_empty() {
                        match reload_network(&network_sender, &reload_health, "unmatched").await {
                            Ok(()) => {
                                daily_retry_at = None;
                                if changed.contains(&"digitraffic") {
                                    train_snapshot_trigger.notify_one();
                                }
                            }
                            Err(error) => tracing::error!(%error, "reload failed"),
                        }
                    }
                }
            }
        }
    });

    let wt_network = network.clone();
    let wt_endpoint = endpoint.clone();
    let wt_feeds = feed_health.clone();
    let client_limit = Arc::new(Semaphore::new(MAX_CLIENTS));
    tokio::spawn(async move {
        loop {
            let incoming = wt_endpoint.accept().await;
            let Ok(permit) = client_limit.clone().try_acquire_owned() else {
                tracing::warn!("client: max concurrent connections reached");
                METRICS.client_sessions_rejected.add(1, &[]);
                continue;
            };
            let inputs = inputs.clone();
            let wt_network = wt_network.clone();
            let feeds = wt_feeds.subscribe();
            tokio::spawn(async move {
                let _permit = permit;
                if let Err(error) = serve_client(incoming, inputs, wt_network, feeds).await {
                    tracing::info!(%error, "client disconnected");
                }
            });
        }
    });

    let app = http::App {
        network,
        webtransport,
    };
    let router = http::router(app, std::env::var("FRONTEND_DIR").ok());

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    tracing::info!("http on 127.0.0.1:{port}, webtransport on udp {webtransport_port}");
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    endpoint.close(0u32.into(), b"server shutting down");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tls_clients_initialize_with_ring_provider_only() {
        install_crypto_provider();
        let client = reqwest::Client::builder()
            .user_agent(CLIENT_NAME)
            .build();
        assert!(client.is_ok(), "{:?}", client.err());

        let wt = webtransport_config(0);
        assert!(wt.is_ok(), "{:?}", wt.err());

        let _mqtt_tls = rumqttc::Transport::tls_with_default_config();
    }
}
