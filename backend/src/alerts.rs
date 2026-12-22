use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use chrono::{DateTime, Datelike, NaiveDate, NaiveTime, TimeDelta, TimeZone, Utc};
use chrono_tz::Europe::Helsinki;
use opentelemetry::KeyValue;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::feed_health::{FeedHealth, FeedKind};
use crate::live::Input;
use crate::metrics::METRICS;
use crate::realtime::{FeedMessage, TripDescriptor, poll_backoff};
use crate::timetable::{StopIndex, Timetable, TripIndex};
use crate::trains::{parse_time, station_code};
use crate::{MAX_FEED_RESPONSE_BYTES, read_bounded_bytes};

static NEXT_ALERTS_GENERATION: AtomicU64 = AtomicU64::new(1);

pub const EVERY: Duration = Duration::from_secs(60);
const TRAIN_NOTICES_TIMEOUT: Duration = Duration::from_secs(15);
const TRAIN_NOTICES_URL: &str = "https://rata.digitraffic.fi/api/v1/passenger-information/active";
const WEEK_DAYS: [&str; 7] = [
    "MONDAY",
    "TUESDAY",
    "WEDNESDAY",
    "THURSDAY",
    "FRIDAY",
    "SATURDAY",
    "SUNDAY",
];
pub const FEEDS: &[(&str, &str)] = &[
    (
        "hsl",
        "https://realtime.hsl.fi/realtime/service-alerts/v2/hsl",
    ),
    ("foli", "https://data.foli.fi/gtfs-rt/reittiopas"),
];

pub const WALTTI_FEEDS: &[(&str, &str)] = &[
    (
        "tampere",
        "https://data.waltti.fi/tampere/api/gtfsrealtime/v1.0/feed/servicealert",
    ),
    (
        "oulu",
        "https://data.waltti.fi/oulu/api/gtfsrealtime/v1.0/feed/servicealert",
    ),
    (
        "linkki",
        "https://data.waltti.fi/jyvaskyla/api/gtfsrealtime/v1.0/feed/servicealert",
    ),
    (
        "lahti",
        "https://data.waltti.fi/lahti/api/gtfsrealtime/v1.0/feed/servicealert",
    ),
    (
        "joensuu",
        "https://data.waltti.fi/joensuu/api/gtfsrealtime/v1.0/feed/servicealert",
    ),
];

const LANGUAGES: [&str; 3] = ["en", "fi", ""];

#[derive(Clone, PartialEq, prost::Message)]
pub struct GtfsAlert {
    #[prost(message, repeated, tag = "1")]
    active_period: Vec<TimeRange>,
    #[prost(message, repeated, tag = "5")]
    informed_entity: Vec<EntitySelector>,
    #[prost(message, optional, tag = "8")]
    url: Option<TranslatedString>,
    #[prost(message, optional, tag = "10")]
    header_text: Option<TranslatedString>,
    #[prost(message, optional, tag = "11")]
    description_text: Option<TranslatedString>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct TimeRange {
    #[prost(uint64, optional, tag = "1")]
    start: Option<u64>,
    #[prost(uint64, optional, tag = "2")]
    end: Option<u64>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct EntitySelector {
    #[prost(string, optional, tag = "1")]
    agency_id: Option<String>,
    #[prost(string, optional, tag = "2")]
    route_id: Option<String>,
    #[prost(int32, optional, tag = "3")]
    route_type: Option<i32>,
    #[prost(message, optional, tag = "4")]
    trip: Option<TripDescriptor>,
    #[prost(string, optional, tag = "5")]
    stop_id: Option<String>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct TranslatedString {
    #[prost(message, repeated, tag = "1")]
    translation: Vec<Translation>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct Translation {
    #[prost(string, optional, tag = "1")]
    text: Option<String>,
    #[prost(string, optional, tag = "2")]
    language: Option<String>,
}

#[derive(PartialEq)]
pub struct FeedAlert {
    id: String,
    title: String,
    text: Option<String>,
    url: Option<String>,
    periods: Vec<(i64, Option<i64>)>,
    is_everything: bool,
    route_ids: Vec<String>,
    stop_ids: Vec<String>,
    trips: Vec<TripDescriptor>,
    stations: Vec<String>,
    train: Option<(String, u32)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Notice {
    id: String,
    version: u32,
    start_validity: String,
    end_validity: String,
    train_number: Option<u32>,
    train_departure_date: Option<String>,
    #[serde(default)]
    stations: Vec<String>,
    video: Option<NoticeMessage>,
    audio: Option<NoticeMessage>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoticeMessage {
    text: Option<HashMap<String, String>>,
    delivery_rules: Option<DeliveryRules>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeliveryRules {
    start_date_time: Option<String>,
    end_date_time: Option<String>,
    start_time: Option<String>,
    end_time: Option<String>,
    #[serde(default)]
    week_days: Vec<String>,
}

pub async fn poll_train_notices(
    client: reqwest::Client,
    inputs: mpsc::UnboundedSender<Input>,
    health: Arc<FeedHealth>,
) {
    let mut failures = 0u32;
    loop {
        if inputs.is_closed() {
            return;
        }
        let started_at = Instant::now();
        let result = fetch_train_notices(&client).await;
        let outcome = if result.is_ok() { "updated" } else { "error" };
        METRICS.feed_poll_duration.record(
            started_at.elapsed().as_secs_f64(),
            &[
                KeyValue::new("url.full", TRAIN_NOTICES_URL),
                KeyValue::new("outcome", outcome),
            ],
        );
        let wait = match result {
            Ok(notices) => {
                failures = 0;
                let now = Utc::now();
                METRICS.feed_last_received_at.record(
                    now.timestamp(),
                    &[KeyValue::new("feed", "digitraffic-train-notices")],
                );
                health.report_poll_ok("digitraffic", FeedKind::Alerts, now.timestamp());
                if inputs
                    .send(Input::Alerts {
                        city: "digitraffic",
                        alerts: train_notices(notices, now),
                    })
                    .is_err()
                {
                    return;
                }
                EVERY
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                let backoff = poll_backoff(EVERY, failures);
                health.report_poll_error(
                    "digitraffic",
                    FeedKind::Alerts,
                    failures,
                    backoff,
                    Utc::now().timestamp(),
                );
                tracing::warn!(url = TRAIN_NOTICES_URL, %error, retry_in = ?backoff, "train notices fetch failed");
                backoff
            }
        };
        tokio::time::sleep(wait).await;
    }
}

async fn fetch_train_notices(client: &reqwest::Client) -> anyhow::Result<Vec<Notice>> {
    let response = client
        .get(TRAIN_NOTICES_URL)
        .timeout(TRAIN_NOTICES_TIMEOUT)
        .send()
        .await?
        .error_for_status()?;
    let bytes = read_bounded_bytes(response, MAX_FEED_RESPONSE_BYTES).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn train_notices(notices: Vec<Notice>, now: DateTime<Utc>) -> Vec<FeedAlert> {
    let today = now.with_timezone(&Helsinki).date_naive();
    notices
        .into_iter()
        .filter_map(|notice| {
            let title = [&notice.video, &notice.audio]
                .into_iter()
                .flatten()
                .filter_map(|message| message.text.as_ref())
                .flat_map(|text| ["en", "fi", "sv"].map(|language| text.get(language)))
                .flatten()
                .map(|text| text.trim())
                .find(|text| !text.is_empty())?
                .to_string();
            let periods = shown_periods(&notice, today)?;
            Some(FeedAlert {
                id: format!("digitraffic:{}:{}", notice.id, notice.version),
                title,
                text: None,
                url: None,
                periods,
                is_everything: false,
                route_ids: Vec::new(),
                stop_ids: Vec::new(),
                trips: Vec::new(),
                stations: notice.stations,
                train: notice.train_departure_date.zip(notice.train_number),
            })
        })
        .collect()
}

fn helsinki_local_timestamp(day: NaiveDate, time: NaiveTime) -> Option<i64> {
    let naive = day.and_time(time);
    if let Some(dt) = Helsinki.from_local_datetime(&naive).earliest() {
        return Some(dt.timestamp());
    }
    // During spring-forward DST gap (e.g. 03:00-03:59), snap forward to the next valid local instant.
    let shifted = naive + TimeDelta::hours(1);
    Helsinki
        .from_local_datetime(&shifted)
        .earliest()
        .map(|dt| dt.timestamp())
}

fn shown_periods(notice: &Notice, today: NaiveDate) -> Option<Vec<(i64, Option<i64>)>> {
    let rules = [&notice.video, &notice.audio]
        .into_iter()
        .flatten()
        .filter_map(|message| message.delivery_rules.as_ref())
        .find(|rules| {
            rules.start_date_time.is_some()
                || (rules.start_time.is_some() && rules.end_time.is_some())
        });
    let Some(rules) = rules else {
        let start = parse_time(&notice.start_validity)?;
        let end = parse_time(&notice.end_validity)?;
        return Some(vec![(start, Some(end))]);
    };
    let start = rules
        .start_date_time
        .as_deref()
        .and_then(parse_time)
        .or_else(|| parse_time(&notice.start_validity))?;
    let end = rules
        .end_date_time
        .as_deref()
        .and_then(parse_time)
        .or_else(|| parse_time(&notice.end_validity))?;
    let clock = |text: &Option<String>| {
        let s = text.as_deref()?;
        NaiveTime::parse_from_str(s, "%H:%M")
            .or_else(|_| NaiveTime::parse_from_str(s, "%H:%M:%S"))
            .ok()
    };
    let (Some(from), Some(to)) = (clock(&rules.start_time), clock(&rules.end_time)) else {
        return Some(vec![(start, Some(end))]);
    };
    let periods: Vec<(i64, Option<i64>)> = (-1..=1)
        .filter_map(|offset| {
            let day = today.checked_add_signed(TimeDelta::days(offset))?;
            let week_day = WEEK_DAYS[day.weekday().num_days_from_monday() as usize];
            if !rules.week_days.is_empty() && !rules.week_days.iter().any(|name| name == week_day) {
                return None;
            }
            let open = helsinki_local_timestamp(day, from)?;
            let close_day = if to <= from { day.succ_opt()? } else { day };
            let close = helsinki_local_timestamp(close_day, to)?;
            let (open, close) = (open.max(start), close.min(end));
            (open < close).then_some((open, Some(close)))
        })
        .collect();
    (!periods.is_empty()).then_some(periods)
}

fn sanitize_url(url: String) -> Option<String> {
    let trimmed = url.trim();
    let lower = trimmed.get(..8).unwrap_or(trimmed).to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        Some(trimmed.to_string())
    } else {
        None
    }
}

pub fn to_input(city: &'static str, feed: FeedMessage) -> Input {
    let alerts = feed
        .entity
        .into_iter()
        .filter_map(|entity| {
            let alert = entity.alert?;
            let title = pick(alert.header_text.as_ref())?;
            let text = pick(alert.description_text.as_ref()).filter(|text| *text != title);
            let mut route_ids = Vec::new();
            let mut stop_ids = Vec::new();
            let mut trips = Vec::new();
            let mut is_everything = false;
            for selector in alert.informed_entity {
                let has_trip = selector.trip.is_some();
                if let Some(route_id) = &selector.route_id {
                    route_ids.push(format!("{city}:{route_id}"));
                }
                if let Some(stop_id) = &selector.stop_id {
                    stop_ids.push(format!("{city}:{stop_id}"));
                }
                if let Some(trip) = selector.trip {
                    trips.push(trip);
                }
                if selector.route_id.is_none()
                    && selector.stop_id.is_none()
                    && !has_trip
                    && (selector.agency_id.is_some() || selector.route_type.is_some())
                {
                    is_everything = true;
                }
            }
            let url = pick(alert.url.as_ref()).and_then(sanitize_url);
            let periods: Vec<(i64, Option<i64>)> = alert
                .active_period
                .iter()
                .map(|period| {
                    (
                        period
                            .start
                            .map_or(0, |start| i64::try_from(start).unwrap_or(i64::MAX)),
                        period
                            .end
                            .filter(|&end| end > 0)
                            .map(|end| i64::try_from(end).unwrap_or(i64::MAX)),
                    )
                })
                .collect();
            let mut hasher = DefaultHasher::new();
            (
                &title,
                &text,
                &url,
                &periods,
                is_everything,
                &route_ids,
                &stop_ids,
                trips.len(),
            )
                .hash(&mut hasher);
            Some(FeedAlert {
                id: format!("{city}:{:016x}", hasher.finish()),
                title,
                text,
                url,
                periods,
                is_everything,
                route_ids,
                stop_ids,
                trips,
                stations: Vec::new(),
                train: None,
            })
        })
        .collect();
    Input::Alerts { city, alerts }
}

fn pick(text: Option<&TranslatedString>) -> Option<String> {
    let translations: Vec<(&str, &str)> = text?
        .translation
        .iter()
        .filter_map(|translation| {
            let text = translation.text.as_deref()?.trim();
            let language = translation.language.as_deref().unwrap_or("");
            (!text.is_empty()).then_some((language, text))
        })
        .collect();
    LANGUAGES
        .iter()
        .find_map(|wanted| translations.iter().find(|(language, _)| language == wanted))
        .or(translations.first())
        .map(|(_, text)| text.to_string())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AlertPayload {
    id: String,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListedAlert<'a> {
    #[serde(flatten)]
    payload: &'a AlertPayload,
    bounds: [f64; 4],
}

struct Alert {
    payload: AlertPayload,
    periods: Vec<(i64, Option<i64>)>,
    bounds: [f64; 4],
    is_citywide: bool,
    is_active: bool,
    route_ids: HashSet<String>,
    stops: HashSet<StopIndex>,
    trips: HashSet<TripIndex>,
}

fn bounds_of(positions: impl Iterator<Item = [f64; 2]>) -> Option<[f64; 4]> {
    positions.fold(None, |bounds, [lon, lat]| {
        let [west, south, east, north] = bounds.unwrap_or([lon, lat, lon, lat]);
        Some([west.min(lon), south.min(lat), east.max(lon), north.max(lat)])
    })
}

fn is_active_at(periods: &[(i64, Option<i64>)], now: i64) -> bool {
    periods.is_empty()
        || periods
            .iter()
            .any(|&(start, end)| start <= now && end.is_none_or(|end| now < end))
}

pub struct Alerts {
    pub generation: u64,
    list: Vec<Alert>,
    pub line: String,
}

impl Default for Alerts {
    fn default() -> Self {
        Alerts::from_list(Vec::new())
    }
}

impl Alerts {
    pub fn new(
        feeds: &BTreeMap<&'static str, Vec<FeedAlert>>,
        timetable: &Timetable,
        now: i64,
    ) -> Alerts {
        let known_route_ids = timetable.route_ids();
        let mut stations: HashMap<&str, Vec<(StopIndex, [f64; 2])>> = HashMap::new();
        for stop in timetable
            .stops
            .iter()
            .filter(|stop| stop.id.starts_with("digitraffic:"))
        {
            if let Some(index) = timetable.stop_index(&stop.id) {
                stations
                    .entry(station_code(&stop.id))
                    .or_default()
                    .push((index, [stop.lon, stop.lat]));
            }
        }
        let mut list = Vec::new();
        for (city, alerts) in feeds {
            let prefix = format!("{city}:");
            let city_route_count = known_route_ids
                .iter()
                .filter(|id| id.starts_with(&prefix))
                .count();
            let city_bounds = bounds_of(timetable.city_stop_positions(&prefix));
            let Some(city_bounds) = city_bounds else {
                continue;
            };
            for alert in alerts {
                let mut trips = HashSet::new();
                if let Some((date, number)) = &alert.train {
                    match timetable.find_train(date, *number) {
                        Some(trip) => {
                            trips.insert(trip);
                        }
                        None => continue,
                    }
                }
                for descriptor in &alert.trips {
                    if let Some(trip) = timetable.find(city, descriptor, now) {
                        trips.insert(trip);
                    }
                }
                let station_stops: Vec<(StopIndex, [f64; 2])> = alert
                    .stations
                    .iter()
                    .filter_map(|code| stations.get(code.as_str()))
                    .flatten()
                    .copied()
                    .collect();
                let direct_stops: Vec<(StopIndex, [f64; 2])> = alert
                    .stop_ids
                    .iter()
                    .filter_map(|id| {
                        let idx = timetable.stop_index(id)?;
                        Some((idx, timetable.stop_position(idx)))
                    })
                    .collect();
                let route_ids: HashSet<String> = alert
                    .route_ids
                    .iter()
                    .filter(|id| known_route_ids.contains(id.as_str()))
                    .cloned()
                    .collect();
                let has_explicit_target = !alert.route_ids.is_empty()
                    || !alert.stop_ids.is_empty()
                    || !alert.stations.is_empty()
                    || !alert.trips.is_empty()
                    || alert.train.is_some();
                let has_matched_target = !trips.is_empty()
                    || !route_ids.is_empty()
                    || !station_stops.is_empty()
                    || !direct_stops.is_empty();
                if !alert.is_everything && has_explicit_target && !has_matched_target {
                    continue;
                }
                let is_citywide = alert.is_everything
                    || (city_route_count > 1 && route_ids.len() == city_route_count);
                let stop_bounds = if is_citywide || !route_ids.is_empty() {
                    None
                } else {
                    bounds_of(
                        station_stops
                            .iter()
                            .chain(direct_stops.iter())
                            .map(|&(_, position)| position),
                    )
                };
                list.push(Alert {
                    payload: AlertPayload {
                        id: alert.id.clone(),
                        title: alert.title.clone(),
                        text: alert.text.clone(),
                        url: alert.url.clone(),
                    },
                    periods: alert.periods.clone(),
                    bounds: stop_bounds.unwrap_or(city_bounds),
                    is_citywide,
                    is_active: is_active_at(&alert.periods, now),
                    route_ids,
                    stops: direct_stops
                        .iter()
                        .chain(station_stops.iter())
                        .map(|&(index, _)| index)
                        .collect(),
                    trips,
                });
            }
        }
        Alerts::from_list(list)
    }

    fn from_list(list: Vec<Alert>) -> Alerts {
        let listed: Vec<ListedAlert> = list
            .iter()
            .filter(|alert| alert.is_active && alert.trips.is_empty())
            .map(|alert| ListedAlert {
                payload: &alert.payload,
                bounds: alert.bounds,
            })
            .collect();
        let line = format!(
            "{{\"alerts\":{}}}\n",
            serde_json::to_string(&listed).unwrap()
        );
        Alerts {
            generation: NEXT_ALERTS_GENERATION.fetch_add(1, Ordering::Relaxed),
            list,
            line,
        }
    }

    pub fn is_outdated(&self, now: i64) -> bool {
        self.list
            .iter()
            .any(|alert| is_active_at(&alert.periods, now) != alert.is_active)
    }

    pub fn matching(
        &self,
        trip: Option<TripIndex>,
        route_id: Option<&str>,
        stops: &[StopIndex],
    ) -> Vec<AlertPayload> {
        let mut seen = HashSet::new();
        self.list
            .iter()
            .filter(|alert| alert.is_active && !alert.is_citywide)
            .filter(|alert| {
                if !alert.trips.is_empty() {
                    return trip.is_some_and(|t| alert.trips.contains(&t));
                }
                route_id.is_some_and(|id| alert.route_ids.contains(id))
                    || stops.iter().any(|stop| alert.stops.contains(stop))
            })
            .filter(|alert| seen.insert((&alert.payload.title, alert.payload.text.as_deref())))
            .map(|alert| alert.payload.clone())
            .collect()
    }

    pub fn has_trip_alert(&self, trip: TripIndex) -> bool {
        self.list
            .iter()
            .any(|alert| alert.is_active && alert.trips.contains(&trip))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shows_station_notices_only_in_their_nightly_window() {
        let notices: Vec<Notice> = serde_json::from_str(
            r#"[{
                "id": "MVM1",
                "version": 1,
                "startValidity": "2026-12-12T22:00:00Z",
                "endValidity": "2026-12-18T21:59:00Z",
                "stations": ["HKI"],
                "video": {
                    "text": { "fi": "Ratatöitä", "en": "Track works" },
                    "deliveryRules": {
                        "startDateTime": "2026-12-12T22:00:00Z",
                        "endDateTime": "2026-12-18T21:59:00Z",
                        "startTime": "0:25",
                        "endTime": "4:10",
                        "weekDays": ["MONDAY", "TUESDAY", "WEDNESDAY", "SATURDAY"]
                    }
                }
            }]"#,
        )
        .unwrap();
        let now = DateTime::parse_from_rfc3339("2026-12-16T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let alerts = train_notices(notices, now);
        let at = |text: &str| parse_time(text).unwrap();
        assert_eq!(alerts[0].title, "Track works");
        assert_eq!(
            alerts[0].periods,
            vec![
                (at("2026-12-14T22:25:00Z"), Some(at("2026-12-15T02:10:00Z"))),
                (at("2026-12-15T22:25:00Z"), Some(at("2026-12-16T02:10:00Z"))),
            ]
        );
    }

    #[test]
    fn ends_night_windows_on_local_time_when_clocks_go_back() {
        let notices: Vec<Notice> = serde_json::from_str(
            r#"[{
                "id": "MVM2",
                "version": 1,
                "startValidity": "2026-10-20T00:00:00Z",
                "endValidity": "2026-10-30T00:00:00Z",
                "stations": ["HKI"],
                "video": {
                    "text": { "en": "Track works" },
                    "deliveryRules": {
                        "startDateTime": "2026-10-20T00:00:00Z",
                        "endDateTime": "2026-10-30T00:00:00Z",
                        "startTime": "23:00",
                        "endTime": "5:00",
                        "weekDays": ["SATURDAY"]
                    }
                }
            }]"#,
        )
        .unwrap();
        let now = DateTime::parse_from_rfc3339("2026-10-24T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let alerts = train_notices(notices, now);
        let at = |text: &str| parse_time(text).unwrap();
        assert_eq!(
            alerts[0].periods,
            vec![(at("2026-10-24T20:00:00Z"), Some(at("2026-10-25T03:00:00Z")))]
        );
    }

    #[test]
    fn sanitizes_alert_urls_to_http_and_https_only() {
        assert_eq!(
            sanitize_url("https://hsl.fi/alert".into()),
            Some("https://hsl.fi/alert".into())
        );
        assert_eq!(
            sanitize_url("HTTP://example.com/a".into()),
            Some("HTTP://example.com/a".into())
        );
        assert_eq!(sanitize_url("javascript:alert(1)".into()), None);
        assert_eq!(sanitize_url("data:text/html,<script>".into()), None);
        assert_eq!(sanitize_url("".into()), None);
    }

    #[test]
    fn handles_spring_forward_dst_gap_without_dropping_notice() {
        // 2026-03-29 in Helsinki skips 03:00..04:00 (clocks jump 03:00 -> 04:00 EEST).
        let day = NaiveDate::from_ymd_opt(2026, 3, 29).unwrap();
        let time = NaiveTime::from_hms_opt(3, 30, 0).unwrap();
        assert!(helsinki_local_timestamp(day, time).is_some());
    }

    #[test]
    fn u64_max_active_period_end_does_not_wrap_negative() {
        let feed = FeedMessage {
            header: None,
            entity: vec![crate::realtime::FeedEntity {
                id: Some("a1".into()),
                alert: Some(GtfsAlert {
                    active_period: vec![TimeRange {
                        start: Some(1_700_000_000),
                        end: Some(u64::MAX),
                    }],
                    informed_entity: vec![EntitySelector {
                        agency_id: Some("HSL".into()),
                        ..Default::default()
                    }],
                    url: None,
                    header_text: Some(TranslatedString {
                        translation: vec![Translation {
                            text: Some("Service disruption".into()),
                            language: Some("en".into()),
                        }],
                    }),
                    description_text: None,
                }),
                ..Default::default()
            }],
        };
        let Input::Alerts { alerts, .. } = to_input("hsl", feed) else {
            panic!("expected Alerts");
        };
        assert_eq!(alerts.len(), 1);
        assert!(is_active_at(&alerts[0].periods, 1_800_000_000));
    }

    #[test]
    fn delivery_rules_without_start_date_time_still_use_time_window() {
        let notices: Vec<Notice> = serde_json::from_str(
            r#"[{
                "id": "MVM3",
                "version": 1,
                "startValidity": "2026-12-12T00:00:00Z",
                "endValidity": "2026-12-20T00:00:00Z",
                "stations": ["HKI"],
                "video": {
                    "text": { "en": "Night work" },
                    "deliveryRules": {
                        "startTime": "01:00:00",
                        "endTime": "03:00:00"
                    }
                }
            }]"#,
        )
        .unwrap();
        let now = DateTime::parse_from_rfc3339("2026-12-16T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let alerts = train_notices(notices, now);
        assert_eq!(alerts.len(), 1);
        assert!(!is_active_at(&alerts[0].periods, now.timestamp()));
    }

    #[test]
    fn unmatched_station_notice_is_dropped_instead_of_becoming_nationwide() {
        let mut tt = Timetable::default();
        tt.insert_test_stop(crate::gtfs::Stop {
            id: "digitraffic:HKI_1".into(),
            name: "Helsinki".into(),
            code: "HKI".into(),
            lon: 24.94,
            lat: 60.17,
            place: "digitraffic:HKI_1".into(),
            platform: Some("1".into()),
            mode: crate::timetable::Mode::Train,
            is_detached: false,
            heading: None,
            parent: None,
        });
        let mut feeds = BTreeMap::new();
        feeds.insert(
            "digitraffic",
            vec![
                FeedAlert {
                    id: "digitraffic:ghost:1".into(),
                    title: "Freight siding closed".into(),
                    text: None,
                    url: None,
                    periods: vec![(0, None)],
                    is_everything: false,
                    route_ids: Vec::new(),
                    stop_ids: Vec::new(),
                    trips: Vec::new(),
                    stations: vec!["UNKNOWN_FREIGHT".into()],
                    train: None,
                },
                FeedAlert {
                    id: "digitraffic:hki:1".into(),
                    title: "Helsinki escalators out".into(),
                    text: None,
                    url: None,
                    periods: vec![(0, None)],
                    is_everything: false,
                    route_ids: Vec::new(),
                    stop_ids: Vec::new(),
                    trips: Vec::new(),
                    stations: vec!["HKI".into()],
                    train: None,
                },
            ],
        );
        let built = Alerts::new(&feeds, &tt, 1_700_000_000);
        assert_eq!(built.list.len(), 1);
        assert_eq!(built.list[0].payload.id, "digitraffic:hki:1");
    }

    #[test]
    fn unmatched_route_alert_is_dropped_instead_of_becoming_citywide() {
        let mut tt = Timetable::default();
        tt.insert_test_stop(crate::gtfs::Stop {
            id: "oulu:1".into(),
            name: "Torinranta".into(),
            code: "1".into(),
            lon: 25.47,
            lat: 65.01,
            place: "oulu:1".into(),
            platform: None,
            mode: crate::timetable::Mode::Bus,
            is_detached: false,
            heading: None,
            parent: None,
        });
        let mut feeds = BTreeMap::new();
        feeds.insert(
            "oulu",
            vec![FeedAlert {
                id: "oulu:inactive".into(),
                title: "Summer line closed".into(),
                text: None,
                url: None,
                periods: vec![(0, None)],
                is_everything: false,
                route_ids: vec!["oulu:999".into()],
                stop_ids: Vec::new(),
                trips: Vec::new(),
                stations: Vec::new(),
                train: None,
            }],
        );
        let built = Alerts::new(&feeds, &tt, 1_700_000_000);
        assert!(built.list.is_empty());
    }
}
