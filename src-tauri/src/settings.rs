use serde::{Deserialize, Serialize};
use std::fs;
use tauri::{AppHandle, Manager};

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    /// 0=actual 1=fit 2=fitWidth 3=dualL2R 4=dualR2L
    pub view_mode: u8,
    pub stretch_small: bool,
    /// bilinear | bicubic | lanczos
    pub interpolation: String,
    pub exif_rotation: bool,
    /// name | date | size | type
    pub sort_by: String,
    pub sort_descending: bool,
    /// seconds; 0 = slideshow stopped
    pub slideshow_interval: u16,
    pub slideshow_loop: bool,
    pub slideshow_random: bool,
    /// none | fade | slide | flip
    pub page_fx: String,
    pub click_sides_paging: bool,
    /// zoom | paging
    pub wheel_mode: String,
    /// hover | always — toolbar visibility mode
    pub toolbar_mode: String,
    pub always_on_top: bool,
    pub last_folder: String,
    pub recent_folders: Vec<String>,
    /// [x, y, width, height] in physical pixels
    pub window_bounds: Option<[f64; 4]>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            view_mode: 1,
            stretch_small: false,
            interpolation: "lanczos".into(),
            exif_rotation: true,
            sort_by: "name".into(),
            sort_descending: false,
            slideshow_interval: 0,
            slideshow_loop: true,
            slideshow_random: false,
            page_fx: "fade".into(),
            click_sides_paging: true,
            wheel_mode: "zoom".into(),
            toolbar_mode: "hover".into(),
            always_on_top: false,
            last_folder: String::new(),
            recent_folders: Vec::new(),
            window_bounds: None,
        }
    }
}

fn settings_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("settings.json"))
}

pub fn load_from_disk(app: &AppHandle) -> Result<AppSettings, String> {
    let f = settings_file(app).ok_or("无法确定配置目录")?;
    if !f.exists() {
        return Ok(AppSettings::default());
    }
    let s = fs::read_to_string(&f).map_err(|e| e.to_string())?;
    Ok(serde_json::from_str(&s).unwrap_or_default())
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> Result<AppSettings, String> {
    load_from_disk(&app)
}

#[tauri::command]
pub fn save_settings(app: AppHandle, settings: AppSettings) -> Result<(), String> {
    let f = settings_file(&app).ok_or("无法确定配置目录")?;
    if let Some(dir) = f.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(&f, json).map_err(|e| e.to_string())?;
    // Apply side effects immediately.
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_always_on_top(settings.always_on_top);
    }
    Ok(())
}