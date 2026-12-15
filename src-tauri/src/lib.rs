mod file_ops;
mod folder;
mod image_loader;
mod settings;

use std::sync::Mutex;
use tauri::Manager;

/// Paths passed at startup or by a second instance, drained by the frontend.
pub struct PendingPaths(pub Mutex<Vec<String>>);

#[tauri::command]
fn take_pending_paths(state: tauri::State<'_, PendingPaths>) -> Vec<String> {
    let mut guard = state.0.lock().unwrap();
    std::mem::take(&mut *guard)
}

/// Returns "dir" | "file" | "missing" for a path.
#[tauri::command]
fn path_kind(path: String) -> String {
    let p = std::path::Path::new(&path);
    if p.is_dir() {
        "dir".into()
    } else if p.is_file() {
        "file".into()
    } else {
        "missing".into()
    }
}

fn restore_window(app: &tauri::App) {
    if let Ok(dir) = app.path().app_config_dir() {
        let f = dir.join("settings.json");
        if let Ok(s) = std::fs::read_to_string(&f) {
            if let Ok(settings) = serde_json::from_str::<settings::AppSettings>(&s) {
                if let Some(win) = app.get_webview_window("main") {
                    if settings.always_on_top {
                        let _ = win.set_always_on_top(true);
                    }
                }
            }
        }
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            use tauri::Emitter;
            // The plugin forwards the full argv of the second instance on
            // every platform (Linux D-Bus / Windows WM_COPYDATA / macOS),
            // starting with the executable path itself. Skip element 0 to
            // match the startup path in `setup`, otherwise the executable
            // path ends up queued as a "file to open" and the frontend
            // shows a bogus error toast.
            if let Some(state) = app.try_state::<PendingPaths>() {
                if let Ok(mut pending) = state.0.lock() {
                    pending.extend(argv.into_iter().skip(1).filter(|a| !a.is_empty()));
                }
            }
            let _ = app.emit("imageview://open-paths", ());
        }))
        .setup(|app| {
            let args: Vec<String> = std::env::args().skip(1).collect();
            app.manage(PendingPaths(Mutex::new(args)));
            restore_window(app);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            take_pending_paths,
            path_kind,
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