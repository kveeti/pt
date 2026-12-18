use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::time::Duration;

use chrono::{DateTime, Datelike, NaiveDate, NaiveTime, TimeDelta, TimeZone, Utc};
use chrono_tz::Europe::Helsinki;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::live::Input;
use crate::realtime::FeedMessage;
use crate::timetable::{StopIndex, Timetable, TripIndex};
use crate::trains::{parse_time, station_code};

pub const EVERY: Duration = Duration::from_secs(60);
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

pub async fn poll_train_notices(client: reqwest::Client, inputs: mpsc::UnboundedSender<Input>) {
    let mut interval = tokio::time::interval(EVERY);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        interval.tick().await;
        match fetch_train_notices(&client).await {
            Ok(notices) => {
                let _ = inputs.send(Input::Alerts {
                    city: "digitraffic",
                    alerts: train_notices(notices, Utc::now()),
                });
            }
            Err(error) => eprintln!("{TRAIN_NOTICES_URL}: {error}"),
        }
    }
}

async fn fetch_train_notices(client: &reqwest::Client) -> anyhow::Result<Vec<Notice>> {
    let bytes = client
        .get(TRAIN_NOTICES_URL)
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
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
                stations: notice.stations,
                train: notice.train_departure_date.zip(notice.train_number),
            })
        })
        .collect()
}

fn shown_periods(notice: &Notice, today: NaiveDate) -> Option<Vec<(i64, Option<i64>)>> {
    let rules = [&notice.video, &notice.audio]
        .into_iter()
        .flatten()
        .filter_map(|message| message.delivery_rules.as_ref())
        .find(|rules| rules.start_date_time.is_some());
    let Some(rules) = rules else {
        let start = parse_time(&notice.start_validity)?;
        let end = parse_time(&notice.end_validity)?;
        return Some(vec![(start, Some(end))]);
    };
    let start = parse_time(rules.start_date_time.as_deref()?)?;
    let end = parse_time(rules.end_date_time.as_deref()?)?;
    let clock = |text: &Option<String>| NaiveTime::parse_from_str(text.as_deref()?, "%H:%M").ok();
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
            let open = Helsinki.from_local_datetime(&day.and_time(from)).earliest()?.timestamp();
            let close_day = if to <= from { day.succ_opt()? } else { day };
            let close = Helsinki.from_local_datetime(&close_day.and_time(to)).earliest()?.timestamp();
            let (open, close) = (open.max(start), close.min(end));
            (open < close).then_some((open, Some(close)))
        })
        .collect();
    (!periods.is_empty()).then_some(periods)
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
            let mut is_everything = false;
            for selector in alert.informed_entity {
                if let Some(route_id) = &selector.route_id {
                    route_ids.push(format!("{city}:{route_id}"));
                }
                if let Some(stop_id) = &selector.stop_id {
                    stop_ids.push(format!("{city}:{stop_id}"));
                }
                if selector.route_id.is_none()
                    && selector.stop_id.is_none()
                    && (selector.agency_id.is_some() || selector.route_type.is_some())
                {
                    is_everything = true;
                }
            }
            let url = pick(alert.url.as_ref());
            let periods: Vec<(i64, Option<i64>)> = alert
                .active_period
                .iter()
                .map(|period| {
                    (
                        period.start.unwrap_or(0) as i64,
                        period.end.filter(|&end| end > 0).map(|end| end as i64),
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
    trip: Option<TripIndex>,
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
            let city_bounds = bounds_of(
                timetable
                    .stops
                    .iter()
                    .filter(|stop| stop.id.starts_with(&prefix))
                    .map(|stop| [stop.lon, stop.lat]),
            );
            let Some(city_bounds) = city_bounds else {
                continue;
            };
            for alert in alerts {
                let trip = match &alert.train {
                    Some((date, number)) => match timetable.find_train(date, *number) {
                        Some(trip) => Some(trip),
                        None => continue,
                    },
                    None => None,
                };
                let station_stops: Vec<(StopIndex, [f64; 2])> = alert
                    .stations
                    .iter()
                    .filter_map(|code| stations.get(code.as_str()))
                    .flatten()
                    .copied()
                    .collect();
                let route_ids: HashSet<String> = alert
                    .route_ids
                    .iter()
                    .filter(|id| known_route_ids.contains(id.as_str()))
                    .cloned()
                    .collect();
                let is_citywide = alert.is_everything
                    || (city_route_count > 0 && route_ids.len() == city_route_count);
                list.push(Alert {
                    payload: AlertPayload {
                        id: alert.id.clone(),
                        title: alert.title.clone(),
                        text: alert.text.clone(),
                        url: alert.url.clone(),
                    },
                    periods: alert.periods.clone(),
                    bounds: bounds_of(station_stops.iter().map(|&(_, position)| position))
                        .unwrap_or(city_bounds),
                    is_citywide,
                    is_active: is_active_at(&alert.periods, now),
                    route_ids,
                    stops: alert
                        .stop_ids
                        .iter()
                        .filter_map(|id| timetable.stop_index(id))
                        .chain(station_stops.iter().map(|&(index, _)| index))
                        .collect(),
                    trip,
                });
            }
        }
        Alerts::from_list(list)
    }

    fn from_list(list: Vec<Alert>) -> Alerts {
        let listed: Vec<ListedAlert> = list
            .iter()
            .filter(|alert| alert.is_active && alert.trip.is_none())
            .map(|alert| ListedAlert {
                payload: &alert.payload,
                bounds: alert.bounds,
            })
            .collect();
        let line = format!(
            "{{\"alerts\":{}}}\n",
            serde_json::to_string(&listed).unwrap()
        );
        Alerts { list, line }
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
        let mut titles = HashSet::new();
        self.list
            .iter()
            .filter(|alert| alert.is_active && !alert.is_citywide)
            .filter(|alert| match alert.trip {
                Some(alert_trip) => trip == Some(alert_trip),
                None => {
                    route_id.is_some_and(|id| alert.route_ids.contains(id))
                        || stops.iter().any(|stop| alert.stops.contains(stop))
                }
            })
            .filter(|alert| titles.insert(&alert.payload.title))
            .map(|alert| alert.payload.clone())
            .collect()
    }

    pub fn has_trip_alert(&self, trip: TripIndex) -> bool {
        self.list
            .iter()
            .any(|alert| alert.is_active && alert.trip == Some(trip))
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
}
