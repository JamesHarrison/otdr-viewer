#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]
use base64::{engine::general_purpose, Engine as _};
use otdrs::parser::parse_file;
use otdrs::types::SORFile;
use tauri::{Emitter, Manager};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::prelude::*;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;
use rayon::prelude::*;
struct AppState {
    files: Mutex<HashMap<String, SORFile>>,
    summaries: Mutex<HashMap<String, OtdrDataSummary>>,
    // Paths macOS handed us via `kAEOpenDocuments` before the webview was
    // ready. The frontend drains this on mount via `take_pending_opens`.
    pending_opens: Mutex<Vec<String>>,
}

#[derive(Debug, Serialize, Clone)]
struct OtdrDataSummary {
    graph: Vec<(f64, f64)>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct Marker {
    distance_m: f64,
    tag: String,
    note: String,
    created_at: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct Cursor {
    label: String,
    distance_m: f64,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
struct Annotations {
    #[serde(default)]
    markers: Vec<Marker>,
    #[serde(default)]
    cursors: Vec<Cursor>,
}

fn annotations_path(sor_path: &str) -> PathBuf {
    let mut p = PathBuf::from(sor_path);
    let new_name = match p.file_name() {
        Some(n) => format!("{}.annotations.json", n.to_string_lossy()),
        None => "annotations.json".to_string(),
    };
    p.set_file_name(new_name);
    p
}

fn legacy_markers_path(sor_path: &str) -> PathBuf {
    let mut p = PathBuf::from(sor_path);
    let new_name = match p.file_name() {
        Some(n) => format!("{}.markers.json", n.to_string_lossy()),
        None => "markers.json".to_string(),
    };
    p.set_file_name(new_name);
    p
}

#[tauri::command]
fn open_sorfile<'a>(state: tauri::State<AppState>, path: String) -> Result<String, &'a str> {
    println!("Opening '{}'", path);
    let mut in_file = match File::open(path.clone()) {
        Err(_e) => return Err("Failed to open provided file"),
        Ok(f) => f,
    };
    let mut in_data: Vec<u8> = Vec::new();
    match in_file.read_to_end(&mut in_data) {
        Err(_e) => return Err("Unable to read file data"),
        Ok(r) => r,
    };
    let sor = match parse_file(in_data.as_slice()) {
        Err(_e) => return Err("Unable to parse OTDR file"),
        Ok(s) => s.1,
    };
    state
        .files
        .lock()
        .unwrap()
        .insert(path.clone(), sor.clone());
    let summary = match generate_sorfile_summary(&sor) {
        Err(_e) => return Err("Unable to load OTDR file data"),
        Ok(s) => s,
    };
    state
        .summaries
        .lock()
        .unwrap()
        .insert(path.clone(), summary);
    Ok(path)
}

#[tauri::command]
fn get_sorfile<'a>(state: tauri::State<AppState>, path: String) -> Result<SORFile, &'a str> {
    match state.files.lock().unwrap().get(&path) {
        None => return Err("Unable to retrieve SOR data for path"),
        Some(s) => return Ok(s.to_owned()),
    }
}

#[tauri::command]
fn get_summary<'a>(
    state: tauri::State<AppState>,
    path: String,
) -> Result<OtdrDataSummary, &'a str> {
    match state.summaries.lock().unwrap().get(&path) {
        None => return Err("Unable to retrieve summary data for path"),
        Some(s) => return Ok(s.to_owned()),
    }
}

fn generate_sorfile_summary<'a>(sor: &SORFile) -> Result<OtdrDataSummary, &'a str> {
    let data_points = match &sor.data_points {
        None => return Err("Unable to load data points from SOR"),
        Some(s) => s,
    };
    if data_points.total_number_scale_factors_used != 1 {
        return Err("Number of scale factors in this SOR is not 1 - not supported");
    }
    let fixed_parameters = match &sor.fixed_parameters {
        None => return Err("Unable to load fixed parameters from SOR"),
        Some(f) => f,
    };
    let scale_factor: f64 = data_points.scale_factors[0].scale_factor as f64;
    let speed_of_light: f64 = 299792458.0;
    let ior: f64 = fixed_parameters.group_index as f64 / 100000.0;
    let mut x_pts: Vec<f64> = Vec::with_capacity(data_points.scale_factors[0].data.len());
    let mut y_pts: Vec<f64> = Vec::with_capacity(data_points.scale_factors[0].data.len());
    let speed_of_light_in_fibre = speed_of_light / ior;
    let seconds_per_10k_points = fixed_parameters.data_spacing[0] as f64 / 1e10;
    let metres_per_data_spacing = (seconds_per_10k_points / 10000.0) * speed_of_light_in_fibre;
    let mut i = 0;
    for point in &data_points.scale_factors[0].data {
        let x: f64 = i as f64 * metres_per_data_spacing;
        let y: f64 = ((65535 - point) as f64) / scale_factor;
        x_pts.push(x);
        y_pts.push(y);
        i += 1;
    }
    let pts: Vec<(f64, f64)> = x_pts.into_par_iter().zip_eq(y_pts).collect();
    return Ok(OtdrDataSummary { graph: pts });
}

#[tauri::command]
fn load_annotations<'a>(path: String) -> Result<Annotations, &'a str> {
    // Prefer new annotations.json; fall back to legacy markers.json (bare Vec<Marker> array).
    let apath = annotations_path(&path);
    if apath.exists() {
        let mut f = match File::open(&apath) {
            Err(_e) => return Err("Failed to open annotations sidecar"),
            Ok(f) => f,
        };
        let mut buf = String::new();
        if f.read_to_string(&mut buf).is_err() {
            return Err("Failed to read annotations sidecar");
        }
        return serde_json::from_str::<Annotations>(&buf)
            .map_err(|_| "Annotations sidecar is malformed JSON");
    }
    let legacy = legacy_markers_path(&path);
    if legacy.exists() {
        if let Ok(mut f) = File::open(&legacy) {
            let mut buf = String::new();
            if f.read_to_string(&mut buf).is_ok() {
                if let Ok(markers) = serde_json::from_str::<Vec<Marker>>(&buf) {
                    return Ok(Annotations { markers, cursors: Vec::new() });
                }
            }
        }
    }
    Ok(Annotations::default())
}

#[tauri::command]
fn save_annotations<'a>(path: String, annotations: Annotations) -> Result<(), &'a str> {
    let apath = annotations_path(&path);
    let json = match serde_json::to_string_pretty(&annotations) {
        Err(_e) => return Err("Failed to serialize annotations"),
        Ok(s) => s,
    };
    let mut f = match File::create(&apath) {
        Err(_e) => return Err("Failed to create annotations sidecar"),
        Ok(f) => f,
    };
    f.write_all(json.as_bytes())
        .map_err(|_| "Failed to write annotations sidecar")?;
    Ok(())
}

#[tauri::command]
fn save_png<'a>(path: String, data_b64: String) -> Result<(), String> {
    // data_b64 is the bare base64 payload (no "data:image/png;base64," prefix).
    let bytes = general_purpose::STANDARD
        .decode(data_b64.as_bytes())
        .map_err(|e| format!("Invalid base64: {}", e))?;
    let mut f = File::create(&path).map_err(|e| format!("Failed to create file: {}", e))?;
    f.write_all(&bytes)
        .map_err(|e| format!("Failed to write file: {}", e))?;
    Ok(())
}

#[tauri::command]
fn reveal_in_finder(path: String) -> Result<(), String> {
    Command::new("open")
        .arg("-R")
        .arg(&path)
        .spawn()
        .map_err(|e| format!("Failed to reveal in Finder: {}", e))?;
    Ok(())
}

#[tauri::command]
fn take_pending_opens(state: tauri::State<AppState>) -> Vec<String> {
    let mut pending = state.pending_opens.lock().unwrap();
    std::mem::take(&mut *pending)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            files: Mutex::new(HashMap::new()),
            summaries: Mutex::new(HashMap::new()),
            pending_opens: Mutex::new(Vec::new()),
        })
        .invoke_handler(tauri::generate_handler![
            open_sorfile,
            get_sorfile,
            get_summary,
            load_annotations,
            save_annotations,
            save_png,
            reveal_in_finder,
            take_pending_opens
        ])
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Opened { urls } = event {
                let state: tauri::State<AppState> = app_handle.state();
                let mut pending = state.pending_opens.lock().unwrap();
                for url in &urls {
                    if let Ok(path) = url.to_file_path() {
                        let path_str = path.to_string_lossy().to_string();
                        pending.push(path_str.clone());
                        let _ = app_handle.emit("file-open", path_str);
                    }
                }
            }
        });
}
