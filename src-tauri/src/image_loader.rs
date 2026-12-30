//! Image decoding pipeline.
//!
//! Binary IPC protocol (little-endian):
//! - `load_image`:      [u32 meta_len][meta JSON][width*height*4 RGBA bytes]
//! - `load_gif_frames`: [u32 meta_len][meta JSON][u32 frame_count]
//!   then per frame: [u32 delay_ms][u32 w][u32 h][w*h*4 RGBA]

use exif::{Rational, Reader as ExifReader, Tag, Value};
use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::gif::GifDecoder;
use image::{AnimationDecoder, DynamicImage, ImageReader};
use serde::Serialize;
use std::io::{BufReader, Cursor};
use std::path::Path;
use tauri::ipc::Response;

use crate::folder::fmt_modified;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExifItem {
    pub label: String,
    pub value: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadMeta {
    pub path: String,
    pub name: String,
    pub orig_width: u32,
    pub orig_height: u32,
    /// delivered (possibly downscaled) dimensions
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub file_size: u64,
    pub modified: String,
    pub animated: bool,
    pub frame_count: u32,
    pub downscaled: bool,
    pub exif: Vec<ExifItem>,
}

// ---------------- EXIF ----------------

fn value_to_string(v: &Value) -> Option<String> {
    match v {
        Value::Ascii(parts) => {
            let s = parts
                .iter()
                .map(|p| {
                    String::from_utf8_lossy(p)
                        .trim_end_matches('\0')
                        .trim()
                        .to_string()
                })
                .collect::<Vec<_>>()
                .join(" ");
            if s.is_empty() {
                None
            } else {
                Some(s)
            }
        }
        Value::Short(xs) => Some(
            xs.iter()
                .map(|x| x.to_string())
                .collect::<Vec<_>>()
                .join(", "),
        ),
        Value::Long(xs) => Some(
            xs.iter()
                .map(|x| x.to_string())
                .collect::<Vec<_>>()
                .join(", "),
        ),
        Value::Byte(xs) => Some(
            xs.iter()
                .map(|x| x.to_string())
                .collect::<Vec<_>>()
                .join(", "),
        ),
        _ => None,
    }
}

fn fmt_exposure(r: Rational) -> String {
    let n = r.num as f64;
    let d = r.denom as f64;
    if n <= 0.0 || d <= 0.0 {
        return "—".into();
    }
    let v = n / d;
    if v < 1.0 {
        format!("1/{} s", (d / n).round())
    } else if v < 10.0 {
        format!("{:.1} s", v)
    } else {
        format!("{:.0} s", v)
    }
}

fn fmt_rational_1(r: Rational, suffix: &str) -> String {
    if r.denom == 0 {
        return "—".into();
    }
    format!("{:.1}{}", r.to_f64(), suffix)
}

fn gps_degrees(values: &[Rational]) -> Option<f64> {
    let [deg, min, sec, ..] = values else {
        return None;
    };
    if deg.denom == 0 || min.denom == 0 || sec.denom == 0 {
        return None;
    }
    Some(deg.to_f64() + min.to_f64() / 60.0 + sec.to_f64() / 3600.0)
}

/// Returns (friendly items, orientation).
fn parse_exif(bytes: &[u8]) -> (Vec<ExifItem>, u32) {
    let mut items: Vec<ExifItem> = Vec::new();
    let mut orientation: u32 = 1;
    let mut gps_lat: Option<f64> = None;
    let mut gps_lon: Option<f64> = None;
    let mut lat_ref = String::new();
    let mut lon_ref = String::new();

    let reader = ExifReader::new();
    let exif = match reader.read_from_container(&mut BufReader::new(Cursor::new(bytes))) {
        Ok(e) => e,
        Err(_) => return (items, orientation),
    };

    fn push_field(items: &mut Vec<ExifItem>, label: &str, f: &exif::Field) {
        if let Some(s) = value_to_string(&f.value) {
            if !s.trim().is_empty() {
                items.push(ExifItem {
                    label: label.to_string(),
                    value: s,
                });
            }
        }
    }

    for f in exif.fields() {
        match f.tag {
            Tag::Orientation => {
                if let Value::Short(xs) = &f.value {
                    if let Some(&o) = xs.first() {
                        orientation = o as u32;
                    }
                }
            }
            Tag::ExposureTime => {
                if let Value::Rational(xs) = &f.value {
                    if let Some(r) = xs.first() {
                        items.push(ExifItem {
                            label: "曝光时间".into(),
                            value: fmt_exposure(*r),
                        });
                    }
                }
            }
            Tag::FNumber => {
                if let Value::Rational(xs) = &f.value {
                    if let Some(r) = xs.first() {
                        items.push(ExifItem {
                            label: "光圈".into(),
                            value: fmt_rational_1(*r, ""),
                        });
                    }
                }
            }
            Tag::FocalLength => {
                if let Value::Rational(xs) = &f.value {
                    if let Some(r) = xs.first() {
                        items.push(ExifItem {
                            label: "焦距".into(),
                            value: fmt_rational_1(*r, " mm"),
                        });
                    }
                }
            }
            Tag::FocalLengthIn35mmFilm => {
                if let Value::Rational(xs) = &f.value {
                    if let Some(r) = xs.first() {
                        items.push(ExifItem {
                            label: "等效焦距".into(),
                            value: fmt_rational_1(*r, " mm"),
                        });
                    }
                }
            }
            Tag::Make => push_field(&mut items, "相机厂商", f),
            Tag::Model => push_field(&mut items, "相机型号", f),
            Tag::LensModel => push_field(&mut items, "镜头", f),
            Tag::DateTimeOriginal => push_field(&mut items, "拍摄时间", f),
            Tag::DateTime => push_field(&mut items, "日期时间", f),
            Tag::DateTimeDigitized => push_field(&mut items, "数字化时间", f),
            Tag::ISOSpeed => push_field(&mut items, "ISO", f),
            Tag::Software => push_field(&mut items, "软件", f),
            Tag::Artist => push_field(&mut items, "作者", f),
            Tag::Copyright => push_field(&mut items, "版权", f),
            Tag::GPSLatitude => {
                if let Value::Rational(xs) = &f.value {
                    gps_lat = gps_degrees(xs);
                }
            }
            Tag::GPSLongitude => {
                if let Value::Rational(xs) = &f.value {
                    gps_lon = gps_degrees(xs);
                }
            }
            Tag::GPSLatitudeRef => {
                if let Some(s) = value_to_string(&f.value) {
                    lat_ref = s;
                }
            }
            Tag::GPSLongitudeRef => {
                if let Some(s) = value_to_string(&f.value) {
                    lon_ref = s;
                }
            }
            _ => {}
        }
    }

    if let (Some(lat), Some(lon)) = (gps_lat, gps_lon) {
        if lat <= 90.0 && lon <= 180.0 {
            items.push(ExifItem {
                label: "GPS".into(),
                value: format!("{:.6}° {} {:.6}° {}", lat, lat_ref, lon, lon_ref),
            });
        }
    }

    items.retain(|i| !i.value.trim().is_empty());
    (items, orientation)
}

fn apply_orientation(img: DynamicImage, o: u32) -> DynamicImage {
    match o {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate90().fliph().rotate180(),
        8 => img.rotate270(),
        _ => img,
    }
}

// ---------------- decoding ----------------

fn decode_image(bytes: &[u8], path: &Path) -> Result<(DynamicImage, String), String> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("无法识别图像格式: {}", e))?;
    // TGA has no reliable magic bytes. Prefer the detected format when available.
    if reader.format().is_none()
        && path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("tga"))
    {
        reader.set_format(image::ImageFormat::Tga);
    }
    let fmt = reader.format().ok_or("不支持的图像格式")?;
    let img = reader
        .decode()
        .map_err(|e| format!("图像解码失败: {}", e))?;
    Ok((img, format!("{:?}", fmt).to_lowercase()))
}

fn alg_for(filter: &str) -> ResizeAlg {
    match filter {
        "bilinear" => ResizeAlg::Convolution(FilterType::Bilinear),
        "bicubic" => ResizeAlg::Convolution(FilterType::CatmullRom),
        _ => ResizeAlg::Convolution(FilterType::Lanczos3),
    }
}

/// Downscale only (never upscale); no-op when already within bounds.
fn resize_to(
    img: DynamicImage,
    max_w: u32,
    max_h: u32,
    filter: &str,
) -> Result<DynamicImage, String> {
    if max_w == 0 || max_h == 0 {
        return Ok(img);
    }
    let (w, h) = (img.width(), img.height());
    let scale = (max_w as f64 / w as f64).min(max_h as f64 / h as f64);
    if scale >= 1.0 {
        return Ok(img);
    }
    let dw = ((w as f64) * scale).round().max(1.0) as u32;
    let dh = ((h as f64) * scale).round().max(1.0) as u32;
    // fast_image_resize requires source and destination to have the exact same
    // pixel type. DynamicImage can be any variant (JPEG decodes to RGB8/U8x3,
    // grayscale to Luma8, 16-bit PNGs to U16x4, ...) while dst is always
    // RGBA8 — so normalize the source to RGBA8 first, otherwise resizing any
    // non-RGBA8 image fails with "Pixel type of source image does not match".
    let src = DynamicImage::ImageRgba8(img.into_rgba8());
    let mut dst = image::ImageBuffer::new(dw, dh);
    let opts = ResizeOptions::new().resize_alg(alg_for(filter));
    let mut resizer = Resizer::new();
    resizer
        .resize(&src, &mut dst, Some(&opts))
        .map_err(|e| format!("图像缩放失败: {}", e))?;
    Ok(DynamicImage::ImageRgba8(dst))
}

fn mtime_str(st: &std::fs::Metadata) -> String {
    let secs = st
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    fmt_modified(secs)
}

fn file_name_of(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string())
}

#[tauri::command]
pub async fn load_image(
    path: String,
    max_w: u32,
    max_h: u32,
    filter: String,
    exif_rotation: bool,
) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        load_still(&path, max_w, max_h, &filter, exif_rotation)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn load_still(
    path: &str,
    max_w: u32,
    max_h: u32,
    filter: &str,
    exif_rotation: bool,
) -> Result<Response, String> {
    let p = Path::new(path);
    let st = std::fs::metadata(p).map_err(|_| format!("无法打开文件: {}", path))?;
    let bytes = std::fs::read(p).map_err(|e| format!("读取文件失败: {}", e))?;

    let (mut img, format) = decode_image(&bytes, p)?;

    let (exif_items, orientation) = parse_exif(&bytes);
    if exif_rotation && orientation > 1 {
        img = apply_orientation(img, orientation);
    }

    let orig = (img.width(), img.height());
    let img = resize_to(img, max_w, max_h, filter)?;
    let downscaled = img.width() < orig.0 || img.height() < orig.1;

    let meta = LoadMeta {
        name: file_name_of(path),
        orig_width: orig.0,
        orig_height: orig.1,
        width: img.width(),
        height: img.height(),
        format: format.clone(),
        file_size: st.len(),
        modified: mtime_str(&st),
        animated: format == "gif",
        frame_count: 0,
        downscaled,
        exif: exif_items,
        path: path.to_owned(),
    };

    let rgba = img.into_rgba8();
    let meta_json = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    let mut blob = Vec::with_capacity(4 + meta_json.len() + (rgba.as_raw().len()));
    blob.extend_from_slice(&(meta_json.len() as u32).to_le_bytes());
    blob.extend_from_slice(&meta_json);
    blob.extend_from_slice(rgba.as_raw());
    Ok(Response::new(blob))
}

const GIF_MAX_FRAMES: usize = 600;
const GIF_MEM_BUDGET: u64 = 400 * 1024 * 1024;

#[tauri::command]
pub async fn load_gif_frames(
    path: String,
    max_w: u32,
    max_h: u32,
    filter: String,
) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        gif_bytes(&path, max_w, max_h, &filter).map(Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn gif_bytes(path: &str, max_w: u32, max_h: u32, filter: &str) -> Result<Vec<u8>, String> {
    let p = Path::new(path);
    let st = std::fs::metadata(p).map_err(|_| format!("无法打开文件: {}", path))?;
    let file = std::fs::File::open(p).map_err(|e| format!("读取文件失败: {}", e))?;
    let decoder =
        GifDecoder::new(BufReader::new(file)).map_err(|e| format!("GIF 解码失败: {}", e))?;

    let mut frames = decoder.into_frames().take(GIF_MAX_FRAMES);
    let first = frames
        .next()
        .ok_or("GIF 文件中没有可解码的帧")?
        .map_err(|e| format!("GIF 帧解码失败: {}", e))?;
    let orig_width = first.buffer().width();
    let orig_height = first.buffer().height();
    let mut budget = GIF_MEM_BUDGET;
    let mut count = 0u32;
    let mut blob = Vec::new();
    let mut meta = LoadMeta {
        name: file_name_of(path),
        orig_width,
        orig_height,
        width: 0,
        height: 0,
        format: "gif".into(),
        file_size: st.len(),
        modified: mtime_str(&st),
        animated: true,
        frame_count: GIF_MAX_FRAMES as u32,
        downscaled: false,
        exif: Vec::new(),
        path: path.to_owned(),
    };
    let mut header_len = 0;
    let mut resizer = Resizer::new();
    let opts = ResizeOptions::new().resize_alg(alg_for(filter));
    for frame in std::iter::once(Ok(first)).chain(frames) {
        let frame = frame.map_err(|e| format!("GIF 帧解码失败: {}", e))?;
        let (n, d) = frame.delay().numer_denom_ms();
        let ms = if d == 0 {
            100
        } else {
            (n as f64 / d as f64).round() as u32
        }
        .clamp(20, 10_000);
        let buf = frame.into_buffer();
        let out = if max_w > 0 && max_h > 0 && (buf.width() > max_w || buf.height() > max_h) {
            let scale = (max_w as f64 / buf.width() as f64).min(max_h as f64 / buf.height() as f64);
            let dw = (buf.width() as f64 * scale).round().max(1.0) as u32;
            let dh = (buf.height() as f64 * scale).round().max(1.0) as u32;
            let mut dst = image::RgbaImage::new(dw, dh);
            resizer
                .resize(&buf, &mut dst, Some(&opts))
                .map_err(|e| format!("GIF 帧缩放失败: {}", e))?;
            dst
        } else {
            buf
        };
        let px = out.as_raw().len() as u64;
        if px > budget {
            break;
        }
        if count == 0 {
            meta.width = out.width();
            meta.height = out.height();
            meta.downscaled = meta.width < orig_width || meta.height < orig_height;
            // Reserve the largest possible frame-count field. JSON permits trailing
            // spaces, so we can patch the header without moving the frame payload.
            header_len = serde_json::to_vec(&meta).map_err(|e| e.to_string())?.len();
            blob.resize(8 + header_len, b' ');
        }
        budget -= px;
        count += 1;
        blob.extend_from_slice(&ms.to_le_bytes());
        blob.extend_from_slice(&out.width().to_le_bytes());
        blob.extend_from_slice(&out.height().to_le_bytes());
        blob.extend_from_slice(out.as_raw());
        if budget < px {
            break;
        }
    }
    if count == 0 {
        return Err("GIF 单帧超出内存限制".into());
    }
    meta.frame_count = count;
    let json = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    blob[..4].copy_from_slice(&(header_len as u32).to_le_bytes());
    blob[4..4 + json.len()].copy_from_slice(&json);
    blob[4 + header_len..8 + header_len].copy_from_slice(&count.to_le_bytes());
    Ok(blob)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression: fast_image_resize rejects a resize when source and
    /// destination pixel types differ. DynamicImage can hold any variant
    /// (JPEG decodes to RGB8/U8x3, grayscale PNGs to Luma8, 16-bit PNGs to
    /// U16x4, ...) while the destination buffer is always RGBA8, so every
    /// non-RGBA8 source used to fail with "Pixel type of source image does
    /// not match to destination image" whenever a downscale was needed.
    #[test]
    fn resize_to_normalizes_non_rgba_sources() {
        let rgb = DynamicImage::ImageRgb8(image::ImageBuffer::from_fn(200, 100, |x, _y| {
            image::Rgb([(x % 256) as u8, 64, 128])
        }));
        let out = resize_to(rgb, 100, 100, "lanczos3").expect("RGB8 source must resize");
        assert_eq!((out.width(), out.height()), (100, 50));

        let gray = DynamicImage::ImageLuma8(image::ImageBuffer::from_fn(200, 100, |x, y| {
            image::Luma([((x + y) % 256) as u8])
        }));
        let out = resize_to(gray, 100, 100, "bicubic").expect("Luma8 source must resize");
        assert_eq!((out.width(), out.height()), (100, 50));

        let rgba = DynamicImage::ImageRgba8(image::ImageBuffer::from_fn(200, 100, |x, _y| {
            image::Rgba([(x % 256) as u8, 0, 0, 255])
        }));
        let out = resize_to(rgba, 100, 100, "bilinear").expect("RGBA8 source must resize");
        assert_eq!((out.width(), out.height()), (100, 50));
    }

    #[test]
    fn tga_fallback_and_orientation_dimensions() {
        let img = DynamicImage::new_rgb8(40, 20);
        let mut bytes = Vec::new();
        img.write_to(&mut Cursor::new(&mut bytes), image::ImageFormat::Tga)
            .unwrap();
        let (img, format) = decode_image(&bytes, Path::new("test.TGA")).unwrap();
        assert_eq!(format, "tga");
        let oriented = apply_orientation(img, 6);
        assert_eq!((oriented.width(), oriented.height()), (20, 40));
    }

    #[test]
    fn gps_includes_minutes_and_seconds() {
        let r = |num| Rational { num, denom: 1 };
        assert_eq!(gps_degrees(&[r(30), r(15), r(36)]), Some(30.26));
        assert!(gps_degrees(&[r(30)]).is_none());
    }

    #[test]
    fn gif_payload_matches_header_and_frames() {
        let path = std::env::temp_dir().join(format!("imageview-{}.gif", rand::random::<u64>()));
        {
            let mut encoder =
                image::codecs::gif::GifEncoder::new(std::fs::File::create(&path).unwrap());
            for ms in [10, 100] {
                encoder
                    .encode_frame(image::Frame::from_parts(
                        image::RgbaImage::new(8, 4),
                        0,
                        0,
                        image::Delay::from_numer_denom_ms(ms, 1),
                    ))
                    .unwrap();
            }
        }
        let data = gif_bytes(path.to_str().unwrap(), 4, 4, "bilinear").unwrap();
        std::fs::remove_file(path).unwrap();
        let u32_at =
            |offset: usize| u32::from_le_bytes(data[offset..offset + 4].try_into().unwrap());
        let end = 4 + u32_at(0) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&data[4..end]).unwrap();
        assert_eq!(meta["frameCount"], 2);
        assert_eq!(u32_at(end), 2);
        assert_eq!(
            (u32_at(end + 4), u32_at(end + 8), u32_at(end + 12)),
            (20, 4, 2)
        );
        assert_eq!(u32_at(end + 4 + 12 + 32), 100);
        assert_eq!(data.len(), end + 4 + 2 * (12 + 32));
    }
}
