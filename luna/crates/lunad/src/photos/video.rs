//! What a video file says about itself: length, true size, when and where it
//! was filmed. Read with one sandboxed `ffprobe` call; every field is
//! best-effort (no `ffprobe`, or a file without the tag, leaves it empty).
//!
//! A video's capture time is stored the way photo EXIF times are (the
//! camera's wall-clock time, read as if it were UTC) so photos and videos
//! sort together on the timeline.

use std::path::Path;

use serde_json::Value;

/// Facts read from a video container.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct VideoMeta {
    pub duration_secs: u32,
    /// Size as played, after rotation (a phone held upright reports a
    /// sideways stream plus a 90 degree rotation).
    pub width: u32,
    pub height: u32,
    pub taken_at: Option<i64>,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub camera_make: Option<String>,
    pub camera_model: Option<String>,
}

impl VideoMeta {
    /// Fill the capture fields a file's own EXIF left empty.
    pub fn fill_capture(&self, meta: &mut super::exif::CaptureMeta) {
        meta.taken_at = meta.taken_at.or(self.taken_at);
        meta.lat = meta.lat.or(self.lat);
        meta.lon = meta.lon.or(self.lon);
        if meta.camera_make.is_none() {
            meta.camera_make = self.camera_make.clone();
        }
        if meta.camera_model.is_none() {
            meta.camera_model = self.camera_model.clone();
        }
    }
}

/// Probe `src`. Returns an empty `VideoMeta` when `ffprobe` is missing or
/// cannot read the file.
pub fn probe(src: &Path) -> VideoMeta {
    run_ffprobe(src)
        .and_then(|json| parse_probe(&json))
        .unwrap_or_default()
}

fn run_ffprobe(src: &Path) -> Option<String> {
    let ffprobe = super::which_ffprobe()?;
    // Same sandboxing as ffmpeg: untrusted input on an inherited fd.
    let mut io = crate::sandbox::SandboxIo::new().ok()?;
    io.limit_memory(crate::budget::child_memory_limit(super::DECODE_MEMORY));
    let input = io.input_path(src).ok()?;
    let mut cmd = std::process::Command::new(ffprobe);
    cmd.args([
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
    ])
    .arg(&input)
    .stderr(std::process::Stdio::null());
    let out = crate::sandbox::output(&mut cmd, &io, std::time::Duration::from_secs(15)).ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Turn `ffprobe -print_format json` output into [`VideoMeta`].
pub(crate) fn parse_probe(json: &str) -> Option<VideoMeta> {
    let root: Value = serde_json::from_str(json).ok()?;
    let format = root.get("format");
    let mut meta = VideoMeta::default();

    if let Some(secs) = format.and_then(|f| f.get("duration")).and_then(|d| {
        d.as_str()
            .and_then(|s| s.parse::<f64>().ok())
            .or_else(|| d.as_f64())
    }) && secs.is_finite()
        && secs > 0.0
    {
        meta.duration_secs = secs.round().clamp(0.0, u32::MAX as f64) as u32;
    }

    let video = root
        .get("streams")
        .and_then(Value::as_array)
        .and_then(|streams| {
            streams.iter().find(|s| {
                s.get("codec_type").and_then(Value::as_str) == Some("video")
                    // Cover art is a "video" stream too.
                    && s.pointer("/disposition/attached_pic").and_then(Value::as_i64) != Some(1)
            })
        });
    if let Some(stream) = video {
        let w = stream.get("width").and_then(Value::as_u64).unwrap_or(0) as u32;
        let h = stream.get("height").and_then(Value::as_u64).unwrap_or(0) as u32;
        if rotation_degrees(stream).rem_euclid(180) == 90 {
            meta.width = h;
            meta.height = w;
        } else {
            meta.width = w;
            meta.height = h;
        }
    }

    // Tags live on the container, and some writers put them on a stream.
    let tags = |key: &str| -> Option<String> {
        let mut places = vec![format.and_then(|f| f.get("tags"))];
        places.push(video.and_then(|s| s.get("tags")));
        places.into_iter().flatten().find_map(|t| tag(t, key))
    };

    meta.taken_at = tags("com.apple.quicktime.creationdate")
        .and_then(|s| parse_video_time(&s))
        .or_else(|| tags("creation_time").and_then(|s| parse_video_time(&s)));
    if let Some((lat, lon)) = tags("com.apple.quicktime.location.iso6709")
        .or_else(|| tags("location"))
        .and_then(|s| parse_iso6709(&s))
    {
        meta.lat = Some(lat);
        meta.lon = Some(lon);
    }
    meta.camera_make = tags("com.apple.quicktime.make").filter(|s| !s.is_empty());
    meta.camera_model = tags("com.apple.quicktime.model").filter(|s| !s.is_empty());
    Some(meta)
}

/// Case-insensitive tag lookup.
fn tag(tags: &Value, key: &str) -> Option<String> {
    tags.as_object()?
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .and_then(|(_, v)| v.as_str())
        .map(|s| s.trim().to_string())
}

/// Clockwise rotation of a stream in degrees (`0` when none is declared).
fn rotation_degrees(stream: &Value) -> i64 {
    let from_side_data = stream
        .get("side_data_list")
        .and_then(Value::as_array)
        .and_then(|list| list.iter().find_map(|d| d.get("rotation")))
        .and_then(|r| {
            r.as_f64()
                .or_else(|| r.as_str().and_then(|s| s.parse().ok()))
        });
    let from_tag = stream
        .get("tags")
        .and_then(|t| tag(t, "rotate"))
        .and_then(|s| s.parse::<f64>().ok());
    from_side_data.or(from_tag).unwrap_or(0.0).round() as i64
}

/// `2024-05-01T12:34:56.000000Z`, `2024-05-01T12:34:56+0200` and
/// `2024-05-01 12:34:56` all read as the wall-clock time they show. Container
/// defaults (the 1904 and 1970 epochs, "not set") give `None`.
pub(crate) fn parse_video_time(raw: &str) -> Option<i64> {
    let s = raw.trim();
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b' ') {
        return None;
    }
    let exif_style = format!(
        "{}:{}:{} {}",
        s.get(0..4)?,
        s.get(5..7)?,
        s.get(8..10)?,
        s.get(11..19)?
    );
    let year: i32 = s.get(0..4)?.parse().ok()?;
    // Cameras with no clock write the container epoch.
    if year < 1971 {
        return None;
    }
    super::exif::parse_exif_datetime(&exif_style)
}

/// ISO 6709 point, as QuickTime writes it: `+37.7749-122.4194+012.000/`.
pub(crate) fn parse_iso6709(raw: &str) -> Option<(f64, f64)> {
    let s = raw.trim().trim_end_matches('/');
    let b = s.as_bytes();
    if b.is_empty() || !matches!(b[0], b'+' | b'-') {
        return None;
    }
    // Split at the sign that starts the second number.
    let second = s[1..].find(['+', '-'])? + 1;
    let lat: f64 = s[..second].parse().ok()?;
    let rest = &s[second..];
    let end = rest[1..].find(['+', '-']).map_or(rest.len(), |i| i + 1);
    let lon: f64 = rest[..end].parse().ok()?;
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return None;
    }
    // 0,0 is what a device writes when it has no fix.
    if lat == 0.0 && lon == 0.0 {
        return None;
    }
    Some((lat, lon))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso6709_reads_lat_lon_and_ignores_altitude() {
        assert_eq!(
            parse_iso6709("+37.7749-122.4194+012.000/"),
            Some((37.7749, -122.4194))
        );
        assert_eq!(
            parse_iso6709("-33.8688+151.2093/"),
            Some((-33.8688, 151.2093))
        );
        assert_eq!(parse_iso6709("+0.0000+0.0000/"), None);
        assert_eq!(parse_iso6709("garbage"), None);
        assert_eq!(parse_iso6709("+95.0+10.0/"), None);
    }

    #[test]
    fn video_time_reads_wall_clock_and_drops_epochs() {
        let want = super::super::exif::parse_exif_datetime("2024:05:01 12:34:56");
        assert!(want.is_some());
        assert_eq!(parse_video_time("2024-05-01T12:34:56.000000Z"), want);
        assert_eq!(parse_video_time("2024-05-01T12:34:56+0200"), want);
        assert_eq!(parse_video_time("2024-05-01 12:34:56"), want);
        assert_eq!(parse_video_time("1904-01-01T00:00:00.000000Z"), None);
        assert_eq!(parse_video_time("1970-01-01T00:00:00Z"), None);
        assert_eq!(parse_video_time("nope"), None);
    }

    #[test]
    fn probe_json_gives_rotated_size_time_place_and_camera() {
        let json = r#"{
          "streams": [
            {"codec_type":"audio"},
            {"codec_type":"video","width":1920,"height":1080,
             "side_data_list":[{"side_data_type":"Display Matrix","rotation":-90}]}
          ],
          "format": {"duration":"12.6","tags":{
            "creation_time":"2024-05-01T10:34:56.000000Z",
            "com.apple.quicktime.creationdate":"2024-05-01T12:34:56+0200",
            "com.apple.quicktime.location.ISO6709":"+37.7749-122.4194+012.000/",
            "com.apple.quicktime.make":"Apple",
            "com.apple.quicktime.model":"iPhone 15"}}
        }"#;
        let m = parse_probe(json).unwrap();
        assert_eq!((m.width, m.height), (1080, 1920));
        assert_eq!(m.duration_secs, 13);
        assert_eq!(
            m.taken_at,
            super::super::exif::parse_exif_datetime("2024:05:01 12:34:56")
        );
        assert_eq!((m.lat, m.lon), (Some(37.7749), Some(-122.4194)));
        assert_eq!(m.camera_make.as_deref(), Some("Apple"));
        assert_eq!(m.camera_model.as_deref(), Some("iPhone 15"));
    }

    #[test]
    fn probe_json_skips_cover_art_and_uses_legacy_rotate_tag() {
        let json = r#"{"streams":[
          {"codec_type":"video","width":500,"height":500,"disposition":{"attached_pic":1}},
          {"codec_type":"video","width":1280,"height":720,"tags":{"rotate":"270"}}],
          "format":{"duration":"3.0"}}"#;
        let m = parse_probe(json).unwrap();
        assert_eq!((m.width, m.height), (720, 1280));
        assert_eq!(m.taken_at, None);
    }
}
