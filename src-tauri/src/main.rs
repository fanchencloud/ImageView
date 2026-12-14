// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // WebView2 (Chromium) browser flags, merged into
    // WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS (respecting anything the user
    // already set):
    //
    // --no-proxy-server: all content is local, so the embedded browser must
    //   never route requests through the system proxy.
    //
    // --no-sandbox: workaround for a Windows Insider + WebView2 regression
    //   (observed on Windows 11 build 26300 with WebView2 158): sandboxed
    //   renderer processes fail to spawn, so no document is ever rendered and
    //   the window stays blank white. Disabling the Chromium sandbox makes
    //   renderer spawning succeed again. This slightly lowers the browser's
    //   defense-in-depth; remove this flag once the OS/runtime combination is
    //   fixed upstream (track: tauri-apps/wry, MicrosoftEdge/WebView2Feedback).
    #[cfg(target_os = "windows")]
    {
        const KEY: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
        let mut flags = std::env::var(KEY).unwrap_or_default();
        if !flags.contains("--no-proxy-server") && !flags.contains("--proxy-server") {
            if !flags.is_empty() {
                flags.push(' ');
            }
            flags.push_str("--no-proxy-server");
        }
        if !flags.contains("--no-sandbox") {
            if !flags.is_empty() {
                flags.push(' ');
            }
            flags.push_str("--no-sandbox");
        }
        if std::env::var(KEY).ok().as_deref() != Some(flags.as_str()) {
            std::env::set_var(KEY, flags);
        }
    }
    imageview::run()
}