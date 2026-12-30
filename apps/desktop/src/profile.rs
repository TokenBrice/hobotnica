use std::fs::{self, Metadata, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

pub const DEFAULT_ZOOM_LEVEL: f64 = 1.0;
const ZOOM_STEPS: &[f64] = &[
    0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0,
];
const ZOOM_EPSILON: f64 = 0.005;
const ZOOM_STATE_FILE: &str = "zoom.txt";
const WINDOW_STATE_FILE: &str = "window-state.json";

pub const MIN_WINDOW_WIDTH: u32 = 480;
pub const MIN_WINDOW_HEIGHT: u32 = 420;
pub const DEFAULT_WINDOW_WIDTH: u32 = 1440;
pub const DEFAULT_WINDOW_HEIGHT: u32 = 920;

pub fn clamp_zoom_level(level: f64) -> f64 {
    if !level.is_finite() {
        return DEFAULT_ZOOM_LEVEL;
    }
    level.clamp(ZOOM_STEPS[0], ZOOM_STEPS[ZOOM_STEPS.len() - 1])
}

pub fn next_zoom_in(current: f64) -> f64 {
    let clamped = clamp_zoom_level(current);
    ZOOM_STEPS
        .iter()
        .copied()
        .find(|step| *step > clamped + ZOOM_EPSILON)
        .unwrap_or(ZOOM_STEPS[ZOOM_STEPS.len() - 1])
}

pub fn next_zoom_out(current: f64) -> f64 {
    let clamped = clamp_zoom_level(current);
    ZOOM_STEPS
        .iter()
        .rev()
        .copied()
        .find(|step| *step < clamped - ZOOM_EPSILON)
        .unwrap_or(ZOOM_STEPS[0])
}

/// Reads a bounded regular file without following symlinks or blocking on FIFOs.
pub fn read_regular_file(
    path: &Path,
    limit: usize,
    accepts: impl FnOnce(&Metadata) -> bool,
) -> Option<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let info = file.metadata().ok()?;
    if !info.is_file() || info.len() > limit as u64 || !accepts(&info) {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= limit).then_some(bytes)
}

pub fn is_private_file(info: &Metadata, uid: u32) -> bool {
    info.uid() == uid && info.nlink() == 1 && info.mode() & 0o7777 == 0o600
}

pub struct Zoom {
    directory: PathBuf,
    current: Mutex<f64>,
    saved: Mutex<f64>,
}

impl Zoom {
    pub fn restore(directory: PathBuf) -> Self {
        let level = load_persisted_zoom(&directory);
        Self {
            directory,
            current: Mutex::new(level),
            saved: Mutex::new(level),
        }
    }

    pub fn level(&self) -> f64 {
        *self.current.lock().unwrap()
    }

    pub fn set(&self, level: f64) -> bool {
        let mut current = self.current.lock().unwrap();
        if *current == level {
            return false;
        }
        *current = level;
        true
    }

    pub fn flush(&self) -> bool {
        // Serialize background saves and the exit flush without blocking zoom gestures on disk I/O.
        let mut saved = self.saved.lock().unwrap();
        let level = self.level();
        if *saved != level {
            if save_persisted_zoom(&self.directory, level) {
                *saved = level;
                return true;
            }
            return false;
        }
        true
    }
}

pub fn load_persisted_zoom(webview_data_dir: &Path) -> f64 {
    read_regular_file(&webview_data_dir.join(ZOOM_STATE_FILE), 64, |_| true)
        .and_then(|raw| std::str::from_utf8(&raw).ok()?.trim().parse::<f64>().ok())
        .map(clamp_zoom_level)
        .unwrap_or(DEFAULT_ZOOM_LEVEL)
}

pub fn save_persisted_zoom(webview_data_dir: &Path, level: f64) -> bool {
    write_profile_file(
        webview_data_dir,
        ZOOM_STATE_FILE,
        format!("{:.2}\n", clamp_zoom_level(level)).as_bytes(),
    )
}

/// Atomically replaces a `0600` profile file through a fresh exclusive temp file.
pub fn write_profile_file(directory: &Path, name: &str, bytes: &[u8]) -> bool {
    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true).mode(0o600);
    for _ in 0..16 {
        let id = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
        let tmp = directory.join(format!("{name}.{}.{id}.tmp", std::process::id()));
        let mut file = match options.open(&tmp) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => return false,
        };
        let written = file.write_all(bytes).and_then(|()| file.sync_all());
        drop(file);
        if written
            .and_then(|()| fs::rename(&tmp, directory.join(name)))
            .is_err()
        {
            let _ = fs::remove_file(&tmp);
            return false;
        }
        return true;
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct WindowState {
    version: u8,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            version: 1,
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            maximized: false,
        }
    }
}

impl WindowState {
    pub fn load(directory: &Path) -> Self {
        read_regular_file(&directory.join(WINDOW_STATE_FILE), 1024, |info| {
            is_private_file(info, unsafe { libc::geteuid() })
        })
        .and_then(|raw| serde_json::from_slice::<Self>(&raw).ok())
        .filter(|state| state.version == 1)
        .unwrap_or_default()
    }

    pub fn save(self, directory: &Path) -> bool {
        serde_json::to_vec(&self)
            .is_ok_and(|bytes| write_profile_file(directory, WINDOW_STATE_FILE, &bytes))
    }

    pub fn clamp_to_monitor(&mut self, width: u32, height: u32) {
        self.width = self
            .width
            .clamp(MIN_WINDOW_WIDTH, width.max(MIN_WINDOW_WIDTH));
        self.height = self
            .height
            .clamp(MIN_WINDOW_HEIGHT, height.max(MIN_WINDOW_HEIGHT));
    }
}

#[cfg(test)]
pub(crate) fn temp_test_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "hobotnica-desktop-test-{name}-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn steps_zoom_levels_cleanly_and_clamps_bounds() {
        assert_eq!(clamp_zoom_level(f64::NAN), DEFAULT_ZOOM_LEVEL);
        assert_eq!(clamp_zoom_level(f64::INFINITY), DEFAULT_ZOOM_LEVEL);
        assert_eq!(clamp_zoom_level(0.1), 0.5);
        assert_eq!(clamp_zoom_level(9.0), 3.0);

        let mut zoom = DEFAULT_ZOOM_LEVEL;
        zoom = next_zoom_in(zoom);
        assert_eq!(zoom, 1.1);
        zoom = next_zoom_in(zoom);
        assert_eq!(zoom, 1.25);
        assert_eq!(next_zoom_in(3.0), 3.0);

        zoom = next_zoom_out(DEFAULT_ZOOM_LEVEL);
        assert_eq!(zoom, 0.9);
        zoom = next_zoom_out(zoom);
        assert_eq!(zoom, 0.8);
        assert_eq!(next_zoom_out(0.5), 0.5);
    }

    #[test]
    fn zoom_changes_coalesce_until_flush_and_skip_unchanged_levels() {
        let dir = temp_test_dir("zoom-save");
        let zoom = Zoom::restore(dir.clone());
        assert!(!zoom.set(DEFAULT_ZOOM_LEVEL));
        assert!(zoom.set(1.1));
        assert!(zoom.set(3.0));
        assert!(!zoom.set(next_zoom_in(zoom.level())));
        assert!(!dir.join(ZOOM_STATE_FILE).exists());
        zoom.flush();
        assert_eq!(load_persisted_zoom(&dir), 3.0);
        fs::remove_file(dir.join(ZOOM_STATE_FILE)).unwrap();
        zoom.flush();
        assert!(!dir.join(ZOOM_STATE_FILE).exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn persists_and_restores_zoom_level() {
        let dir = temp_test_dir("zoom");
        assert_eq!(load_persisted_zoom(&dir), DEFAULT_ZOOM_LEVEL);

        save_persisted_zoom(&dir, 1.25);
        assert_eq!(load_persisted_zoom(&dir), 1.25);

        fs::write(dir.join(ZOOM_STATE_FILE), "99.0\n").expect("write extreme zoom");
        assert_eq!(load_persisted_zoom(&dir), 3.0);

        fs::write(dir.join(ZOOM_STATE_FILE), "not-a-number\n").expect("write corrupt zoom");
        assert_eq!(load_persisted_zoom(&dir), DEFAULT_ZOOM_LEVEL);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zoom_ignores_symlink_temp_fifo_and_oversized_file() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let dir = temp_test_dir("safe-zoom");
        let path = dir.join(ZOOM_STATE_FILE);
        let target = dir.join("existing");
        fs::write(&target, "unchanged").unwrap();
        symlink(&target, dir.join("zoom.txt.tmp")).unwrap();
        save_persisted_zoom(&dir, 1.25);
        assert_eq!(load_persisted_zoom(&dir), 1.25);
        assert_eq!(fs::read_to_string(&target).unwrap(), "unchanged");
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);

        fs::remove_file(&path).unwrap();
        let fifo = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert_eq!(load_persisted_zoom(&dir), DEFAULT_ZOOM_LEVEL);
        fs::remove_file(&path).unwrap();

        fs::write(&path, format!("1.25{}", " ".repeat(128))).unwrap();
        assert_eq!(load_persisted_zoom(&dir), DEFAULT_ZOOM_LEVEL);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn persists_window_state_and_clamps_to_logical_monitor_size() {
        let dir = temp_test_dir("geometry");
        assert_eq!(WindowState::load(&dir), WindowState::default());
        let mut state = WindowState {
            width: 3000,
            height: 200,
            maximized: true,
            ..WindowState::default()
        };
        state.clamp_to_monitor(1280, 800);
        assert_eq!((state.width, state.height), (1280, MIN_WINDOW_HEIGHT));
        state.save(&dir);
        assert_eq!(WindowState::load(&dir), state);
        let path = dir.join(WINDOW_STATE_FILE);
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&fs::read(&path).unwrap()).unwrap(),
            serde_json::json!({ "version": 1, "width": 1280, "height": 420, "maximized": true }),
        );
        fs::write(
            &path,
            r#"{"version":2,"width":900,"height":800,"maximized":true}"#,
        )
        .unwrap();
        assert_eq!(WindowState::load(&dir), WindowState::default());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn zoom_flush_retries_after_failed_write() {
        let dir = temp_test_dir("zoom-retry");
        let missing = dir.join("missing");
        let zoom = Zoom::restore(missing.clone());
        assert!(zoom.set(1.5));
        assert!(!zoom.flush());
        assert!(!missing.join(ZOOM_STATE_FILE).exists());

        // Once the directory becomes available, a subsequent flush retries and persists the zoom.
        fs::create_dir_all(&missing).unwrap();
        assert!(zoom.flush());
        assert_eq!(load_persisted_zoom(&missing), 1.5);
        fs::remove_dir_all(dir).unwrap();
    }
}
