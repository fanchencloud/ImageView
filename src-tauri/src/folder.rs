use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

pub const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "jfif", "png", "gif", "bmp", "webp", "tif", "tiff", "ico", "hdr", "dds", "tga",
];

struct FolderEntry {
    name: String,
    path: String,
    sort_key: u64,
    extension: String,
}

pub fn is_image_path(p: &Path) -> bool {
    match p.extension().and_then(|e| e.to_str()) {
        Some(ext) => IMAGE_EXTS.iter().any(|e| ext.eq_ignore_ascii_case(e)),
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
            let ea = a_rest
                .find(|c: char| !c.is_ascii_digit())
                .unwrap_or(a_rest.len());
            let eb = b_rest
                .find(|c: char| !c.is_ascii_digit())
                .unwrap_or(b_rest.len());
            let na = &a_rest[..ea];
            let nb = &b_rest[..eb];
            let digits_a = na.trim_start_matches('0');
            let digits_b = nb.trim_start_matches('0');
            let ord = digits_a
                .len()
                .cmp(&digits_b.len())
                .then_with(|| digits_a.cmp(digits_b))
                .then_with(|| na.len().cmp(&nb.len()));
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            a_rest = &a_rest[ea..];
            b_rest = &b_rest[eb..];
        } else {
            let ord = a_first
                .to_lowercase()
                .next()
                .cmp(&b_first.to_lowercase().next());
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

#[tauri::command]
pub async fn scan_folder(
    path: String,
    sort_by: String,
    descending: bool,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || scan(Path::new(&path), &sort_by, descending))
        .await
        .map_err(|e| e.to_string())?
}

fn scan(dir: &Path, sort_by: &str, descending: bool) -> Result<Vec<String>, String> {
    let mut entries = Vec::new();
    let rd = fs::read_dir(dir).map_err(|e| format!("无法读取文件夹: {}", e))?;
    for item in rd.flatten() {
        let p = item.path();
        if !is_image_path(&p) {
            continue;
        }
        let Ok(meta) = fs::metadata(&p) else { continue };
        if !meta.is_file() {
            continue;
        }
        let sort_key = match sort_by {
            "date" => meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0),
            "size" => meta.len(),
            _ => 0,
        };
        let extension = if sort_by == "type" {
            p.extension()
                .unwrap_or_default()
                .to_string_lossy()
                .to_ascii_lowercase()
        } else {
            String::new()
        };
        entries.push(FolderEntry {
            name: item.file_name().to_string_lossy().into_owned(),
            path: p.to_string_lossy().into_owned(),
            sort_key,
            extension,
        });
    }
    entries.sort_unstable_by(|a, b| {
        a.sort_key
            .cmp(&b.sort_key)
            .then_with(|| a.extension.cmp(&b.extension))
            .then_with(|| natural_cmp(&a.name, &b.name))
            .then_with(|| a.name.cmp(&b.name))
    });
    if descending {
        entries.reverse();
    }
    Ok(entries.into_iter().map(|entry| entry.path).collect())
}

fn folder_has_image(dir: &Path) -> bool {
    match fs::read_dir(dir) {
        Ok(rd) => rd.flatten().any(|e| {
            let path = e.path();
            is_image_path(&path) && path.is_file()
        }),
        Err(_) => false,
    }
}

#[tauri::command]
pub async fn list_sibling_image_folders(path: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || siblings(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())?
}

fn siblings(current: &Path) -> Result<Vec<String>, String> {
    // Keep an empty current folder as the navigation anchor.
    let mut folders = vec![current.to_path_buf()];
    if let Some(parent) = current.parent() {
        for item in fs::read_dir(parent).map_err(|e| e.to_string())?.flatten() {
            let path = item.path();
            if path != current && path.is_dir() && folder_has_image(&path) {
                folders.push(path);
            }
        }
        folders.sort_by(|a, b| {
            let name_a = a.file_name().unwrap_or_default().to_string_lossy();
            let name_b = b.file_name().unwrap_or_default().to_string_lossy();
            natural_cmp(&name_a, &name_b).then_with(|| a.cmp(b))
        });
    }
    Ok(folders
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn natural_order_handles_padding_and_large_numbers() {
        let mut names = [
            "img10",
            "img02",
            "img1",
            "img2",
            "img000",
            "img123456789012345678901",
        ];
        names.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(
            names,
            [
                "img000",
                "img1",
                "img2",
                "img02",
                "img10",
                "img123456789012345678901"
            ]
        );
    }

    #[test]
    fn scan_and_navigate_in_natural_order() {
        let root = std::env::temp_dir().join(format!("imageview-{}", rand::random::<u64>()));
        fs::create_dir(&root).unwrap();
        for folder in ["A", "B", "C", "empty"] {
            let dir = root.join(folder);
            fs::create_dir(&dir).unwrap();
            if folder != "empty" {
                fs::write(dir.join("img10.PNG"), [0]).unwrap();
            }
        }
        let b = root.join("B");
        fs::write(b.join("img2.jpg"), [0, 1]).unwrap();
        fs::write(b.join("other.txt"), []).unwrap();
        fs::create_dir(b.join("folder.png")).unwrap();
        assert_eq!(
            siblings(&b).unwrap(),
            ["A", "B", "C"].map(|n| root.join(n).to_string_lossy().into_owned())
        );
        let names = scan(&b, "name", false).unwrap();
        assert_eq!(names.len(), 2);
        assert!(names[0].ends_with("img2.jpg"));
        assert_eq!(scan(&b, "size", true).unwrap(), names);
        assert_eq!(scan(&b, "type", false).unwrap(), names);
        assert!(scan(&b, "name", true).unwrap()[0].ends_with("img10.PNG"));
        fs::remove_dir_all(root).unwrap();
    }
}
