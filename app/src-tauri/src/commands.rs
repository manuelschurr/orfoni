use std::collections::HashMap;
use std::fmt::Display;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, State};
use tauri::ipc::{Channel, InvokeResponseBody};

use crate::background;
use crate::keys::{self, KeyInfo};
use crate::known_hosts::KnownHosts;
use crate::link::{HubLink, LinkEvent};
use crate::notices::{self, Notice};
use crate::settings::Settings;
use crate::ssh::SshError;
use crate::terminal::TerminalInput;

pub struct AppState {
    data_dir: PathBuf,
    settings_path: PathBuf,
    known_hosts_path: PathBuf,
    link: Mutex<Option<HubLink>>,
    terminals: Arc<Mutex<HashMap<u32, TerminalInput>>>,
    next_terminal: AtomicU32,
    focused: AtomicBool,
    opened: Mutex<Option<String>>,
}

impl AppState {
    pub fn new(data_dir: &Path) -> AppState {
        AppState {
            data_dir: data_dir.to_path_buf(),
            settings_path: data_dir.join("settings.json"),
            known_hosts_path: data_dir.join("known-hosts.json"),
            link: Mutex::new(None),
            terminals: Arc::default(),
            next_terminal: AtomicU32::new(1),
            focused: AtomicBool::new(true),
            opened: Mutex::new(None),
        }
    }

    /// Keeps the session of a notice tapped on the phone until the page takes it, since the tap that starts orfoni comes before the page listens.
    pub fn keep_opened(&self, session: String) {
        *self.opened.lock().unwrap() = Some(session);
    }

    fn stays_connected(&self) -> bool {
        Settings::load(&self.settings_path).is_ok_and(|settings| settings.background)
    }

    /// Whether the app's window is in front, where the app itself shows what a notice would say.
    pub fn focused(&self) -> bool {
        self.focused.load(Ordering::Relaxed)
    }

    pub fn set_focused(&self, focused: bool) {
        self.focused.store(focused, Ordering::Relaxed);
    }

    pub async fn connect<F>(
        &self,
        passphrase: Option<String>,
        on_event: F,
    ) -> Result<ConnectOutcome, String>
    where
        F: Fn(LinkEvent) + Send + Sync + 'static,
    {
        self.disconnect();
        let settings = Settings::load(&self.settings_path).map_err(describe)?;
        let known_hosts = KnownHosts::load(&self.known_hosts_path).map_err(describe)?;
        let opening = {
            // Held while the link starts, so a hub_send prompted by its first Connected waits until the link is stored.
            let mut slot = self.link.lock().unwrap();
            let (link, opening) = HubLink::start(settings, passphrase, known_hosts, on_event);
            *slot = Some(link);
            opening
        };
        match opening.await {
            Ok(Ok(())) => Ok(ConnectOutcome::Connected),
            Ok(Err(error)) => Ok(ConnectOutcome::from_error(error, &self.known_hosts_path)),
            Err(_) => Ok(ConnectOutcome::Failed {
                error: "a newer connection attempt replaced this one".into(),
            }),
        }
    }

    pub fn hub_send(&self, line: String) -> Result<(), String> {
        match self.link.lock().unwrap().as_ref() {
            Some(link) => link.send(line).map_err(describe),
            None => Err("not connected".into()),
        }
    }

    fn disconnect(&self) {
        let link = self.link.lock().unwrap().take();
        drop(link);
        for terminal in self.terminals.lock().unwrap().values() {
            terminal.close();
        }
    }

    fn terminal(&self, id: u32) -> Option<TerminalInput> {
        self.terminals.lock().unwrap().get(&id).cloned()
    }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ConnectOutcome {
    Connected,
    Failed {
        error: String,
    },
    HostKeyUnknown {
        fingerprint: String,
    },
    #[serde(rename_all = "camelCase")]
    HostKeyChanged {
        expected: String,
        found: String,
        known_hosts_file: String,
    },
    PassphraseNeeded,
}

impl ConnectOutcome {
    fn from_error(error: SshError, known_hosts: &Path) -> ConnectOutcome {
        match error {
            SshError::HostKeyUnknown { fingerprint } => {
                ConnectOutcome::HostKeyUnknown { fingerprint }
            }
            SshError::HostKeyChanged { expected, found } => ConnectOutcome::HostKeyChanged {
                expected,
                found,
                known_hosts_file: known_hosts.display().to_string(),
            },
            SshError::PassphraseNeeded => ConnectOutcome::PassphraseNeeded,
            other => ConnectOutcome::Failed {
                error: other.to_string(),
            },
        }
    }
}

fn describe(error: impl Display) -> String {
    error.to_string()
}

#[tauri::command]
pub async fn connect(
    app: AppHandle,
    state: State<'_, AppState>,
    passphrase: Option<String>,
    events: Channel<LinkEvent>,
) -> Result<ConnectOutcome, String> {
    let notify = app.clone();
    state
        .connect(passphrase, move |event| {
            if let LinkEvent::Line(line) = &event
                && let Some(notice) = Notice::parse(line)
            {
                notices::show(&notify, notice);
            }
            let _ = events.send(event);
        })
        .await
        .inspect(|outcome| {
            if matches!(outcome, ConnectOutcome::Connected) {
                background::stay_connected(&app, state.stays_connected());
            }
        })
}

#[tauri::command]
pub fn disconnect(app: AppHandle, state: State<'_, AppState>) {
    state.disconnect();
    background::stay_connected(&app, false);
}

#[tauri::command]
pub fn trust_host(state: State<'_, AppState>, fingerprint: String) -> Result<(), String> {
    let settings = Settings::load(&state.settings_path).map_err(describe)?;
    let mut known_hosts = KnownHosts::load(&state.known_hosts_path).map_err(describe)?;
    known_hosts
        .trust(&settings.host, settings.port, &fingerprint)
        .map_err(describe)
}

#[tauri::command]
pub fn hub_send(state: State<'_, AppState>, line: String) -> Result<(), String> {
    state.hub_send(line)
}

#[tauri::command]
pub async fn terminal_open(
    state: State<'_, AppState>,
    target: String,
    cols: u32,
    rows: u32,
    on_data: Channel<InvokeResponseBody>,
) -> Result<u32, String> {
    let connection = state
        .link
        .lock()
        .unwrap()
        .as_ref()
        .and_then(HubLink::connection)
        .ok_or_else(|| "not connected".to_string())?;
    let terminal = connection
        .open_terminal(&target, cols, rows)
        .await
        .map_err(describe)?;
    let id = state.next_terminal.fetch_add(1, Ordering::Relaxed);
    state.terminals.lock().unwrap().insert(id, terminal.input);
    let terminals = state.terminals.clone();
    let mut output = terminal.output;
    tauri::async_runtime::spawn(async move {
        while let Some(chunk) = output.recv().await {
            if on_data.send(InvokeResponseBody::Raw(chunk)).is_err() {
                break;
            }
        }
        let _ = on_data.send(InvokeResponseBody::Json("null".into()));
        terminals.lock().unwrap().remove(&id);
    });
    Ok(id)
}

#[tauri::command]
pub fn terminal_write(state: State<'_, AppState>, id: u32, data: Vec<u8>) {
    if let Some(terminal) = state.terminal(id) {
        terminal.write(data);
    }
}

/// The session of the notice last tapped on the phone, once.
#[tauri::command]
pub fn opened_notice(app: AppHandle, state: State<'_, AppState>) -> Option<String> {
    state.opened.lock().unwrap().take().or_else(|| background::opened(&app))
}

/// Starts the installed binary again, which after a Linux update is the new version, since the package manager replaced it in place.
#[tauri::command]
pub fn restart(app: AppHandle) {
    app.restart()
}

#[tauri::command]
pub fn terminal_resize(state: State<'_, AppState>, id: u32, cols: u32, rows: u32) {
    if let Some(terminal) = state.terminal(id) {
        terminal.resize(cols, rows);
    }
}

#[tauri::command]
pub fn terminal_close(state: State<'_, AppState>, id: u32) {
    if let Some(terminal) = state.terminal(id) {
        terminal.close();
    }
}

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> Result<Settings, String> {
    Settings::load(&state.settings_path).map_err(describe)
}

#[tauri::command]
pub fn settings_set(state: State<'_, AppState>, settings: Settings) -> Result<(), String> {
    settings.save(&state.settings_path).map_err(describe)
}

#[tauri::command]
pub fn key_info(state: State<'_, AppState>) -> Result<Option<KeyInfo>, String> {
    keys::info(&state.data_dir).map_err(describe)
}

#[tauri::command]
pub fn key_create(state: State<'_, AppState>, replace: bool) -> Result<KeyInfo, String> {
    keys::create(&state.data_dir, "orfoni-android", replace).map_err(describe)
}

#[tauri::command]
pub fn key_import(state: State<'_, AppState>, text: String, replace: bool) -> Result<KeyInfo, String> {
    keys::import(&state.data_dir, &text, replace).map_err(describe)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_changed_host_key_names_the_file_that_holds_the_trusted_key() {
        let outcome = ConnectOutcome::from_error(
            SshError::HostKeyChanged {
                expected: "SHA256:old".into(),
                found: "SHA256:new".into(),
            },
            Path::new("/data/known-hosts.json"),
        );
        assert_eq!(
            serde_json::to_value(outcome).unwrap(),
            serde_json::json!({
                "kind": "hostKeyChanged",
                "expected": "SHA256:old",
                "found": "SHA256:new",
                "knownHostsFile": "/data/known-hosts.json",
            })
        );
    }
}
