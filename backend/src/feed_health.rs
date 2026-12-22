use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::sync::watch;

use crate::realtime::MqttFreshness;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FeedKind {
    Vehicles,
    TripUpdates,
    Alerts,
}

impl FeedKind {
    fn key(self) -> &'static str {
        match self {
            Self::Vehicles => "vehicles",
            Self::TripUpdates => "tripUpdates",
            Self::Alerts => "alerts",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FeedState {
    Ok,
    Idle,
    Checking,
    Fallback,
    Down,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FeedTransport {
    Mqtt,
    Http,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedEntry {
    pub id: String,
    pub city: String,
    pub label: String,
    pub kind: FeedKind,
    pub transport: FeedTransport,
    pub state: FeedState,
    pub since: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<[f64; 4]>,
}

#[derive(Serialize)]
struct FeedsMessage<'a> {
    feeds: &'a [FeedEntry],
}

pub const WALTTI_CITIES: [&str; 5] = ["tampere", "oulu", "linkki", "lahti", "joensuu"];
pub const MQTT_ONLY_CITIES: [&str; 12] = [
    "kuopio",
    "pori",
    "vaasa",
    "lappeenranta",
    "hameenlinna",
    "mikkeli",
    "kouvola",
    "kotka",
    "rovaniemi",
    "salo",
    "kajaani",
    "rauma",
];
const DIGITRANSIT_SILENT_SECONDS: i64 = 45;
const MQTT_CITY_ACTIVE_SECONDS: i64 = 90;

pub fn city_label(city: &str) -> &str {
    match city {
        "hsl" => "Helsinki",
        "digitraffic" => "Trains",
        "foli" => "Turku",
        "tampere" => "Tampere",
        "oulu" => "Oulu",
        "linkki" => "Jyväskylä",
        "lahti" => "Lahti",
        "joensuu" => "Joensuu",
        "kuopio" => "Kuopio",
        "lappeenranta" => "Lappeenranta",
        "hameenlinna" => "Hämeenlinna",
        "vaasa" => "Vaasa",
        "mikkeli" => "Mikkeli",
        "pori" => "Pori",
        "kouvola" => "Kouvola",
        "kotka" => "Kotka",
        "rovaniemi" => "Rovaniemi",
        "salo" => "Salo",
        "kajaani" => "Kajaani",
        "rauma" => "Rauma",
        other => other,
    }
}

struct Inner {
    entries: Vec<FeedEntry>,
    index: HashMap<String, usize>,
    fallback_cities: HashSet<&'static str>,
    mqtt_only_indices: Vec<(&'static str, usize)>,
    digitransit_last_msg_at: i64,
    digitransit_disconnect_next_at: Option<i64>,
    is_digitransit_down: bool,
}

pub struct FeedHealth {
    inner: Mutex<Inner>,
    mqtt: Arc<MqttFreshness>,
    tx: watch::Sender<Arc<str>>,
}

impl FeedHealth {
    pub fn new(
        city_bounds: &HashMap<String, [f64; 4]>,
        mqtt: Arc<MqttFreshness>,
        has_waltti: bool,
        now: i64,
    ) -> Self {
        let mut fallback_cities = HashSet::new();
        if has_waltti {
            for city in WALTTI_CITIES {
                fallback_cities.insert(city);
            }
        }
        let mut entries = Vec::new();
        let mut add = |city: &str,
                       kind: FeedKind,
                       transport: FeedTransport,
                       state: FeedState,
                       bounds: Option<[f64; 4]>| {
            let idx = entries.len();
            entries.push(FeedEntry {
                id: feed_id(city, kind),
                city: city.to_string(),
                label: city_label(city).to_string(),
                kind,
                transport,
                state,
                since: now,
                next_at: None,
                bounds,
            });
            idx
        };

        let bounds_of = |city: &str| city_bounds.get(city).copied();

        add("hsl", FeedKind::Vehicles, FeedTransport::Mqtt, FeedState::Ok, bounds_of("hsl"));
        add("hsl", FeedKind::TripUpdates, FeedTransport::Mqtt, FeedState::Ok, bounds_of("hsl"));
        add("hsl", FeedKind::Alerts, FeedTransport::Http, FeedState::Ok, bounds_of("hsl"));

        add("digitraffic", FeedKind::Vehicles, FeedTransport::Mqtt, FeedState::Ok, None);
        add("digitraffic", FeedKind::Alerts, FeedTransport::Http, FeedState::Ok, None);

        add("foli", FeedKind::Vehicles, FeedTransport::Http, FeedState::Ok, bounds_of("foli"));
        add("foli", FeedKind::Alerts, FeedTransport::Http, FeedState::Ok, bounds_of("foli"));

        let mut mqtt_only_indices = Vec::new();
        if has_waltti {
            add("tampere", FeedKind::Vehicles, FeedTransport::Http, FeedState::Idle, bounds_of("tampere"));
        } else {
            let idx = add("tampere", FeedKind::Vehicles, FeedTransport::Mqtt, FeedState::Idle, bounds_of("tampere"));
            mqtt_only_indices.push(("tampere", idx));
        }
        add("tampere", FeedKind::TripUpdates, FeedTransport::Http, FeedState::Ok, bounds_of("tampere"));
        if has_waltti {
            add("tampere", FeedKind::Alerts, FeedTransport::Http, FeedState::Ok, bounds_of("tampere"));
            for city in ["oulu", "linkki", "lahti", "joensuu"] {
                add(city, FeedKind::Vehicles, FeedTransport::Http, FeedState::Idle, bounds_of(city));
                add(city, FeedKind::TripUpdates, FeedTransport::Http, FeedState::Ok, bounds_of(city));
                add(city, FeedKind::Alerts, FeedTransport::Http, FeedState::Ok, bounds_of(city));
            }
        } else {
            for city in ["oulu", "linkki", "lahti", "joensuu"] {
                let idx = add(city, FeedKind::Vehicles, FeedTransport::Mqtt, FeedState::Idle, bounds_of(city));
                mqtt_only_indices.push((city, idx));
            }
        }

        for city in MQTT_ONLY_CITIES {
            let idx = add(city, FeedKind::Vehicles, FeedTransport::Mqtt, FeedState::Idle, bounds_of(city));
            mqtt_only_indices.push((city, idx));
        }

        let index = entries
            .iter()
            .enumerate()
            .map(|(i, entry)| (entry.id.clone(), i))
            .collect();
        let line = serialize_line(&entries);
        let (tx, _) = watch::channel(line);
        Self {
            inner: Mutex::new(Inner {
                entries,
                index,
                fallback_cities,
                mqtt_only_indices,
                digitransit_last_msg_at: 0,
                digitransit_disconnect_next_at: None,
                is_digitransit_down: false,
            }),
            mqtt,
            tx,
        }
    }

    pub fn subscribe(&self) -> watch::Receiver<Arc<str>> {
        self.tx.subscribe()
    }

    pub fn update_bounds(&self, city_bounds: &HashMap<String, [f64; 4]>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut is_changed = false;
        for entry in &mut inner.entries {
            if entry.city == "digitraffic" {
                continue;
            }
            let next_bounds = city_bounds.get(&entry.city).copied();
            if entry.bounds != next_bounds {
                entry.bounds = next_bounds;
                is_changed = true;
            }
        }
        if is_changed {
            let line = serialize_line(&inner.entries);
            self.tx.send_replace(line);
        }
    }

    pub fn set(
        &self,
        city: &str,
        kind: FeedKind,
        state: FeedState,
        next_at: Option<i64>,
        now: i64,
    ) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let key = feed_id(city, kind);
        let Some(&idx) = inner.index.get(&key) else {
            return;
        };
        let mut is_changed = set_entry(&mut inner.entries[idx], state, next_at, now);
        if kind == FeedKind::Vehicles && inner.fallback_cities.contains(city) {
            is_changed |= sync_mqtt_only_cities(&mut inner, &self.mqtt, now);
        }
        if is_changed {
            let line = serialize_line(&inner.entries);
            self.tx.send_replace(line);
        }
    }

    pub fn is_digitransit_down(&self) -> bool {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.is_digitransit_down
    }

    pub fn report_poll_ok(&self, city: &str, kind: FeedKind, now: i64) {
        self.set(city, kind, FeedState::Ok, None, now);
    }

    pub fn report_poll_error(
        &self,
        city: &str,
        kind: FeedKind,
        failures: u32,
        backoff: Duration,
        now: i64,
    ) {
        if failures >= 2 {
            let wait = i64::try_from(backoff.as_secs().max(1)).unwrap_or(60);
            self.set(city, kind, FeedState::Down, Some(now + wait), now);
        }
    }

    pub fn report_mqtt_connected(&self, city: &str, kind: FeedKind, now: i64) {
        if city == "digitransit" && kind == FeedKind::Vehicles {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.digitransit_disconnect_next_at = None;
            if sync_mqtt_only_cities(&mut inner, &self.mqtt, now) {
                let line = serialize_line(&inner.entries);
                self.tx.send_replace(line);
            }
            return;
        }
        self.set(city, kind, FeedState::Ok, None, now);
    }

    pub fn report_mqtt_message(&self, city: &str, kind: FeedKind, now: i64) {
        if city != "digitransit" || kind != FeedKind::Vehicles {
            return;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.digitransit_last_msg_at = now;
        inner.digitransit_disconnect_next_at = None;
        if sync_mqtt_only_cities(&mut inner, &self.mqtt, now) {
            let line = serialize_line(&inner.entries);
            self.tx.send_replace(line);
        }
    }

    pub fn report_digitransit_silent(&self, now: i64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if sync_mqtt_only_cities(&mut inner, &self.mqtt, now) {
            let line = serialize_line(&inner.entries);
            self.tx.send_replace(line);
        }
    }

    pub fn report_mqtt_error(
        &self,
        city: &str,
        kind: FeedKind,
        failures: u32,
        wait_secs: u64,
        now: i64,
    ) {
        if failures < 2 {
            return;
        }
        let wait = i64::try_from(wait_secs.max(1)).unwrap_or(30);
        if city == "digitransit" && kind == FeedKind::Vehicles {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.digitransit_disconnect_next_at = Some(now + wait);
            if sync_mqtt_only_cities(&mut inner, &self.mqtt, now) {
                let line = serialize_line(&inner.entries);
                self.tx.send_replace(line);
            }
            return;
        }
        self.set(city, kind, FeedState::Down, Some(now + wait), now);
    }
}

fn set_entry(entry: &mut FeedEntry, state: FeedState, next_at: Option<i64>, now: i64) -> bool {
    if entry.state == state && entry.next_at == next_at {
        return false;
    }
    if entry.state != state {
        entry.state = state;
        entry.since = now;
    }
    entry.next_at = next_at;
    true
}

fn sync_mqtt_only_cities(inner: &mut Inner, mqtt: &MqttFreshness, now: i64) -> bool {
    let Inner {
        entries,
        fallback_cities,
        mqtt_only_indices,
        digitransit_last_msg_at,
        digitransit_disconnect_next_at,
        is_digitransit_down,
        ..
    } = inner;

    let is_silent = *digitransit_last_msg_at == 0
        || now - *digitransit_last_msg_at >= DIGITRANSIT_SILENT_SECONDS;
    let has_fallback_city = entries.iter().any(|entry| {
        entry.kind == FeedKind::Vehicles
            && fallback_cities.contains(entry.city.as_str())
            && entry.state == FeedState::Fallback
    });

    let is_silently_down = is_silent && has_fallback_city;
    *is_digitransit_down = digitransit_disconnect_next_at.is_some() || is_silently_down;

    let mut is_changed = false;
    for &(city, idx) in mqtt_only_indices.iter() {
        let (state, next_at) = if let Some(retry_at) = *digitransit_disconnect_next_at {
            (FeedState::Down, Some(retry_at))
        } else if is_silently_down {
            (FeedState::Down, None)
        } else {
            let (received_at, vehicle_time) = mqtt.snapshot(city);
            if vehicle_time > 0 && now - received_at <= MQTT_CITY_ACTIVE_SECONDS {
                (FeedState::Ok, None)
            } else {
                (FeedState::Idle, None)
            }
        };
        is_changed |= set_entry(&mut entries[idx], state, next_at, now);
    }
    is_changed
}

fn feed_id(city: &str, kind: FeedKind) -> String {
    format!("{city}:{}", kind.key())
}

fn serialize_line(entries: &[FeedEntry]) -> Arc<str> {
    let mut line = serde_json::to_string(&FeedsMessage { feeds: entries }).unwrap_or_default();
    line.push('\n');
    Arc::from(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_bounds() -> HashMap<String, [f64; 4]> {
        HashMap::from([
            ("hsl".to_string(), [24.2, 60.0, 25.5, 60.6]),
            ("oulu".to_string(), [25.0, 64.8, 26.0, 65.2]),
            ("kuopio".to_string(), [27.3, 62.7, 28.0, 63.1]),
            ("pori".to_string(), [21.5, 61.3, 22.1, 61.6]),
        ])
    }

    fn sample_mqtt(now: i64) -> Arc<MqttFreshness> {
        Arc::new(MqttFreshness::new(
            WALTTI_CITIES.into_iter().chain(MQTT_ONLY_CITIES),
            now,
        ))
    }

    #[test]
    fn poll_requires_two_failures_before_marking_down() {
        let health = FeedHealth::new(&sample_bounds(), sample_mqtt(1000), true, 1000);
        let mut rx = health.subscribe();

        health.report_poll_error("oulu", FeedKind::Alerts, 1, Duration::from_secs(60), 1010);
        assert!(!rx.has_changed().unwrap());

        health.report_poll_error("oulu", FeedKind::Alerts, 2, Duration::from_secs(60), 1070);
        assert!(rx.has_changed().unwrap());
        let line = rx.borrow_and_update().clone();
        assert!(line.contains("\"id\":\"oulu:alerts\""));
        assert!(line.contains("\"state\":\"down\""));
        assert!(line.contains("\"nextAt\":1130"));

        health.report_poll_ok("oulu", FeedKind::Alerts, 1135);
        assert!(rx.has_changed().unwrap());
    }

    #[test]
    fn suppresses_duplicate_state_broadcasts_and_preserves_since() {
        let health = FeedHealth::new(&sample_bounds(), sample_mqtt(1000), true, 1000);
        let mut rx = health.subscribe();

        health.set("oulu", FeedKind::Vehicles, FeedState::Checking, Some(1030), 1020);
        assert!(rx.has_changed().unwrap());
        let _ = rx.borrow_and_update();

        health.set("oulu", FeedKind::Vehicles, FeedState::Checking, Some(1030), 1025);
        assert!(!rx.has_changed().unwrap());

        health.set("oulu", FeedKind::Vehicles, FeedState::Checking, Some(1035), 1026);
        assert!(rx.has_changed().unwrap());
        let line = rx.borrow_and_update().clone();
        assert!(line.contains("\"since\":1020"));
        assert!(line.contains("\"nextAt\":1035"));
    }

    #[test]
    fn tracks_each_mqtt_only_city_individually_and_marks_down_on_silent_outage() {
        let mqtt = sample_mqtt(1000);
        let health = FeedHealth::new(&sample_bounds(), mqtt.clone(), true, 1000);
        assert!(!health.is_digitransit_down());
        assert!(health.subscribe().borrow().contains("\"id\":\"kuopio:vehicles\",\"city\":\"kuopio\",\"label\":\"Kuopio\",\"kind\":\"vehicles\",\"transport\":\"mqtt\",\"state\":\"idle\""));

        health.set("oulu", FeedKind::Vehicles, FeedState::Fallback, None, 1060);
        assert!(health.is_digitransit_down());
        let line = health.subscribe().borrow().clone();
        assert!(line.contains("\"id\":\"kuopio:vehicles\",\"city\":\"kuopio\",\"label\":\"Kuopio\",\"kind\":\"vehicles\",\"transport\":\"mqtt\",\"state\":\"down\""));
        assert!(line.contains("\"id\":\"pori:vehicles\",\"city\":\"pori\",\"label\":\"Pori\",\"kind\":\"vehicles\",\"transport\":\"mqtt\",\"state\":\"down\""));

        mqtt.record("kuopio", 1069, 1070);
        health.report_mqtt_message("digitransit", FeedKind::Vehicles, 1070);
        assert!(!health.is_digitransit_down());
        let line = health.subscribe().borrow().clone();
        assert!(line.contains("\"id\":\"kuopio:vehicles\",\"city\":\"kuopio\",\"label\":\"Kuopio\",\"kind\":\"vehicles\",\"transport\":\"mqtt\",\"state\":\"ok\""));
        assert!(line.contains("\"id\":\"pori:vehicles\",\"city\":\"pori\",\"label\":\"Pori\",\"kind\":\"vehicles\",\"transport\":\"mqtt\",\"state\":\"idle\""));
    }
}
