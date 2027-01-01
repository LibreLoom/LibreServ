//! Shared helpers for the Photos Tear tests: real media fixtures, request
//! shortcuts, and small response assertions.

use base64::Engine as _;
use lunad_tear_host::Request;
use serde_json::{Value, json};
use tear_host::Failure;

pub const DRIVE: &str = "photos";

/// A real 1x1 PNG (valid signature, decodable by `image`).
const PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

pub fn png_bytes() -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(PNG_B64)
        .expect("embedded PNG is valid base64")
}

pub fn admin_get(path: impl Into<String>) -> Request {
    Request::get(path).as_client("admin")
}

pub fn admin_post(path: impl Into<String>, body: Value) -> Request {
    Request::post(path, body).as_client("admin")
}

pub fn admin_put(path: impl Into<String>, body: Value) -> Request {
    Request::put(path, body).as_client("admin")
}

pub fn admin_patch(path: impl Into<String>, body: Value) -> Request {
    Request::patch(path, body).as_client("admin")
}

pub fn admin_delete(path: impl Into<String>) -> Request {
    Request::delete(path).as_client("admin")
}

pub fn admin_delete_json(path: impl Into<String>, body: Value) -> Request {
    Request::delete(path).json(body).as_client("admin")
}

pub fn member_get(path: impl Into<String>) -> Request {
    Request::get(path).as_client("member")
}

pub fn member_post(path: impl Into<String>, body: Value) -> Request {
    Request::post(path, body).as_client("member")
}

pub fn member_patch(path: impl Into<String>, body: Value) -> Request {
    Request::patch(path, body).as_client("member")
}

pub fn member_put(path: impl Into<String>, body: Value) -> Request {
    Request::put(path, body).as_client("member")
}

pub fn member_delete(path: impl Into<String>) -> Request {
    Request::delete(path).as_client("member")
}

pub fn rescan_admin() -> Request {
    Request::new(
        lunad_tear_host::Method::Post,
        "/api/v1/drives/photos/rescan",
    )
    .as_client("admin")
}

pub fn expect_status(reply: &Value, expected: u16, ctx: &str) -> Result<(), Failure> {
    let status = reply.get("status").and_then(Value::as_u64).unwrap_or(0) as u16;
    if status != expected {
        return Err(Failure::assert(
            ctx,
            format!(
                "{ctx}: expected HTTP {expected}, got {status}: {}",
                reply.get("body").cloned().unwrap_or(Value::Null)
            ),
        ));
    }
    Ok(())
}

pub fn body(reply: &Value) -> &Value {
    &reply["body"]
}

pub fn expect_ok(reply: &Value, ctx: &str) -> Result<(), Failure> {
    expect_status(reply, 200, ctx)?;
    if body(reply).get("ok") != Some(&Value::Bool(true)) {
        return Err(Failure::assert(
            ctx,
            format!("{ctx}: expected ok=true, got {}", body(reply)),
        ));
    }
    Ok(())
}

pub fn sorted(mut values: Vec<String>) -> Vec<String> {
    values.sort();
    values
}

pub fn items_paths(body: &Value) -> Vec<String> {
    body.get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("path").and_then(Value::as_str))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub fn expect(condition: bool, name: &str, message: impl Into<String>) -> Result<(), Failure> {
    if condition {
        Ok(())
    } else {
        Err(Failure::assert(name, message.into()))
    }
}

pub fn expect_eq<T: PartialEq + std::fmt::Debug>(
    actual: &T,
    expected: &T,
    name: &str,
    ctx: &str,
) -> Result<(), Failure> {
    if actual == expected {
        Ok(())
    } else {
        Err(Failure::assert(
            name,
            format!("{ctx}: expected {expected:?}, got {actual:?}"),
        ))
    }
}

// --- Synthetic EXIF JPEG fixture (no image scan data needed) ---------------

pub struct ExifSpec<'a> {
    pub date: &'a str,
    pub make: Option<&'a str>,
    pub model: Option<&'a str>,
    pub lens: Option<&'a str>,
    pub iso: Option<u16>,
    pub focal: Option<(u32, u32)>,
    pub flash: Option<u16>,
    pub gps: Option<(f64, f64)>,
}

#[derive(Clone)]
struct Entry {
    tag: u16,
    typ: u16,
    count: u32,
    data: Vec<u8>,
    offset: Option<usize>,
}

impl Entry {
    fn ascii(tag: u16, value: &str) -> Self {
        let mut data = value.as_bytes().to_vec();
        data.push(0);
        while data.len() % 2 != 0 {
            data.push(0);
        }
        Self {
            tag,
            typ: 2,
            count: data.len() as u32,
            data,
            offset: None,
        }
    }

    fn short(tag: u16, value: u16) -> Self {
        Self {
            tag,
            typ: 3,
            count: 1,
            data: value.to_le_bytes().to_vec(),
            offset: None,
        }
    }

    fn long(tag: u16, value: u32) -> Self {
        Self {
            tag,
            typ: 4,
            count: 1,
            data: value.to_le_bytes().to_vec(),
            offset: None,
        }
    }

    fn rationals(tag: u16, values: &[(u32, u32)]) -> Self {
        let mut data = Vec::with_capacity(values.len() * 8);
        for (num, den) in values {
            data.extend_from_slice(&num.to_le_bytes());
            data.extend_from_slice(&den.to_le_bytes());
        }
        Self {
            tag,
            typ: 5,
            count: values.len() as u32,
            data,
            offset: None,
        }
    }
}

fn dms(value: f64) -> Vec<(u32, u32)> {
    let abs = value.abs();
    let deg = abs.trunc();
    let min_f = (abs - deg) * 60.0;
    let min = min_f.trunc();
    let sec = ((min_f - min) * 60.0 * 100.0).round() as u32;
    vec![(deg as u32, 1), (min as u32, 1), (sec, 100)]
}

fn write_ifd(entries: &[Entry], out: &mut Vec<u8>) {
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    for entry in entries {
        out.extend_from_slice(&entry.tag.to_le_bytes());
        out.extend_from_slice(&entry.typ.to_le_bytes());
        out.extend_from_slice(&entry.count.to_le_bytes());
        match entry.offset {
            Some(offset) => out.extend_from_slice(&(offset as u32).to_le_bytes()),
            None => {
                let mut inline = entry.data.clone();
                inline.resize(4, 0);
                out.extend_from_slice(&inline);
            }
        }
    }
    out.extend_from_slice(&0u32.to_le_bytes());
}

/// Build a minimal JPEG (SOI + APP1 Exif + EOI) carrying exactly the requested
/// capture metadata. Luna's EXIF reader and media sniffer accept it.
pub fn exif_jpeg(spec: ExifSpec<'_>) -> Vec<u8> {
    let mut ifd0_count = 1usize; // ExifOffset
    if spec.make.is_some() {
        ifd0_count += 1;
    }
    if spec.model.is_some() {
        ifd0_count += 1;
    }
    if spec.gps.is_some() {
        ifd0_count += 1;
    }
    let mut exif_count = 1usize; // DateTimeOriginal
    if spec.lens.is_some() {
        exif_count += 1;
    }
    if spec.iso.is_some() {
        exif_count += 1;
    }
    if spec.focal.is_some() {
        exif_count += 1;
    }
    if spec.flash.is_some() {
        exif_count += 1;
    }
    let gps_count = if spec.gps.is_some() { 4usize } else { 0 };

    let ifd0_off = 8usize;
    let ifd0_len = 2 + ifd0_count * 12 + 4;
    let exif_off = ifd0_off + ifd0_len;
    let exif_len = 2 + exif_count * 12 + 4;
    let gps_off = exif_off + exif_len;
    let gps_len = if gps_count > 0 {
        2 + gps_count * 12 + 4
    } else {
        0
    };
    let data_start = gps_off + gps_len;

    let mut ifd0 = Vec::new();
    if let Some(make) = spec.make {
        ifd0.push(Entry::ascii(0x010F, make));
    }
    if let Some(model) = spec.model {
        ifd0.push(Entry::ascii(0x0110, model));
    }
    ifd0.push(Entry::long(0x8769, exif_off as u32));
    if spec.gps.is_some() {
        ifd0.push(Entry::long(0x8825, gps_off as u32));
    }
    ifd0.sort_by_key(|e| e.tag);

    let mut exif = Vec::new();
    exif.push(Entry::ascii(0x9003, spec.date));
    if let Some(iso) = spec.iso {
        exif.push(Entry::short(0x8827, iso));
    }
    if let Some(flash) = spec.flash {
        exif.push(Entry::short(0x9209, flash));
    }
    if let Some((num, den)) = spec.focal {
        exif.push(Entry::rationals(0x920A, &[(num, den)]));
    }
    if let Some(lens) = spec.lens {
        exif.push(Entry::ascii(0xA434, lens));
    }
    exif.sort_by_key(|e| e.tag);

    let mut gps = Vec::new();
    if let Some((lat, lon)) = spec.gps {
        gps.push(Entry::ascii(0x0001, if lat < 0.0 { "S" } else { "N" }));
        gps.push(Entry::rationals(0x0002, &dms(lat)));
        gps.push(Entry::ascii(0x0003, if lon < 0.0 { "W" } else { "E" }));
        gps.push(Entry::rationals(0x0004, &dms(lon)));
        gps.sort_by_key(|e| e.tag);
    }

    // Lay out out-of-line values after all IFDs.
    let mut data = Vec::new();
    for entries in [&mut ifd0, &mut exif, &mut gps] {
        for entry in entries.iter_mut() {
            if entry.data.len() > 4 {
                if !(data_start + data.len()).is_multiple_of(2) {
                    data.push(0);
                }
                entry.offset = Some(data_start + data.len());
                data.extend_from_slice(&entry.data);
            }
        }
    }

    let mut tiff = Vec::new();
    tiff.extend_from_slice(b"II");
    tiff.extend_from_slice(&42u16.to_le_bytes());
    tiff.extend_from_slice(&8u32.to_le_bytes());
    write_ifd(&ifd0, &mut tiff);
    if tiff.len() != exif_off {
        panic!("exif IFD offset mismatch: {} != {exif_off}", tiff.len());
    }
    write_ifd(&exif, &mut tiff);
    if tiff.len() != gps_off {
        panic!("gps IFD offset mismatch: {} != {gps_off}", tiff.len());
    }
    if !gps.is_empty() {
        write_ifd(&gps, &mut tiff);
    }
    tiff.extend_from_slice(&data);

    let mut app1 = Vec::new();
    app1.extend_from_slice(b"Exif\0\0");
    app1.extend_from_slice(&tiff);
    let app1_len = (app1.len() + 2) as u16;

    let mut jpeg = Vec::new();
    jpeg.extend_from_slice(&[0xFF, 0xD8]);
    jpeg.extend_from_slice(&[0xFF, 0xE1]);
    jpeg.extend_from_slice(&app1_len.to_be_bytes());
    jpeg.extend_from_slice(&app1);
    jpeg.extend_from_slice(&[0xFF, 0xD9]);
    jpeg
}

pub fn simple_exif(date: &str, make: Option<&str>, model: Option<&str>) -> Vec<u8> {
    exif_jpeg(ExifSpec {
        date,
        make,
        model,
        lens: None,
        iso: None,
        focal: None,
        flash: None,
        gps: None,
    })
}

pub fn rich_exif() -> Vec<u8> {
    exif_jpeg(ExifSpec {
        date: "2020:01:02 15:04:05",
        make: Some("Canon"),
        model: Some("EOS R5"),
        lens: Some("RF50mm F1.2 L USM"),
        iso: Some(800),
        focal: Some((50, 1)),
        flash: Some(1),
        gps: Some((51.5074, -0.1278)),
    })
}

pub fn photo_ref(path: &str) -> Value {
    json!({ "drive_id": DRIVE, "path": path })
}
