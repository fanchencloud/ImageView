use serde::Serialize;
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

pub const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "jfif", "png", "gif", "bmp", "webp", "tif", "tiff", "ico", "hdr", "dds", "tga",
];

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntry {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub modified: String,
    pub modified_secs: u64,
}

pub fn is_image_path(p: &Path) -> bool {
    match p.extension().and_then(|e| e.to_str()) {
        Some(ext) => IMAGE_EXTS.contains(&ext.to_lowercase().as_str()),
        None => false,
    }
}

/// Natural (digit-aware) filename comparison: img2.png < img10.png
pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let mut a_rest = a;
    let mut b_rest = b;
    loop {
        if a_rest.is_empty() || b_rest.is_empty() {
            return a_rest.len().cmp(&b_rest.len());
        }
        let a_first = a_rest.chars().next().unwrap();
        let b_first = b_rest.chars().next().unwrap();
        if a_first.is_ascii_digit() && b_first.is_ascii_digit() {
            // consume digit runs, compare numerically
            let ea = a_rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(a_rest.len());
            let eb = b_rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(b_rest.len());
            let na = &a_rest[..ea];
            let nb = &b_rest[..eb];
            let ord = na.trim_start_matches('0').len().cmp(&nb.trim_start_matches('0').len());
            let ord = match ord {
                std::cmp::Ordering::Equal => na.cmp(nb),
                other => other,
            };
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            a_rest = &a_rest[ea..];
            b_rest = &b_rest[eb..];
        } else {
            let ord = a_first.to_lowercase().next().cmp(&b_first.to_lowercase().next());
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            a_rest = &a_rest[a_first.len_utf8()..];
            b_rest = &b_rest[b_first.len_utf8()..];
        }
    }
}

/// Days-from-civil -> (y, m, d). Howard Hinnant's algorithm.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m, d)
}

pub fn fmt_modified(secs: i64) -> String {
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60
    )
}

fn mtime_secs(p: &Path) -> u64 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[tauri::command]
pub fn scan_folder(path: String, sort_by: String, descending: bool) -> Result<Vec<FolderEntry>, String> {
    let dir = Path::new(&path);
    if !dir.is_dir() {
        return Err(format!("文件夹不存在: {}", path));
    }
    let mut entries: Vec<FolderEntry> = Vec::new();
    let rd = fs::read_dir(dir).map_err(|e| format!("无法读取文件夹: {}", e))?;
    for item in rd.flatten() {
        let p = item.path();
        if !p.is_file() || !is_image_path(&p) {
            continue;
        }
        let Ok(meta) = fs::metadata(&p) else { continue };
        let secs = mtime_secs(&p) as i64;
        entries.push(FolderEntry {
            name: item.file_name().to_string_lossy().into_owned(),
            path: p.to_string_lossy().into_owned(),
            size: meta.len(),
            modified: fmt_modified(secs),
            modified_secs: secs as u64,
        });
    }
    let ext_of = |e: &FolderEntry| {
        Path::new(&e.path)
            .extension()
            .map(|x| x.to_string_lossy().to_lowercase())
            .unwrap_or_default()
    };
    match sort_by.as_str() {
        "date" => entries.sort_by(|a, b| a.modified_secs.cmp(&b.modified_secs)),
        "size" => entries.sort_by(|a, b| a.size.cmp(&b.size)),
        "type" => entries.sort_by(|a, b| ext_of(a).cmp(&ext_of(b)).then(natural_cmp(&a.name, &b.name))),
        _ => entries.sort_by(|a, b| natural_cmp(&a.name, &b.name)),
    }
    if descending {
        entries.reverse();
    }
    Ok(entries)
}

fn folder_has_image(dir: &Path) -> bool {
    match fs::read_dir(dir) {
        Ok(rd) => rd.flatten().any(|e| e.path().is_file() && is_image_path(&e.path())),
        Err(_) => false,
    }
}

/// Lists image-containing folders around the current one (for [ / ] navigation).
/// Returns the current folder first (if it contains images), then sibling
/// subfolders in natural order.
#[tauri::command]
pub fn list_sibling_image_folders(path: String) -> Result<Vec<String>, String> {
    let p = Path::new(&path);
    let current = if p.is_dir() {
        p.to_path_buf()
    } else {
        p.parent().map(|x| x.to_path_buf()).unwrap_or_else(|| p.to_path_buf())
    };
    let mut result: Vec<String> = Vec::new();
    if folder_has_image(&current) {
        result.push(current.to_string_lossy().into_owned());
    }
    if let Some(parent) = current.parent() {
        let mut subs: Vec<std::path::PathBuf> = Vec::new();
        if let Ok(rd) = fs::read_dir(parent) {
            for e in rd.flatten() {
                let pp = e.path();
                if pp.is_dir() && pp != current && folder_has_image(&pp) {
                    subs.push(pp);
                }
            }
        }
        subs.sort_by(|a, b| {
            natural_cmp(
                &a.file_name().map(|x| x.to_string_lossy().into_owned()).unwrap_or_default(),
                &b.file_name().map(|x| x.to_string_lossy().into_owned()).unwrap_or_default(),
            )
        });
        for s in subs {
            result.push(s.to_string_lossy().into_owned());
        }
    }
    Ok(result)
}