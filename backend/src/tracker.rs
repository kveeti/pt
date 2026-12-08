use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;

use crate::gtfs::Network;
use crate::timetable::{Pattern, StopTime, TripIndex};

const PASS_MARGIN_METERS: f64 = 30.0;
const KEEP_SECONDS: i64 = 30 * 60;
const CLEANUP_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct State {
    pub network: Arc<Network>,
    pub vehicle_trips: HashMap<String, TripIndex>,
    pub trips: HashMap<TripIndex, TrackedTrip>,
}

pub type SharedState = Arc<Mutex<State>>;

#[derive(Default)]
pub struct TrackedTrip {
    pub is_canceled: bool,
    pub predictions: Vec<Option<Prediction>>,
    pub updated_at: i64,
    passed_count: usize,
    passed_at: Vec<Option<i64>>,
    estimate: Option<i64>,
    sighting: Option<(f64, i64)>,
    seen_at: Option<i64>,
}

#[derive(Clone, Copy)]
pub struct Prediction {
    pub arrival: Option<i64>,
    pub departure: Option<i64>,
    pub is_skipped: bool,
}

pub struct Observation {
    pub time: i64,
    pub distance: Option<f64>,
    pub stop_sequence: Option<u32>,
}

pub struct StopStatus {
    pub arrival: Option<i64>,
    pub departure: Option<i64>,
    pub is_passed: bool,
    pub is_skipped: bool,
}

impl TrackedTrip {
    pub fn observe(
        &mut self,
        stop_times: &[StopTime],
        pattern: Option<&Pattern>,
        observation: Observation,
    ) {
        let time = observation.time;
        if self.seen_at.is_some_and(|seen_at| time < seen_at) {
            return;
        }
        let is_first = self.seen_at.is_none();
        self.seen_at = Some(time);
        self.updated_at = self.updated_at.max(time);
        self.passed_at.resize(stop_times.len(), None);

        let distance = pattern
            .zip(observation.distance)
            .map(|(pattern, distance)| {
                let (from_distance, from_time) = self.sighting.unwrap_or((distance, time));
                let distance = distance.max(from_distance);
                while let Some(stop_distance) = pattern.distances.get(self.passed_count) {
                    let pass_distance = stop_distance + PASS_MARGIN_METERS;
                    let is_waiting_at_start =
                        self.passed_count == 0 && time < stop_times[0].departure;
                    if distance < pass_distance || is_waiting_at_start {
                        break;
                    }
                    let passed_at = self.sighting.map(|_| {
                        let fraction = ((pass_distance - from_distance)
                            / (distance - from_distance))
                            .clamp(0.0, 1.0);
                        from_time + (fraction * (time - from_time) as f64).round() as i64
                    });
                    self.passed_at[self.passed_count] = passed_at;
                    self.passed_count += 1;
                }
                self.sighting = Some((distance, time));
                distance
            });

        let counted_next = observation.stop_sequence.and_then(|sequence| {
            stop_times
                .iter()
                .position(|stop_time| stop_time.sequence == sequence)
        });
        if let Some(next) = counted_next {
            while self.passed_count < next {
                self.passed_at[self.passed_count] = (!is_first).then_some(time);
                self.passed_count += 1;
            }
        }

        if distance.is_none() && counted_next.is_none() {
            return;
        }
        let next = self.passed_count;
        let Some(next_stop) = stop_times.get(next) else {
            return;
        };
        let Some(previous) = next.checked_sub(1) else {
            self.estimate = Some(0);
            return;
        };
        let previous_stop = &stop_times[previous];
        let by_position = pattern.zip(distance).map(|(pattern, distance)| {
            let (from, to) = (pattern.distances[previous], pattern.distances[next]);
            let fraction = if to > from {
                ((distance - from) / (to - from)).clamp(0.0, 1.0)
            } else {
                1.0
            };
            let scheduled = previous_stop.departure as f64
                + fraction * (next_stop.arrival - previous_stop.departure) as f64;
            time - scheduled.round() as i64
        });
        let by_last_stop =
            self.passed_at[previous].map(|passed_at| passed_at - previous_stop.departure);
        self.estimate = by_position.or(by_last_stop).or(self.estimate);
    }

    pub fn stop(&self, stop_times: &[StopTime], position: usize, now: i64) -> StopStatus {
        let prediction = self.predictions.get(position).copied().flatten();
        let is_skipped = prediction.is_some_and(|prediction| prediction.is_skipped);

        if position < self.passed_count {
            let passed_at = self.passed_at.get(position).copied().flatten();
            return StopStatus {
                arrival: passed_at.or(prediction.and_then(|prediction| prediction.arrival)),
                departure: passed_at.or(prediction.and_then(|prediction| prediction.departure)),
                is_passed: true,
                is_skipped,
            };
        }

        if let Some(prediction) = prediction {
            let is_tracked = self.estimate.is_some();
            let keep_ahead =
                |time: Option<i64>| time.map(|time| if is_tracked { time.max(now) } else { time });
            return StopStatus {
                arrival: keep_ahead(prediction.arrival),
                departure: keep_ahead(prediction.departure),
                is_passed: false,
                is_skipped,
            };
        }

        let delay = self.estimate.and_then(|estimate| {
            let next = self.passed_count;
            let mut delay = estimate.max(now - stop_times.get(next)?.arrival);
            for stop_time in &stop_times[next..position] {
                if stop_time.is_timepoint {
                    delay = delay.max(0);
                }
            }
            Some(delay)
        });
        StopStatus {
            arrival: delay.map(|delay| stop_times[position].arrival + delay),
            departure: delay.map(|delay| stop_times[position].departure + delay),
            is_passed: false,
            is_skipped,
        }
    }
}

pub async fn forget_finished(state: SharedState) {
    let mut interval = tokio::time::interval(CLEANUP_INTERVAL);
    loop {
        interval.tick().await;
        let cutoff = Utc::now().timestamp() - KEEP_SECONDS;
        state
            .lock()
            .unwrap()
            .trips
            .retain(|_, trip| trip.updated_at >= cutoff);
    }
}
