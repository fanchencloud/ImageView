mod file_ops;
mod folder;
mod image_loader;
mod settings;

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

/// Paths passed at startup or by a second instance, drained by the frontend.
pub struct PendingPaths(pub Mutex<Vec<String>>);

#[tauri::command]
fn take_pending_paths(state: tauri::State<'_, PendingPaths>) -> Vec<String> {
    let mut guard = state.0.lock().unwrap();
    std::mem::take(&mut *guard)
}

// Resolve relative arguments at the sending instance. Preserve symbolic links
// so deleting a selected link never targets its referent.
fn argument_paths(args: impl Iterator<Item = String>, cwd: &Path) -> Vec<String> {
    args.filter(|a| !a.is_empty())
        .map(|a| {
            let path: PathBuf = cwd.join(a).components().collect();
            path.to_string_lossy().into_owned()
        })
        .collect()
}

#[tauri::command]
fn resolve_path(path: String) -> Result<(String, Option<String>), String> {
    let p = Path::new(&path);
    if p.is_dir() {
        return Ok((path, None));
    }
    if !p.is_file() {
        return Err(format!("路径不存在: {}", path));
    }
    if !folder::is_image_path(p) {
        return Err(format!("不支持的文件类型: {}", path));
    }
    let dir = p
        .parent()
        .ok_or("无法确定父目录")?
        .to_string_lossy()
        .into_owned();
    Ok((dir, Some(path)))
}

fn restore_window(app: &tauri::App) {
    let Ok(settings) = settings::load_from_disk(app.handle()) else {
        return;
    };
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    if settings.always_on_top {
        let _ = win.set_always_on_top(true);
    }
    let Some([x, y, w, h]) = settings.window_bounds else {
        return;
    };
    if w <= 0.0 || h <= 0.0 {
        return;
    }
    // A monitor may have been unplugged. Only restore a reachable title bar.
    if let Ok(monitors) = win.available_monitors() {
        for monitor in monitors {
            let pos = monitor.position();
            let size = monitor.size();
            let left = pos.x as f64;
            let top = pos.y as f64;
            if x + w.min(size.width as f64) >= left + 80.0
                && x < left + size.width as f64 - 80.0
                && y >= top
                && y < top + size.height as f64 - 32.0
            {
                let _ = win.set_size(tauri::PhysicalSize::new(
                    (w as u32).min(size.width),
                    (h as u32).min(size.height),
                ));
                let _ = win.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
                break;
            }
        }
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            use tauri::Emitter;
            // The plugin forwards the full argv of the second instance on
            // every platform (Linux D-Bus / Windows WM_COPYDATA / macOS),
            // starting with the executable path itself. Skip element 0 to
            // match the startup path in `setup`, otherwise the executable
            // path ends up queued as a "file to open" and the frontend
            // shows a bogus error toast.
            if let Some(state) = app.try_state::<PendingPaths>() {
                if let Ok(mut pending) = state.0.lock() {
                    pending.extend(argument_paths(argv.into_iter().skip(1), Path::new(&cwd)));
                }
            }
            let _ = app.emit("imageview://open-paths", ());
        }))
        .setup(|app| {
            let args = argument_paths(std::env::args().skip(1), &std::env::current_dir()?);
            app.manage(PendingPaths(Mutex::new(args)));
            restore_window(app);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            take_pending_paths,
            resolve_path,
            image_loader::load_image,
            image_loader::load_gif_frames,
            folder::scan_folder,
            folder::list_sibling_image_folders,
            file_ops::delete_to_trash,
            file_ops::copy_image_to_clipboard,
            file_ops::set_wallpaper,
            settings::get_settings,
            settings::save_settings,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_line_paths_use_the_callers_directory() {
        let cwd = std::env::current_dir().unwrap();
        let args = vec![
            "".into(),
            "b.png".into(),
            "./b.png".into(),
            cwd.to_string_lossy().into_owned(),
        ];
        let paths = argument_paths(args.into_iter(), &cwd);
        assert_eq!(paths.len(), 3);
        assert_eq!(Path::new(&paths[0]), cwd.join("b.png"));
        assert_eq!(paths[0], paths[1]);
        assert_eq!(Path::new(&paths[2]), cwd);
    }
}
