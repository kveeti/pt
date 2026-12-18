mod alerts;
mod feeds;
mod gtfs;
mod http;
mod live;
mod prepared;
mod realtime;
mod tiles;
mod timetable;
mod tracker;
mod trains;

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{Days, NaiveTime, TimeZone, Utc};
use chrono_tz::Europe::Helsinki;
use gtfs::{Network, SOURCES, Source};
use live::Input;
use reqwest::header::{HeaderMap, HeaderValue};
use tokio::sync::{Semaphore, mpsc, watch};
use wtransport::endpoint::IncomingSession;
use wtransport::endpoint::endpoint_side::Server;
use wtransport::tls::Sha256DigestFmt;
use wtransport::{Endpoint, Identity, ServerConfig};

const DEFAULT_WEBTRANSPORT_PORT: u16 = 8433;
const DEFAULT_PORT: u16 = 8000;
const MAX_CLIENTS: usize = 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const HSL_TU_MAX_PACKET_SIZE: usize = 4 * 1024 * 1024;
const RELOAD_TIME: NaiveTime = NaiveTime::from_hms_opt(4, 0, 0).unwrap();
const RELOAD_MARGIN: Duration = Duration::from_secs(10 * 60);
const RELOAD_RETRY: Duration = Duration::from_secs(10 * 60);
pub const CLIENT_NAME: &str = if cfg!(debug_assertions) { "pt.veetik.com-dev" } else { "pt.veetik.com-prod" };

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

async fn download(client: &reqwest::Client, source: &Source) -> anyhow::Result<()> {
    let bytes = client
        .get(source.gtfs_url)
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    let path = source.gtfs_path();
    let temporary = format!("{path}.tmp");
    tokio::fs::create_dir_all("gtfs").await?;
    tokio::fs::write(&temporary, bytes).await?;
    let check_path = temporary.clone();
    let is_valid_zip = tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        let file = std::fs::File::open(&check_path)?;
        let _archive = zip::ZipArchive::new(file)?;
        Ok(())
    })
    .await?;
    if let Err(error) = is_valid_zip {
        let _ = tokio::fs::remove_file(&temporary).await;
        return Err(error);
    }
    tokio::fs::rename(&temporary, path).await?;
    Ok(())
}

fn load_network() -> anyhow::Result<Network> {
    let started_at = Instant::now();
    let today = Utc::now().with_timezone(&Helsinki).date_naive();
    let fresh_until = Utc::now().timestamp() + (until_reload() + RELOAD_MARGIN).as_secs() as i64;
    let network = Network::new(today, fresh_until)?;
    eprintln!(
        "loaded {} shapes and timetable in {:?}",
        network.delta_shapes.len(),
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

async fn reload_network(
    client: &reqwest::Client,
    network: &watch::Sender<Arc<Network>>,
    inputs: &mpsc::UnboundedSender<Input>,
) -> anyhow::Result<()> {
    for source in &SOURCES {
        if let Err(error) = download(client, source).await {
            eprintln!("{}: {error}, keeping old timetable", source.id);
        }
    }
    let loaded = Arc::new(tokio::task::spawn_blocking(load_network).await??);
    network.send_replace(loaded.clone());
    let _ = inputs.send(Input::Reset(loaded));
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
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
    for source in &SOURCES {
        if !Path::new(&source.gtfs_path()).exists() {
            eprintln!("downloading {}", source.gtfs_url);
            if let Err(error) = download(&client, source).await {
                eprintln!("{}: {error}", source.id);
            }
        }
    }
    let loaded = tokio::task::spawn_blocking(load_network).await??;
    let (network_sender, network) = watch::channel(Arc::new(loaded));
    let (inputs, input_receiver) = mpsc::unbounded_channel();

    tokio::spawn(feeds::follow(
        "hsl",
        "mqtt.hsl.fi",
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
        &["/gtfsrt/vp/#"],
        feeds::DEFAULT_MAX_PACKET_SIZE,
        feeds::parse_digitransit,
        inputs.clone(),
    ));
    tokio::spawn(feeds::follow(
        "hsl-trip-updates",
        "pred.rt.hsl.fi",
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
        _ => eprintln!("waltti: WALTTI_ID or WALTTI_SECRET missing, skipping Waltti feeds"),
    }
    tokio::spawn(trains::load_snapshot(client.clone(), inputs.clone()));
    tokio::spawn(alerts::poll_train_notices(client.clone(), inputs.clone()));
    tokio::spawn(feeds::follow(
        "digitraffic-trains",
        trains::MQTT_HOST,
        trains::MQTT_TOPICS,
        trains::MAX_PACKET_SIZE,
        trains::parse_mqtt,
        inputs.clone(),
    ));
    tokio::spawn(live::run(network.clone(), input_receiver));

    let (config, webtransport) = webtransport_config(webtransport_port)?;
    let (webtransport_sender, webtransport) = watch::channel(webtransport);
    let endpoint = Arc::new(Endpoint::server(config)?);

    let reload_endpoint = endpoint.clone();
    let reload_inputs = inputs.clone();
    tokio::spawn(async move {
        loop {
            let target = next_reload_at();
            loop {
                let now = Utc::now().with_timezone(&Helsinki);
                match (target - now).to_std() {
                    Ok(wait) if !wait.is_zero() => tokio::time::sleep(wait).await,
                    _ => break,
                }
            }
            let rotated =
                rotate_certificate(&reload_endpoint, &webtransport_sender, webtransport_port);
            if let Err(error) = rotated {
                eprintln!("certificate: {error}");
            }
            while let Err(error) = reload_network(&client, &network_sender, &reload_inputs).await {
                eprintln!("reload: {error}, retrying in {RELOAD_RETRY:?}");
                tokio::time::sleep(RELOAD_RETRY).await;
            }
            tokio::spawn(trains::load_snapshot(client.clone(), reload_inputs.clone()));
        }
    });
    let wt_network = network.clone();
    let client_limit = Arc::new(Semaphore::new(MAX_CLIENTS));
    tokio::spawn(async move {
        loop {
            let incoming = endpoint.accept().await;
            let Ok(permit) = client_limit.clone().try_acquire_owned() else {
                eprintln!("client: max concurrent connections reached");
                continue;
            };
            let inputs = inputs.clone();
            let wt_network = wt_network.clone();
            tokio::spawn(async move {
                let _permit = permit;
                if let Err(error) = serve_client(incoming, inputs, wt_network).await {
                    eprintln!("client: {error}");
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
    eprintln!("http on 127.0.0.1:{port}, webtransport on udp {webtransport_port}");
    axum::serve(listener, router).await?;

    Ok(())
}
