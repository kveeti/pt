use crate::timetable::{Pattern, StopTime};

const PASS_MARGIN_METERS: f64 = 30.0;
const MAX_INTERPOLATION_SECONDS: i64 = 30;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopEventKind {
    Arrived,
    Departed,
    Passed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StopEvent {
    pub position: usize,
    pub kind: StopEventKind,
    pub time: i64,
}

#[derive(Clone, Copy, Default)]
struct StopRecord {
    arrival: Option<i64>,
    departure: Option<i64>,
    is_actual: bool,
    is_skipped: bool,
}

#[derive(Default)]
pub struct TrackedTrip {
    pub is_canceled: bool,
    pub predictions: Vec<Option<Prediction>>,
    pub updated_at: i64,
    is_authoritative_stops: bool,
    passed_count: usize,
    records: Vec<StopRecord>,
    last_event_stop: Option<usize>,
    estimate: Option<i64>,
    sighting: Option<(f64, i64)>,
    seen_at: Option<i64>,
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Prediction {
    pub arrival: Option<i64>,
    pub departure: Option<i64>,
    pub is_skipped: bool,
}

pub struct Observation {
    pub time: i64,
    pub distance: Option<f64>,
    pub stop_sequence: Option<u32>,
    pub is_stopped_at_sequence: bool,
}

pub struct StopStatus {
    pub arrival: Option<i64>,
    pub departure: Option<i64>,
    pub is_passed: bool,
    pub is_skipped: bool,
}

impl TrackedTrip {
    pub fn last_event_stop(&self) -> Option<usize> {
        self.last_event_stop
    }

    pub fn record_event(
        &mut self,
        stop_times: &[StopTime],
        event: StopEvent,
        infer_skipped: bool,
    ) {
        if event.position >= stop_times.len() {
            return;
        }
        self.records.resize(stop_times.len(), StopRecord::default());
        self.updated_at = self.updated_at.max(event.time);

        if infer_skipped
            && let Some(previous) = self.last_event_stop
            && event.position > previous + 1
        {
            for position in (previous + 1)..event.position {
                if !self.records[position].is_actual {
                    self.records[position] = StopRecord {
                        arrival: None,
                        departure: None,
                        is_actual: false,
                        is_skipped: true,
                    };
                }
            }
        }

        let record = &mut self.records[event.position];
        record.is_actual = true;
        record.is_skipped = false;
        match event.kind {
            StopEventKind::Arrived => {
                record.arrival = Some(event.time);
                if event.position + 1 == stop_times.len() {
                    self.passed_count = self.passed_count.max(event.position + 1);
                } else {
                    self.passed_count = self.passed_count.max(event.position);
                }
                self.estimate = Some(event.time - stop_times[event.position].arrival());
            }
            StopEventKind::Departed => {
                record.departure = Some(event.time);
                self.passed_count = self.passed_count.max(event.position + 1);
                self.estimate = Some(event.time - stop_times[event.position].departure());
            }
            StopEventKind::Passed => {
                record.departure = Some(event.time);
                if record.arrival.is_none() {
                    record.arrival = Some(event.time);
                }
                self.passed_count = self.passed_count.max(event.position + 1);
                self.estimate = Some(event.time - stop_times[event.position].departure());
            }
        }

        self.last_event_stop = Some(
            self.last_event_stop
                .map_or(event.position, |previous| previous.max(event.position)),
        );
    }

    pub fn apply_authoritative_stops(
        &mut self,
        stop_times: &[StopTime],
        is_canceled: bool,
        events: &[StopEvent],
        predictions: Vec<Option<Prediction>>,
        now: i64,
    ) {
        self.is_canceled = is_canceled;
        self.is_authoritative_stops = true;
        self.predictions = predictions;
        self.updated_at = self.updated_at.max(now);
        self.records.resize(stop_times.len(), StopRecord::default());
        self.passed_count = 0;
        self.last_event_stop = None;
        for record in &mut self.records {
            if !record.is_actual {
                *record = StopRecord::default();
            }
        }
        for &event in events {
            self.record_event(stop_times, event, false);
        }
    }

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
        let previous_seen_at = self.seen_at;
        let is_first = previous_seen_at.is_none();
        self.seen_at = Some(time);
        self.updated_at = self.updated_at.max(time);
        self.records.resize(stop_times.len(), StopRecord::default());

        let counted_next = observation.stop_sequence.and_then(|sequence| {
            stop_times
                .iter()
                .position(|stop_time| stop_time.sequence == sequence)
        });

        let distance = pattern
            .zip(observation.distance)
            .map(|(pattern, distance)| {
                let (from_distance, from_time) = self.sighting.unwrap_or((distance, time));
                let distance = distance.max(from_distance);
                if !self.is_authoritative_stops {
                    while let Some(stop_distance) = pattern.distances.get(self.passed_count) {
                        let is_last = self.passed_count + 1 == stop_times.len();
                        let pass_distance = if is_last {
                            (stop_distance - PASS_MARGIN_METERS).max(0.0)
                        } else {
                            stop_distance + PASS_MARGIN_METERS
                        };
                        let is_waiting_at_start =
                            self.passed_count == 0 && time < stop_times[0].departure();
                        let is_stopped_here = observation.is_stopped_at_sequence
                            && counted_next == Some(self.passed_count);
                        if distance < pass_distance || is_waiting_at_start || is_stopped_here {
                            break;
                        }
                        if !self.records[self.passed_count].is_actual {
                            let is_gap_short = time - from_time <= MAX_INTERPOLATION_SECONDS;
                            let passed_at = self.sighting.filter(|_| is_gap_short).map(|_| {
                                let fraction = ((pass_distance - from_distance)
                                    / (distance - from_distance))
                                    .clamp(0.0, 1.0);
                                from_time + (fraction * (time - from_time) as f64).round() as i64
                            });
                            self.records[self.passed_count].arrival = passed_at;
                            self.records[self.passed_count].departure = passed_at;
                        }
                        self.passed_count += 1;
                    }
                }
                self.sighting = Some((distance, time));
                distance
            });

        if !self.is_authoritative_stops
            && let Some(next) = counted_next
        {
            let is_gap_short = previous_seen_at
                .is_some_and(|previous| time - previous <= MAX_INTERPOLATION_SECONDS);
            let jump = next.saturating_sub(self.passed_count);
            while self.passed_count < next {
                if !self.records[self.passed_count].is_actual {
                    let passed_at = (!is_first && is_gap_short && jump == 1).then_some(time);
                    self.records[self.passed_count].arrival = passed_at;
                    self.records[self.passed_count].departure = passed_at;
                }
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
            if self.estimate.is_none() {
                self.estimate = Some(0);
            }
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
            let scheduled = previous_stop.departure() as f64
                + fraction * (next_stop.arrival() - previous_stop.departure()) as f64;
            time - scheduled.round() as i64
        });
        let by_last_stop = self.records[previous]
            .departure
            .or(self.records[previous].arrival)
            .map(|passed_at| passed_at - previous_stop.departure());
        let is_arrived_at_next = self
            .records
            .get(next)
            .is_some_and(|record| record.arrival.is_some());
        if !is_arrived_at_next {
            self.estimate = by_position.or(by_last_stop).or(self.estimate);
        }
    }

    pub fn expected_end(&self, stop_times: &[StopTime]) -> Option<i64> {
        let last_index = stop_times.len().checked_sub(1)?;
        let last_stop = &stop_times[last_index];
        if self.passed_count > last_index {
            let record = self.records.get(last_index).copied().unwrap_or_default();
            return Some(
                record
                    .arrival
                    .or(record.departure)
                    .unwrap_or(last_stop.arrival()),
            );
        }
        if let Some(prediction) = self.predictions.get(last_index).copied().flatten()
            && let Some(time) = prediction.arrival.or(prediction.departure)
        {
            return Some(time);
        }
        Some(last_stop.arrival() + self.estimate.unwrap_or(0))
    }

    pub fn stops(&self, stop_times: &[StopTime], now: i64) -> Vec<StopStatus> {
        let next = self.passed_count;
        let is_tracked = self.estimate.is_some();
        let keep_ahead =
            |time: Option<i64>| time.map(|time| if is_tracked { time.max(now) } else { time });
        let mut delay = self.estimate.zip(stop_times.get(next)).map(|(estimate, next_stop)| {
            let arrived = self
                .records
                .get(next)
                .is_some_and(|record| record.arrival.is_some());
            let anchor = if arrived {
                next_stop.departure()
            } else {
                next_stop.arrival()
            };
            estimate.max(now - anchor)
        });
        let mut statuses = Vec::with_capacity(stop_times.len());

        for (position, stop_time) in stop_times.iter().enumerate() {
            let record = self.records.get(position).copied().unwrap_or_default();
            let prediction = self.predictions.get(position).copied().flatten();
            let is_skipped = record.is_skipped || prediction.is_some_and(|p| p.is_skipped);

            if position < next {
                if is_skipped {
                    statuses.push(StopStatus {
                        arrival: None,
                        departure: None,
                        is_passed: true,
                        is_skipped: true,
                    });
                    continue;
                }
                let arrival = record.arrival.or_else(|| {
                    (!record.is_actual)
                        .then(|| prediction.and_then(|prediction| prediction.arrival))
                        .flatten()
                });
                let departure = record.departure.or_else(|| {
                    (!record.is_actual)
                        .then(|| prediction.and_then(|prediction| prediction.departure))
                        .flatten()
                });
                statuses.push(StopStatus {
                    arrival,
                    departure,
                    is_passed: true,
                    is_skipped: false,
                });
                continue;
            }

            let stop_delay = delay;
            if stop_time.is_timepoint {
                let dwell = stop_time.departure() - stop_time.arrival();
                delay = delay.map(|delay| (delay - dwell).max(0));
            }

            let (pred_arrival, pred_departure) = match prediction {
                Some(prediction) => (
                    keep_ahead(prediction.arrival),
                    keep_ahead(prediction.departure),
                ),
                None => (
                    stop_delay.map(|delay| stop_time.arrival() + delay),
                    stop_delay.map(|delay| {
                        if stop_time.is_timepoint {
                            (stop_time.arrival() + delay).max(stop_time.departure())
                        } else {
                            stop_time.departure() + delay
                        }
                    }),
                ),
            };

            statuses.push(StopStatus {
                arrival: record.arrival.or(pred_arrival),
                departure: record.departure.or(pred_departure),
                is_passed: false,
                is_skipped,
            });
        }
        statuses
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_stops() -> Vec<StopTime> {
        vec![
            StopTime::test(1, 1000, 1000, true),
            StopTime::test(2, 1120, 1180, true),
            StopTime::test(3, 1300, 1300, false),
            StopTime::test(4, 1420, 1420, false),
            StopTime::test(5, 1600, 1600, true),
        ]
    }

    #[test]
    fn arrived_then_departed_preserves_both_times_and_dwell_delay() {
        let stops = sample_stops();
        let mut tracked = TrackedTrip::default();

        tracked.record_event(
            &stops,
            StopEvent {
                position: 0,
                kind: StopEventKind::Departed,
                time: 1005,
            },
            false,
        );
        tracked.record_event(
            &stops,
            StopEvent {
                position: 1,
                kind: StopEventKind::Arrived,
                time: 1120,
            },
            false,
        );

        // Standing at stop 1 during scheduled dwell (1120..1180) at t=1150:
        // arrival is actual (1120), departure stays on time (1180), not passed yet.
        let statuses = tracked.stops(&stops, 1150);
        assert!(statuses[0].is_passed);
        assert_eq!(statuses[0].departure, Some(1005));
        assert!(!statuses[1].is_passed);
        assert_eq!(statuses[1].arrival, Some(1120));
        assert_eq!(statuses[1].departure, Some(1180));

        tracked.record_event(
            &stops,
            StopEvent {
                position: 1,
                kind: StopEventKind::Departed,
                time: 1210,
            },
            false,
        );
        let statuses = tracked.stops(&stops, 1215);
        assert!(statuses[1].is_passed);
        assert_eq!(statuses[1].arrival, Some(1120));
        assert_eq!(statuses[1].departure, Some(1210));
        assert_eq!(statuses[2].arrival, Some(1330));
    }

    #[test]
    fn hsl_infers_skipped_only_between_observed_events() {
        let stops = sample_stops();
        let mut tracked = TrackedTrip::default();

        // First event observed mid-trip at stop 1: stop 0 must NOT be marked skipped.
        tracked.record_event(
            &stops,
            StopEvent {
                position: 1,
                kind: StopEventKind::Departed,
                time: 1180,
            },
            true,
        );
        // Next event jumps to stop 3: stop 2 was skipped.
        tracked.record_event(
            &stops,
            StopEvent {
                position: 3,
                kind: StopEventKind::Passed,
                time: 1420,
            },
            true,
        );

        let statuses = tracked.stops(&stops, 1430);
        assert!(!statuses[0].is_skipped);
        assert!(!statuses[1].is_skipped);
        assert!(statuses[2].is_skipped);
        assert_eq!(statuses[2].arrival, None);
        assert_eq!(statuses[2].departure, None);
        assert!(!statuses[3].is_skipped);
        assert_eq!(statuses[3].arrival, Some(1420));
        assert_eq!(statuses[3].departure, Some(1420));
    }

    #[test]
    fn authoritative_stops_ignore_premature_gps_pass() {
        let stops = sample_stops();
        let pattern = Pattern {
            shape: "digitraffic:test".to_string(),
            distances: vec![0.0, 500.0, 1000.0, 1500.0, 2000.0],
        };
        let mut tracked = TrackedTrip::default();

        // Train departed stop 0 and arrived stop 1 (standing at platform).
        tracked.apply_authoritative_stops(
            &stops,
            false,
            &[
                StopEvent {
                    position: 0,
                    kind: StopEventKind::Departed,
                    time: 1000,
                },
                StopEvent {
                    position: 1,
                    kind: StopEventKind::Arrived,
                    time: 1120,
                },
            ],
            vec![
                None,
                Some(Prediction {
                    arrival: None,
                    departure: Some(1190),
                    is_skipped: false,
                }),
                None,
                None,
                None,
            ],
            1130,
        );

        // Long train stops 220m past stop 1's pin (distance = 720m).
        tracked.observe(
            &stops,
            Some(&pattern),
            Observation {
                time: 1130,
                distance: Some(720.0),
                stop_sequence: None,
                is_stopped_at_sequence: false,
            },
        );

        let statuses = tracked.stops(&stops, 1135);
        assert!(statuses[0].is_passed);
        assert!(!statuses[1].is_passed);
        assert_eq!(statuses[1].arrival, Some(1120));
        assert_eq!(statuses[1].departure, Some(1190));

        // Arriving at final stop marks trip passed.
        tracked.apply_authoritative_stops(
            &stops,
            false,
            &[StopEvent {
                position: 4,
                kind: StopEventKind::Arrived,
                time: 1605,
            }],
            vec![None; 5],
            1610,
        );
        let statuses = tracked.stops(&stops, 1610);
        assert!(statuses[4].is_passed);
        assert_eq!(statuses[4].arrival, Some(1605));
        assert_eq!(statuses[4].departure, None);
    }

    #[test]
    fn expected_end_does_not_clamp_to_now_and_terminus_marks_passed() {
        let stops = sample_stops();
        let pattern = Pattern {
            shape: "foli:test".to_string(),
            distances: vec![0.0, 500.0, 1000.0, 1500.0, 2000.0],
        };
        let mut tracked = TrackedTrip::default();

        // Bus runs on time up to stop 3, then goes off-route to the depot.
        tracked.observe(
            &stops,
            Some(&pattern),
            Observation {
                time: 1420,
                distance: Some(1540.0),
                stop_sequence: None,
                is_stopped_at_sequence: false,
            },
        );
        tracked.observe(
            &stops,
            Some(&pattern),
            Observation {
                time: 1800,
                distance: None,
                stop_sequence: None,
                is_stopped_at_sequence: false,
            },
        );
        // Expected end stays at ~1586 (14s early) rather than marching forward to 1800.
        assert_eq!(tracked.expected_end(&stops), Some(1586));

        // Reaching within 30m of the terminus marks the final stop passed.
        let mut tracked = TrackedTrip::default();
        tracked.observe(
            &stops,
            Some(&pattern),
            Observation {
                time: 1590,
                distance: Some(1900.0),
                stop_sequence: None,
                is_stopped_at_sequence: false,
            },
        );
        tracked.observe(
            &stops,
            Some(&pattern),
            Observation {
                time: 1605,
                distance: Some(1985.0),
                stop_sequence: None,
                is_stopped_at_sequence: false,
            },
        );
        let statuses = tracked.stops(&stops, 1750);
        assert!(statuses[4].is_passed);
        assert_eq!(tracked.expected_end(&stops), statuses[4].arrival);
    }
}
