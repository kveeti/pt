use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashSet};
use std::hash::{Hash, Hasher};
use std::time::Duration;

use serde::Serialize;

use crate::live::Input;
use crate::realtime::FeedMessage;
use crate::timetable::{StopIndex, Timetable};

pub const EVERY: Duration = Duration::from_secs(60);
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
        let mut list = Vec::new();
        for (city, alerts) in feeds {
            let prefix = format!("{city}:");
            let city_route_count = known_route_ids
                .iter()
                .filter(|id| id.starts_with(&prefix))
                .count();
            let mut bounds: Option<[f64; 4]> = None;
            for stop in timetable
                .stops
                .iter()
                .filter(|stop| stop.id.starts_with(&prefix))
            {
                let [west, south, east, north] =
                    bounds.get_or_insert([stop.lon, stop.lat, stop.lon, stop.lat]);
                *west = west.min(stop.lon);
                *south = south.min(stop.lat);
                *east = east.max(stop.lon);
                *north = north.max(stop.lat);
            }
            let Some(bounds) = bounds else {
                continue;
            };
            for alert in alerts {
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
                    bounds,
                    is_citywide,
                    is_active: is_active_at(&alert.periods, now),
                    route_ids,
                    stops: alert
                        .stop_ids
                        .iter()
                        .filter_map(|id| timetable.stop_index(id))
                        .collect(),
                });
            }
        }
        Alerts::from_list(list)
    }

    fn from_list(list: Vec<Alert>) -> Alerts {
        let listed: Vec<ListedAlert> = list
            .iter()
            .filter(|alert| alert.is_active)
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

    pub fn matching(&self, route_id: Option<&str>, stops: &[StopIndex]) -> Vec<AlertPayload> {
        self.list
            .iter()
            .filter(|alert| alert.is_active && !alert.is_citywide)
            .filter(|alert| {
                route_id.is_some_and(|id| alert.route_ids.contains(id))
                    || stops.iter().any(|stop| alert.stops.contains(stop))
            })
            .map(|alert| alert.payload.clone())
            .collect()
    }
}
