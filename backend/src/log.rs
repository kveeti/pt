use chrono::Utc;

pub fn emit(level: &str, target: &str, message: std::fmt::Arguments<'_>) {
    let ts = Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ");
    eprintln!("{ts} [{level}] {target}: {message}");
}

#[macro_export]
macro_rules! log_info {
    ($target:expr, $($arg:tt)+) => {
        $crate::log::emit("INFO", $target, format_args!($($arg)+))
    };
}

#[macro_export]
macro_rules! log_warn {
    ($target:expr, $($arg:tt)+) => {
        $crate::log::emit("WARN", $target, format_args!($($arg)+))
    };
}

#[macro_export]
macro_rules! log_error {
    ($target:expr, $($arg:tt)+) => {
        $crate::log::emit("ERROR", $target, format_args!($($arg)+))
    };
}
