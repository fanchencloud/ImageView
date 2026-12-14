#[cfg(target_os = "linux")]
use std::io::Write;
#[cfg(target_os = "linux")]
use std::process::{Command, Stdio};

#[tauri::command]
pub fn delete_to_trash(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err("文件不存在".into());
    }
    trash::delete(p).map_err(|e| format!("移入回收站失败: {}", e))?;
    Ok(())
}

/// Writes encoded image bytes (base64) to `path`, overwriting if present.
/// Used by the (experimental) edit feature to save annotated images.
#[tauri::command]
pub fn write_image_file(path: String, data: String) -> Result<(), String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|e| format!("图像数据解码失败: {}", e))?;
    let p = std::path::Path::new(&path);
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err("目标目录不存在".into());
        }
    }
    std::fs::write(p, &bytes).map_err(|e| format!("写入文件失败: {}", e))?;
    Ok(())
}

/// Copies the image (as PNG) to the system clipboard.
/// Linux: pipes to wl-copy (Wayland) or xclip (X11).
/// Windows: not supported yet in this version (frontend falls back to copying the path).
#[tauri::command]
pub async fn copy_image_to_clipboard(path: String) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        use image::ImageEncoder;
        let img = image::open(&path).map_err(|e| format!("无法打开图像: {}", e))?;
        // Cap giant images for clipboard sanity.
        let img = if img.width() > 8000 || img.height() > 8000 {
            img.resize(8000, 8000, image::imageops::FilterType::Lanczos3)
        } else {
            img
        };
        let rgba = img.to_rgba8();
        let mut png: Vec<u8> = Vec::new();
        {
            let mut cursor = std::io::Cursor::new(&mut png);
            let mut encoder = image::codecs::png::PngEncoder::new(&mut cursor);
            encoder
                .write_image(
                    rgba.as_raw(),
                    rgba.width(),
                    rgba.height(),
                    image::ColorType::Rgba8,
                )
                .map_err(|e| e.to_string())?;
        }
        let candidates: [(&str, Vec<&str>); 2] = [
            ("wl-copy", vec!["--type", "image/png"]),
            ("xclip", vec!["-selection", "clipboard", "-t", "image/png"]),
        ];
        for (cmd, args) in candidates {
            if let Ok(mut child) = Command::new(cmd)
                .args(&args)
                .stdin(Stdio::piped())
                .spawn()
            {
                if let Some(mut stdin) = child.stdin.take() {
                    let _ = stdin.write_all(&png);
                }
                if let Ok(status) = child.wait() {
                    if status.success() {
                        return Ok(());
                    }
                }
            }
        }
        Err("未找到 wl-copy 或 xclip，无法复制图像到剪贴板".into())
    }
    #[cfg(target_os = "windows")]
    {
        let _ = path;
        Err("WINDOWS_PATH_FALLBACK".into())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = path;
        Err("不支持的平台".into())
    }
}

#[cfg(target_os = "linux")]
fn path_to_file_uri(p: &std::path::Path) -> Result<String, String> {
    let abs = std::fs::canonicalize(p).map_err(|e| e.to_string())?;
    let mut s = String::from("file://");
    for b in abs.to_string_lossy().as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                s.push(*b as char)
            }
            _ => s.push_str(&format!("%{:02X}", b)),
        }
    }
    Ok(s)
}

#[tauri::command]
pub fn set_wallpaper(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err("文件不存在".into());
    }
    #[cfg(target_os = "linux")]
    {
        let uri = path_to_file_uri(p)?;
        let out = Command::new("gsettings")
            .args([
                "set",
                "org.gnome.desktop.background",
                "picture-uri",
                uri.as_str(),
            ])
            .output()
            .map_err(|e| format!("gsettings 不可用: {}", e))?;
        if !out.status.success() {
            return Err(format!(
                "设置壁纸失败: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        // GNOME 42+ dark variant (best effort).
        let _ = Command::new("gsettings")
            .args([
                "set",
                "org.gnome.desktop.background",
                "picture-uri-dark",
                uri.as_str(),
            ])
            .output();
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::UI::WindowsAndMessaging::{
            SystemParametersInfoW, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS, SPI_SETDESKWALLPAPER,
        };
        let mut path_w: Vec<u16> = path.encode_utf16().collect();
        path_w.push(0);
        // SPIF_UPDATEINIFILE (0x01) | SPIF_SENDCHANGE (0x02)
        let flags = SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0x01 | 0x02);
        unsafe {
            SystemParametersInfoW(
                SPI_SETDESKWALLPAPER,
                0,
                Some(path_w.as_ptr() as *mut std::ffi::c_void),
                flags,
            )
            .map_err(|e| format!("设置壁纸失败: {}", e))?;
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = p;
        Err("不支持的平台".into())
    }
}