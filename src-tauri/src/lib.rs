use serde::Serialize;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_updater::UpdaterExt;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

struct RuntimeChildren {
    enabled: bool,
    project_root: PathBuf,
    server: Option<Child>,
    daemon: Option<Child>,
}

struct AppState(Mutex<RuntimeChildren>);

#[derive(Serialize)]
struct TowerStatus {
    daemon_enabled: bool,
    server_running: bool,
    daemon_running: bool,
    autostart_enabled: bool,
    project_root: String,
}

fn resolve_project_root(app: &AppHandle) -> PathBuf {
    if let Ok(env_root) = std::env::var("TYLER_TOWER_ROOT") {
        let p = PathBuf::from(env_root);
        if p.join("serve.mjs").exists() {
            return p;
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("serve.mjs").exists() {
            return cwd;
        }
        if let Some(parent) = cwd.parent() {
            if parent.join("serve.mjs").exists() {
                return parent.to_path_buf();
            }
        }
    }
    app.path()
        .resource_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

fn spawn_node_script(root: &PathBuf, script_rel: &str) -> Option<Child> {
    let script = root.join(script_rel);
    if !script.exists() {
        return None;
    }
    let mut cmd = Command::new("node");
    cmd.arg(script)
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.spawn().ok()
}

fn stop_child(slot: &mut Option<Child>) {
    if let Some(mut child) = slot.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn apply_daemon_switch(state: &mut RuntimeChildren, on: bool) {
    state.enabled = on;
    if on {
        if state.server.is_none() {
            state.server = spawn_node_script(&state.project_root, "serve.mjs");
        }
        if state.daemon.is_none() {
            state.daemon = spawn_node_script(&state.project_root, "v2/daemon.mjs");
        }
    } else {
        stop_child(&mut state.daemon);
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn get_tower_status(app: AppHandle, state: State<AppState>) -> TowerStatus {
    let mut guard = state.0.lock().unwrap();
    let server_running = guard
        .server
        .as_mut()
        .map(|c| matches!(c.try_wait(), Ok(None)))
        .unwrap_or(false);
    let daemon_running = guard
        .daemon
        .as_mut()
        .map(|c| matches!(c.try_wait(), Ok(None)))
        .unwrap_or(false);
    let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);

    TowerStatus {
        daemon_enabled: guard.enabled,
        server_running,
        daemon_running,
        autostart_enabled,
        project_root: guard.project_root.to_string_lossy().to_string(),
    }
}

#[tauri::command]
fn toggle_night_shift(app: AppHandle, state: State<AppState>, enabled: bool) -> bool {
    let mut guard = state.0.lock().unwrap();
    apply_daemon_switch(&mut guard, enabled);
    if let Some(tray) = app.tray_by_id("tyler-tray") {
        let tip = if enabled {
            "Tyler Tower — Night Shift ON"
        } else {
            "Tyler Tower — Night Shift OFF"
        };
        let _ = tray.set_tooltip(Some(tip));
    }
    guard.enabled
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let autolaunch = app.autolaunch();
    if enabled {
        autolaunch.enable().map_err(|e| e.to_string())?;
    } else {
        autolaunch.disable().map_err(|e| e.to_string())?;
    }
    autolaunch.is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
async fn check_for_update(app: AppHandle) -> Result<String, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    match updater.check().await.map_err(|e| e.to_string())? {
        Some(update) => {
            let ver = update.version.clone();
            update
                .download_and_install(|_, _| {}, || {})
                .await
                .map_err(|e| e.to_string())?;
            Ok(format!("Updated to v{ver}. Restart Tyler Tower to apply."))
        }
        None => Ok("Up to date.".to_string()),
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let handle = app.handle();
            let root = resolve_project_root(handle);

            // Enable login autostart by default so the night shift survives Windows reboots
            let _ = handle.autolaunch().enable();

            let mut initial = RuntimeChildren {
                enabled: true,
                project_root: root,
                server: None,
                daemon: None,
            };
            apply_daemon_switch(&mut initial, true);
            app.manage(AppState(Mutex::new(initial)));

            let toggle_item = CheckMenuItem::with_id(
                handle,
                "toggle_night_shift",
                "Night Shift Daemon: ON",
                true,
                true,
                None::<&str>,
            )?;
            let open_item = MenuItem::with_id(handle, "open_tower", "Open Tyler Tower", true, None::<&str>)?;
            let update_item = MenuItem::with_id(handle, "check_updates", "Check for Updates", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(handle, "quit_tower", "Quit Tyler Tower", true, None::<&str>)?;

            let menu = Menu::with_items(
                handle,
                &[
                    &open_item,
                    &toggle_item,
                    &PredefinedMenuItem::separator(handle)?,
                    &update_item,
                    &PredefinedMenuItem::separator(handle)?,
                    &quit_item,
                ],
            )?;

            let toggle_clone = toggle_item.clone();
            if let Some(tray) = handle.tray_by_id("tyler-tray") {
                tray.set_menu(Some(menu))?;
                tray.set_tooltip(Some("Tyler Tower — Night Shift ON"))?;
                tray.on_menu_event(move |app_handle, event| {
                    match event.id.as_ref() {
                        "open_tower" => show_main_window(app_handle),
                        "toggle_night_shift" => {
                            let state = app_handle.state::<AppState>();
                            let mut guard = state.0.lock().unwrap();
                            let next = !guard.enabled;
                            apply_daemon_switch(&mut guard, next);
                            let _ = toggle_clone.set_checked(next);
                            let _ = toggle_clone.set_text(if next {
                                "Night Shift Daemon: ON"
                            } else {
                                "Night Shift Daemon: OFF"
                            });
                            if let Some(t) = app_handle.tray_by_id("tyler-tray") {
                                let _ = t.set_tooltip(Some(if next {
                                    "Tyler Tower — Night Shift ON"
                                } else {
                                    "Tyler Tower — Night Shift OFF"
                                }));
                            }
                        }
                        "check_updates" => {
                            let app_for_update = app_handle.clone();
                            tauri::async_runtime::spawn(async move {
                                if let Ok(updater) = app_for_update.updater() {
                                    if let Ok(Some(update)) = updater.check().await {
                                        let _ = update.download_and_install(|_, _| {}, || {}).await;
                                    }
                                }
                            });
                        }
                        "quit_tower" => {
                            let state = app_handle.state::<AppState>();
                            let mut guard = state.0.lock().unwrap();
                            stop_child(&mut guard.daemon);
                            stop_child(&mut guard.server);
                            app_handle.exit(0);
                        }
                        _ => {}
                    }
                });
                tray.on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });
            } else {
                TrayIconBuilder::with_id("tyler-tray")
                    .menu(&menu)
                    .tooltip("Tyler Tower — Night Shift ON")
                    .build(handle)?;
            }

            // Start minimized to tray if launched via Windows login autostart
            if std::env::args().any(|a| a == "--minimized") {
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.hide();
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Closing the window minimizes to system tray so the 24x7 night shift keeps running
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_tower_status,
            toggle_night_shift,
            set_autostart,
            check_for_update
        ])
        .run(tauri::generate_context!())
        .expect("error running Tyler Tower Tauri application");
}
