mod alerts;
mod feeds;
mod gtfs;
mod http;
mod live;
mod log;
mod prepared;
mod protocol;
mod realtime;
mod tiles;
mod timetable;
mod tracker;
mod trains;

use std::io::Read;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{Days, NaiveTime, TimeZone, Utc};
use chrono_tz::Europe::Helsinki;
use gtfs::{DIGITRANSIT_DATA_URL, Network, SOURCES, Source};
use live::Input;
use reqwest::StatusCode;
use reqwest::header::{
    CACHE_CONTROL, ETAG, HeaderMap, HeaderValue, IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED,
};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::sync::{Semaphore, mpsc, watch};
use wtransport::endpoint::IncomingSession;
use wtransport::endpoint::endpoint_side::Server;
use wtransport::tls::Sha256DigestFmt;
use wtransport::{Endpoint, Identity, ServerConfig};

const DEFAULT_WEBTRANSPORT_PORT: u16 = 8433;
const DEFAULT_PORT: u16 = 8000;
const MAX_CLIENTS: usize = 1024;
const MAX_CONCURRENT_DOWNLOADS: usize = 6;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const HSL_TU_MAX_PACKET_SIZE: usize = 4 * 1024 * 1024;
const RELOAD_TIME: NaiveTime = NaiveTime::from_hms_opt(4, 0, 0).unwrap();
const RELOAD_MARGIN: Duration = Duration::from_secs(10 * 60);
const RELOAD_RETRY: Duration = Duration::from_secs(10 * 60);
const CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
const MIN_CHECK_GAP_SECONDS: i64 = 15 * 60;
pub const CLIENT_NAME: &str = if cfg!(debug_assertions) {
    "pt.veetik.com-dev"
} else {
    "pt.veetik.com-prod"
};

async fn serve_client(
    incoming: IncomingSession,
    inputs: mpsc::UnboundedSender<Input>,
    network: watch::Receiver<Arc<Network>>,
) -> anyhow::Result<()> {
    let connection = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        incoming.await?.accept().await
    })
    .await
    .map_err(|_| anyhow::anyhow!("handshake timed out"))??;
    live::serve(connection, inputs, network).await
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

async fn download(
    client: &reqwest::Client,
    source: &Source,
    digitransit_key: Option<&str>,
) -> anyhow::Result<bool> {
    let path = source.gtfs_path();
    let checked_path = format!("gtfs/{}.json", source.id);
    let now = Utc::now().timestamp();
    let is_present = tokio::fs::try_exists(&path).await.unwrap_or(false);
    let checked: Checked = match tokio::fs::read(&checked_path).await {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(_) => Checked::default(),
    };
    if is_present && now < checked.next_check_at {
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
    tokio::fs::write(&checked_path, serde_json::to_vec(&checked)?).await?;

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
        .and_then(|value| {
            value
                .split(',')
                .find_map(|part| part.trim().strip_prefix("max-age=")?.parse::<i64>().ok())
        })
        .unwrap_or(0);
    let is_not_modified = response.status() == StatusCode::NOT_MODIFIED;
    let next = Checked {
        next_check_at: now + max_age.max(MIN_CHECK_GAP_SECONDS),
        etag: header(ETAG).or(checked.etag),
        last_modified: header(LAST_MODIFIED).or(checked.last_modified),
    };
    let mut is_changed = false;
    if !is_not_modified {
        log_info!("gtfs", "{}: downloading timetable", source.id);
        let temporary = format!("{path}.tmp");
        let mut file = tokio::fs::File::create(&temporary).await?;
        while let Some(chunk) = response.chunk().await? {
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        drop(file);

        let temp_check = temporary.clone();
        let existing_path = path.clone();
        let verification = tokio::task::spawn_blocking(move || -> anyhow::Result<bool> {
            let file = std::fs::File::open(&temp_check)?;
            let _archive = zip::ZipArchive::new(file)?;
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
    tokio::fs::write(&checked_path, serde_json::to_vec(&next)?).await?;
    Ok(is_changed)
}

fn load_network() -> anyhow::Result<Network> {
    let started_at = Instant::now();
    let today = Utc::now().with_timezone(&Helsinki).date_naive();
    log_info!("gtfs", "loading timetables for {today}");
    let fresh_until = Utc::now().timestamp() + (until_reload() + RELOAD_MARGIN).as_secs() as i64;
    let network = Network::new(today, fresh_until)?;
    log_info!(
        "gtfs",
        "loaded {} shapes, {} stops in {:?}",
        network.delta_shapes.len(),
        network.timetable.stops.len(),
        started_at.elapsed()
    );
    Ok(network)
}

fn env_port(name: &str, default: u16) -> anyhow::Result<u16> {
    match std::env::var(name) {
        Ok(port) => Ok(port.parse()?),
        Err(_) => Ok(default),
    }
}

fn webtransport_config(port: u16) -> anyhow::Result<(ServerConfig, String)> {
    let identity = Identity::self_signed(["localhost", "127.0.0.1", "::1"])?;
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

async fn download_sources(
    client: &reqwest::Client,
    digitransit_key: Option<&str>,
    sources: impl Iterator<Item = &'static Source>,
) -> bool {
    let limit = Arc::new(Semaphore::new(MAX_CONCURRENT_DOWNLOADS));
    let mut set = tokio::task::JoinSet::new();
    for source in sources {
        let client = client.clone();
        let key = digitransit_key.map(str::to_string);
        let limit = limit.clone();
        set.spawn(async move {
            let Ok(_permit) = limit.acquire_owned().await else {
                return false;
            };
            match download(&client, source, key.as_deref()).await {
                Ok(true) => {
                    log_info!("gtfs", "{}: new timetable", source.id);
                    true
                }
                Ok(false) => false,
                Err(error) => {
                    log_warn!("gtfs", "{}: {error}, keeping old timetable", source.id);
                    false
                }
            }
        });
    }
    let mut is_changed = false;
    while let Some(result) = set.join_next().await {
        if matches!(result, Ok(true)) {
            is_changed = true;
        }
    }
    is_changed
}

async fn reload_network(network: &watch::Sender<Arc<Network>>) -> anyhow::Result<()> {
    let loaded = Arc::new(tokio::task::spawn_blocking(load_network).await??);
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
        _ = ctrl_c => log_info!("server", "received SIGINT, shutting down"),
        _ = terminate => log_info!("server", "received SIGTERM, shutting down"),
    }
}

#[expect(deprecated, reason = "using ring to avoid aws-lc-rs native dependency")]
fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    install_crypto_provider();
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
    log_info!("gtfs", "checking {} timetable sources", SOURCES.len());
    download_sources(&client, digitransit_key.as_deref(), SOURCES.iter()).await;
    let loaded = tokio::task::spawn_blocking(load_network).await??;
    let (network_sender, network) = watch::channel(Arc::new(loaded));
    let (inputs, input_receiver) = mpsc::unbounded_channel();
    let (unmatched_sender, mut unmatched) = mpsc::unbounded_channel();

    tokio::spawn(feeds::follow(
        "hsl",
        "mqtt.hsl.fi",
        true,
        &[
            "/hfp/v2/journey/ongoing/vp/#",
            "/hfp/v2/journey/ongoing/ars/#",
            "/hfp/v2/journey/ongoing/dep/#",
            "/hfp/v2/journey/ongoing/pas/#",
        ],
        feeds::DEFAULT_MAX_PACKET_SIZE,
        feeds::parse_hsl,
        inputs.clone(),
    ));
    tokio::spawn(feeds::follow(
        "digitransit",
        "mqtt.digitransit.fi",
        true,
        &["/gtfsrt/vp/#"],
        feeds::DEFAULT_MAX_PACKET_SIZE,
        feeds::parse_digitransit,
        inputs.clone(),
    ));
    tokio::spawn(feeds::follow(
        "hsl-trip-updates",
        "pred.rt.hsl.fi",
        true,
        &["gtfsrt/v2/fi/hsl/tu"],
        HSL_TU_MAX_PACKET_SIZE,
        realtime::parse_hsl_trip_updates,
        inputs.clone(),
    ));
    tokio::spawn(realtime::poll(
        "tampere",
        "https://gtfsrt.blob.core.windows.net/tampere/tripupdate",
        Duration::from_secs(5),
        None,
        realtime::trip_updates,
        client.clone(),
        inputs.clone(),
    ));
    for &(city, url) in alerts::FEEDS {
        tokio::spawn(realtime::poll(
            city,
            url,
            alerts::EVERY,
            None,
            alerts::to_input,
            client.clone(),
            inputs.clone(),
        ));
    }
    match (std::env::var("WALTTI_ID"), std::env::var("WALTTI_SECRET")) {
        (Ok(id), Ok(secret)) if !id.is_empty() && !secret.is_empty() => {
            let login = realtime::Login { id, secret };
            for &(city, url) in alerts::WALTTI_FEEDS {
                tokio::spawn(realtime::poll(
                    city,
                    url,
                    alerts::EVERY,
                    Some(login.clone()),
                    alerts::to_input,
                    client.clone(),
                    inputs.clone(),
                ));
            }
            for &(city, url) in realtime::WALTTI_TRIP_UPDATES {
                tokio::spawn(realtime::poll(
                    city,
                    url,
                    Duration::from_secs(5),
                    Some(login.clone()),
                    realtime::trip_updates,
                    client.clone(),
                    inputs.clone(),
                ));
            }
        }
        _ => log_warn!("waltti", "WALTTI_ID or WALTTI_SECRET missing, skipping Waltti feeds"),
    }
    tokio::spawn(trains::load_snapshot(client.clone(), inputs.clone()));
    tokio::spawn(alerts::poll_train_notices(client.clone(), inputs.clone()));
    tokio::spawn(feeds::follow(
        "digitraffic-trains",
        trains::MQTT_HOST,
        false,
        trains::MQTT_TOPICS,
        trains::MAX_PACKET_SIZE,
        trains::parse_mqtt,
        inputs.clone(),
    ));
    tokio::spawn(live::run(network.clone(), input_receiver, unmatched_sender));

    let (config, webtransport) = webtransport_config(webtransport_port)?;
    let (webtransport_sender, webtransport) = watch::channel(webtransport);
    let endpoint = Arc::new(Endpoint::server(config)?);

    let reload_endpoint = endpoint.clone();
    let reload_inputs = inputs.clone();
    tokio::spawn(async move {
        let mut target = next_reload_at();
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
                        log_error!("certificate", "{error}");
                    }
                    download_sources(&client, digitransit_key.as_deref(), SOURCES.iter()).await;
                    while let Err(error) = reload_network(&network_sender).await {
                        log_error!("reload", "{error}, retrying in {RELOAD_RETRY:?}");
                        tokio::time::sleep(RELOAD_RETRY).await;
                    }
                    tokio::spawn(trains::load_snapshot(client.clone(), reload_inputs.clone()));
                    target = next_reload_at();
                }
                _ = checks.tick() => {
                    let is_changed =
                        download_sources(&client, digitransit_key.as_deref(), SOURCES.iter()).await;
                    if is_changed && let Err(error) = reload_network(&network_sender).await {
                        log_error!("reload", "{error}");
                    }
                }
                Some(city) = unmatched.recv() => {
                    let sources = SOURCES.iter().filter(|source| source.id == city);
                    let is_changed =
                        download_sources(&client, digitransit_key.as_deref(), sources).await;
                    if is_changed && let Err(error) = reload_network(&network_sender).await {
                        log_error!("reload", "{error}");
                    }
                }
            }
        }
    });

    let wt_network = network.clone();
    let wt_endpoint = endpoint.clone();
    let client_limit = Arc::new(Semaphore::new(MAX_CLIENTS));
    tokio::spawn(async move {
        loop {
            let incoming = wt_endpoint.accept().await;
            let Ok(permit) = client_limit.clone().try_acquire_owned() else {
                log_warn!("client", "max concurrent connections reached");
                continue;
            };
            let inputs = inputs.clone();
            let wt_network = wt_network.clone();
            tokio::spawn(async move {
                let _permit = permit;
                if let Err(error) = serve_client(incoming, inputs, wt_network).await {
                    log_warn!("client", "{error}");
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
    log_info!(
        "server",
        "http on 127.0.0.1:{port}, webtransport on udp {webtransport_port}"
    );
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
