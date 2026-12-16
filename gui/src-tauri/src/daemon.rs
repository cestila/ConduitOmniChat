//! Sidecar del daemon `conduitd` (tarea T3): port de `gui/daemon-manager.js`.
//!
//! El shell Electron lanzaba `conduitd` con `child_process.spawn`, esperaba el
//! puerto TCP y lo mataba al salir. Este módulo hace lo mismo desde Rust con los
//! mismos timeouts, la misma resolución de binario, las mismas transiciones de
//! estado y los mismos mensajes visibles para el usuario.
//!
//! La lógica pura (resolución del binario, schedule de espera, máquina de
//! estados, formato de mensajes y formas de respuesta JSON de los canales
//! `t3-daemon`) vive en funciones testeables; el `DaemonManager` solo aporta el
//! proceso, los hilos de log/monitor y el `Condvar` de `stop()`.
//!
//! Nota de fidelidad: `daemon-manager.js` **no** tiene auto-restart con backoff
//! ante un crash; su único reintento es el de `restart()` (stop + espera a que
//! cierre el puerto + start, que a su vez reintenta el probe del puerto según
//! `READY_WAIT`/`READY_INTERVAL`). Ese schedule es el que se conserva acá.
//! Tampoco se reproduce el `cwd` distinto: JS usa `path.dirname(bin)`, igual que
//! este port.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager};

/// Puerto por defecto del daemon (`gui/daemon-manager.js:9`).
pub const DEFAULT_PORT: u16 = 50051;
/// Host por defecto del daemon (`gui/daemon-manager.js:10`).
pub const DEFAULT_HOST: &str = "127.0.0.1";

/// `isPortOpen(timeoutMs = 300)`.
const PROBE_TIMEOUT_MS: u64 = 300;
/// `waitForPort(true, 10000, 150)` en `start()`.
const READY_WAIT_MS: u64 = 10_000;
const READY_INTERVAL_MS: u64 = 150;
/// `waitForPort(false, 3000, 100)` en `restart()`.
const PORT_CLOSE_WAIT_MS: u64 = 3_000;
const PORT_CLOSE_INTERVAL_MS: u64 = 100;
/// `stop(timeoutMs = 3000)`: espera del `SIGTERM` antes del `SIGKILL`.
const STOP_KILL_TIMEOUT_MS: u64 = 3_000;

/// Intervalo del hilo que cosecha al hijo (no existe en JS: Node reapea solo).
const EXIT_POLL_MS: u64 = 25;

/// `No se encontró el binario conduitd en las rutas predeterminadas.`
pub fn binary_not_found_message() -> String {
    "No se encontró el binario conduitd en las rutas predeterminadas.".to_string()
}

/// `Tiempo de espera agotado: conduitd no abrió el puerto ${port} en 10s.`
/// (el literal `10s.` está hardcodeado en JS aunque cambie `maxWaitMs`).
pub fn port_timeout_message(port: u16) -> String {
    format!(
        "Tiempo de espera agotado: conduitd no abrió el puerto {} en 10s.",
        port
    )
}

fn js_opt_i32(value: Option<i32>) -> String {
    match value {
        Some(v) => v.to_string(),
        None => "null".to_string(),
    }
}

fn js_opt_str(value: Option<&str>) -> String {
    match value {
        Some(v) => v.to_string(),
        None => "null".to_string(),
    }
}

/// `[DaemonManager] conduitd finalizó inesperadamente con código ${code}, señal ${signal}`
pub fn unexpected_exit_message(code: Option<i32>, signal: Option<&str>) -> String {
    format!(
        "[DaemonManager] conduitd finalizó inesperadamente con código {}, señal {}",
        js_opt_i32(code),
        js_opt_str(signal)
    )
}

/// `[DaemonManager] Error al ejecutar conduitd:` + error.
pub fn spawn_error_message(err: &str) -> String {
    format!("[DaemonManager] Error al ejecutar conduitd: {}", err)
}

/// `Error al reiniciar conduitd:` + error (handler `conduit:restartDaemon`).
pub fn restart_daemon_error_message(err: &str) -> String {
    format!("Error al reiniciar conduitd: {}", err)
}

/// `[Main] conduitd auto-iniciado exitosamente como Sidecar (PID ${pid})`
pub fn startup_spawned_log(pid: u32) -> String {
    format!(
        "[Main] conduitd auto-iniciado exitosamente como Sidecar (PID {})",
        pid
    )
}

/// `[Main] Conectado a conduitd pre-existente en puerto ${port}`
pub fn startup_external_log(port: u16) -> String {
    format!(
        "[Main] Conectado a conduitd pre-existente en puerto {}",
        port
    )
}

/// `[Main] Advertencia: no se pudo auto-iniciar conduitd:` + error.
pub fn startup_error_log(err: &str) -> String {
    format!(
        "[Main] Advertencia: no se pudo auto-iniciar conduitd: {}",
        err
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogStream {
    Stdout,
    Stderr,
}

/// `console.log('[conduitd]', text)` / `console.error('[conduitd:err]', text)`
pub fn log_line(stream: LogStream, text: &str) -> String {
    match stream {
        LogStream::Stdout => format!("[conduitd] {}", text),
        LogStream::Stderr => format!("[conduitd:err] {}", text),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Unix,
    Windows,
}

impl Platform {
    pub fn current() -> Self {
        if cfg!(windows) {
            Platform::Windows
        } else {
            Platform::Unix
        }
    }
}

/// Configuración del sidecar. Los valores por defecto son los de
/// `gui/daemon-manager.js`; los tests los acortan para no esperar 10 s.
#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub port: u16,
    pub host: String,
    pub binary_path: Option<PathBuf>,
    pub spawn_args: Vec<String>,
    pub probe_timeout: Duration,
    pub ready_wait: Duration,
    pub ready_interval: Duration,
    pub port_close_wait: Duration,
    pub port_close_interval: Duration,
    pub stop_kill_timeout: Duration,
    /// Directorio del ejecutable (`__dirname` en el shell Electron). `None` lo
    /// deriva de `std::env::current_exe()`.
    pub exe_dir: Option<PathBuf>,
    /// Equivalente a `process.resourcesPath` (en Tauri, `resource_dir()`).
    pub resource_dir: Option<PathBuf>,
    pub platform: Option<Platform>,
    /// Leer `CONDUITD_PATH` del entorno del proceso (los tests lo apagan para
    /// no depender del entorno de quien corre `cargo test`).
    pub read_process_env: bool,
}

impl Default for DaemonConfig {
    fn default() -> Self {
        DaemonConfig {
            port: DEFAULT_PORT,
            host: DEFAULT_HOST.to_string(),
            binary_path: None,
            spawn_args: Vec::new(),
            probe_timeout: Duration::from_millis(PROBE_TIMEOUT_MS),
            ready_wait: Duration::from_millis(READY_WAIT_MS),
            ready_interval: Duration::from_millis(READY_INTERVAL_MS),
            port_close_wait: Duration::from_millis(PORT_CLOSE_WAIT_MS),
            port_close_interval: Duration::from_millis(PORT_CLOSE_INTERVAL_MS),
            stop_kill_timeout: Duration::from_millis(STOP_KILL_TIMEOUT_MS),
            exe_dir: None,
            resource_dir: None,
            platform: None,
            read_process_env: true,
        }
    }
}

impl DaemonConfig {
    /// Config del shell: `exe_dir` del binario actual y `resource_dir()` de
    /// Tauri en lugar de `process.resourcesPath`.
    pub fn for_app(app: &AppHandle) -> Self {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|path| path.parent().map(Path::to_path_buf));
        let resource_dir = app.path().resource_dir().ok();
        DaemonConfig {
            exe_dir,
            resource_dir,
            ..DaemonConfig::default()
        }
    }
}

// --- Resolución del binario `conduitd` (mismo orden que findBinary()) ---

pub fn binary_names(platform: Platform) -> &'static [&'static str] {
    match platform {
        Platform::Windows => &["conduitd.exe", "conduitd"],
        Platform::Unix => &["conduitd"],
    }
}

/// Candidatos en el mismo orden que `findBinary()`:
/// `path.resolve(__dirname, '../bin', name)`, `path.join(__dirname, 'bin', name)`
/// y, si hay resources dir, `resources/bin/name` y `resources/name` — armados
/// nombre por nombre, igual que el JS.
pub fn binary_candidates(
    platform: Platform,
    exe_dir: &Path,
    resource_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let names = binary_names(platform);
    let parent_bin = match exe_dir.parent() {
        Some(parent) => parent.join("bin"),
        None => exe_dir.join("..").join("bin"),
    };
    let mut candidates = Vec::new();
    for name in names {
        candidates.push(parent_bin.join(name));
        candidates.push(exe_dir.join("bin").join(name));
    }
    if let Some(resources) = resource_dir {
        for name in names {
            candidates.push(resources.join("bin").join(name));
            candidates.push(resources.join(name));
        }
    }
    candidates
}

/// Orden de precedencia de `findBinary()`: `binaryPath` explícito (basta con
/// que exista, como `fs.existsSync`), luego `CONDUITD_PATH` (idem), luego los
/// candidatos (que sí exigen archivo regular, `statSync().isFile()`).
pub fn resolve_binary(
    explicit: Option<&Path>,
    env_path: Option<&str>,
    candidates: &[PathBuf],
    exists: &dyn Fn(&Path) -> bool,
    is_file: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    if let Some(path) = explicit {
        if !path.as_os_str().is_empty() && exists(path) {
            return Some(path.to_path_buf());
        }
    }
    if let Some(raw) = env_path {
        if !raw.is_empty() {
            let path = Path::new(raw);
            if exists(path) {
                return Some(path.to_path_buf());
            }
        }
    }
    for candidate in candidates {
        if exists(candidate) && is_file(candidate) {
            return Some(candidate.clone());
        }
    }
    None
}

// --- Predicado de readiness y schedule de espera ---

/// `while (Date.now() - start < maxWaitMs) { probe; sleep(interval) }` hace como
/// máximo `ceil(maxWait / interval)` probes (67 para 10000/150, 30 para 3000/100).
#[allow(dead_code)]
pub fn poll_attempts(max_wait: Duration, interval: Duration) -> u32 {
    let max_ms = max_wait.as_millis() as u64;
    let interval_ms = (interval.as_millis() as u64).max(1);
    ((max_ms + interval_ms - 1) / interval_ms) as u32
}

/// `waitForPort(targetOpen)`: la espera termina cuando el probe coincide.
pub fn port_matches_target(port_open: bool, target_open: bool) -> bool {
    port_open == target_open
}

pub fn probe_port(host: &str, port: u16, timeout: Duration) -> bool {
    let addr = match (host, port)
        .to_socket_addrs()
        .ok()
        .and_then(|mut addrs| addrs.next())
    {
        Some(addr) => addr,
        None => return false,
    };
    TcpStream::connect_timeout(&addr, timeout).is_ok()
}

// --- Máquina de estados ---

/// Campos observables que `DaemonManager` expone por `getStatus()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Lifecycle {
    pub is_owned: bool,
    pub pid: Option<u32>,
    pub stopping: bool,
}

impl Lifecycle {
    pub const IDLE: Lifecycle = Lifecycle {
        is_owned: false,
        pid: None,
        stopping: false,
    };
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExitOutcome {
    pub code: Option<i32>,
    pub signal: Option<String>,
    pub was_owned: bool,
    pub was_stopping: bool,
}

impl ExitOutcome {
    pub fn warns(&self) -> bool {
        !self.was_stopping
    }

    /// `main.js:870-874`: solo avisa al renderer si la salida no fue un stop.
    pub fn notifies_renderer(&self) -> bool {
        !self.was_stopping
    }

    pub fn warning_message(&self) -> Option<String> {
        if self.warns() {
            Some(unexpected_exit_message(self.code, self.signal.as_deref()))
        } else {
            None
        }
    }
}

/// Transición pura ante la salida del hijo. Lee `is_owned`/`stopping` en el
/// momento de la salida, igual que `proc.on('exit')` en `daemon-manager.js`
/// (por eso una salida posterior al timeout de `stop()` vuelve a avisar: el
/// `finish()` del timeout ya había limpiado esos flags).
pub fn on_child_exit(
    state: Lifecycle,
    code: Option<i32>,
    signal: Option<String>,
) -> (Lifecycle, ExitOutcome) {
    let outcome = ExitOutcome {
        code,
        signal,
        was_owned: state.is_owned,
        was_stopping: state.stopping,
    };
    (Lifecycle::IDLE, outcome)
}

/// Nombre de señal estilo Node (`SIGTERM`, `SIGKILL`, ...) a partir del número.
pub fn signal_name(signal: i32) -> String {
    match signal {
        1 => "SIGHUP".to_string(),
        2 => "SIGINT".to_string(),
        3 => "SIGQUIT".to_string(),
        4 => "SIGILL".to_string(),
        6 => "SIGABRT".to_string(),
        8 => "SIGFPE".to_string(),
        9 => "SIGKILL".to_string(),
        11 => "SIGSEGV".to_string(),
        13 => "SIGPIPE".to_string(),
        14 => "SIGALRM".to_string(),
        15 => "SIGTERM".to_string(),
        other => format!("SIG{}", other),
    }
}

#[cfg(unix)]
fn exit_code_and_signal(status: &ExitStatus) -> (Option<i32>, Option<String>) {
    use std::os::unix::process::ExitStatusExt;
    match (status.code(), status.signal()) {
        (Some(code), _) => (Some(code), None),
        (None, Some(signal)) => (None, Some(signal_name(signal))),
        _ => (None, None),
    }
}

#[cfg(not(unix))]
fn exit_code_and_signal(status: &ExitStatus) -> (Option<i32>, Option<String>) {
    (status.code(), None)
}

/// Envía `sig` a un pid (Unix). En Windows no hay señales POSIX: se usa el
/// handle del hijo (`Child::kill`, equivalente a `SIGKILL`).
#[cfg(unix)]
pub fn signal_pid(pid: u32, sig: i32) -> i32 {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe { kill(pid as i32, sig) }
}

#[cfg(not(unix))]
pub fn signal_pid(_pid: u32, _sig: i32) -> i32 {
    -1
}

// --- Formas de respuesta de los canales (lo que devolvía `gui/main.js`) ---

/// `conduit:getDaemonInfo`: `{...getStatus(), isRunning}` o, si no hay manager,
/// `{ isOwned: false, isRunning: false, port: 50051 }`.
pub fn daemon_info_response(
    status: Option<&Lifecycle>,
    port: u16,
    host: &str,
    is_running: bool,
) -> Value {
    match status {
        None => json!({
            "isOwned": false,
            "isRunning": false,
            "port": DEFAULT_PORT,
        }),
        Some(lifecycle) => json!({
            "isOwned": lifecycle.is_owned,
            "pid": lifecycle.pid,
            "port": port,
            "host": host,
            "isRunning": is_running,
        }),
    }
}

/// `start()` spawneó: `{ spawned: true, port, pid }`.
pub fn spawned_result(port: u16, pid: u32) -> Value {
    json!({"spawned": true, "port": port, "pid": pid})
}

/// `start()` encontró el puerto abierto: `{ spawned: false, port, external: true }`.
pub fn external_result(port: u16) -> Value {
    json!({"spawned": false, "port": port, "external": true})
}

/// `stop()` sin daemon propio: `{ stopped: false, reason: 'not_owned_or_running' }`.
pub fn stop_not_owned_response() -> Value {
    json!({"stopped": false, "reason": "not_owned_or_running"})
}

/// `stop()` terminó el proceso: `{ stopped: true }`.
pub fn stop_done_response() -> Value {
    json!({"stopped": true})
}

/// `restartDaemon` OK: `{ success: true, ...res }` (igual que `main.js:248`).
pub fn restart_daemon_success(result: Value) -> Value {
    let mut object = match result {
        Value::Object(map) => map,
        other => {
            let mut map = Map::new();
            map.insert("result".to_string(), other);
            map
        }
    };
    object.insert("success".to_string(), Value::Bool(true));
    Value::Object(object)
}

/// `restartDaemon` con error: `{ success: false, error }`.
pub fn restart_daemon_failure(error: &str) -> Value {
    json!({"success": false, "error": error})
}

/// `restartApp` OK: `{ success: true }`.
pub fn restart_app_response() -> Value {
    json!({"success": true})
}

// --- DaemonManager ---

pub type ExitHandler = Arc<dyn Fn(ExitOutcome) + Send + Sync>;

struct Inner {
    lifecycle: Lifecycle,
    child: Option<Child>,
}

struct State {
    config: DaemonConfig,
    on_exit: Option<ExitHandler>,
    inner: Mutex<Inner>,
    condvar: Condvar,
    /// Serializa `start`/`stop`/`restart` (en JS lo garantiza el event loop).
    op_lock: Mutex<()>,
}

pub struct DaemonManager {
    state: Arc<State>,
}

impl DaemonManager {
    /// Constructor sin callback de salida. Equivale a `new DaemonManager()` de
    /// `daemon-manager.js`; lo usan los tests y el cableado usa `with_on_exit`.
    #[allow(dead_code)]
    pub fn new(config: DaemonConfig) -> Self {
        DaemonManager::with_on_exit(config, None)
    }

    pub fn with_on_exit(config: DaemonConfig, on_exit: Option<ExitHandler>) -> Self {
        DaemonManager {
            state: Arc::new(State {
                config,
                on_exit,
                inner: Mutex::new(Inner {
                    lifecycle: Lifecycle::IDLE,
                    child: None,
                }),
                condvar: Condvar::new(),
                op_lock: Mutex::new(()),
            }),
        }
    }

    pub fn lifecycle(&self) -> Lifecycle {
        self.state.inner.lock().unwrap().lifecycle
    }

    fn find_binary_with(
        &self,
        env_path: Option<&str>,
        exists: &dyn Fn(&Path) -> bool,
        is_file: &dyn Fn(&Path) -> bool,
    ) -> Option<PathBuf> {
        let config = &self.state.config;
        let platform = config.platform.unwrap_or_else(Platform::current);
        let exe_dir = config
            .exe_dir
            .clone()
            .or_else(|| {
                std::env::current_exe()
                    .ok()
                    .and_then(|path| path.parent().map(Path::to_path_buf))
            })
            .unwrap_or_else(|| PathBuf::from("."));
        let candidates =
            binary_candidates(platform, &exe_dir, config.resource_dir.as_deref());
        resolve_binary(
            config.binary_path.as_deref(),
            env_path,
            &candidates,
            exists,
            is_file,
        )
    }

    pub fn find_binary(&self) -> Option<PathBuf> {
        let env_path = if self.state.config.read_process_env {
            std::env::var("CONDUITD_PATH").ok()
        } else {
            None
        };
        self.find_binary_with(
            env_path.as_deref(),
            &|path| path.exists(),
            &|path| path.is_file(),
        )
    }

    pub fn is_port_open(&self) -> bool {
        let config = &self.state.config;
        probe_port(&config.host, config.port, config.probe_timeout)
    }

    /// `getStatus()` de `daemon-manager.js`.
    #[allow(dead_code)]
    pub fn status(&self) -> Value {
        let config = &self.state.config;
        let lifecycle = self.lifecycle();
        json!({
            "isOwned": lifecycle.is_owned,
            "pid": lifecycle.pid,
            "port": config.port,
            "host": config.host,
        })
    }

    fn wait_for_port(&self, target_open: bool, max_wait: Duration, interval: Duration) -> bool {
        let start = Instant::now();
        while start.elapsed() < max_wait {
            if port_matches_target(self.is_port_open(), target_open) {
                return true;
            }
            thread::sleep(interval);
        }
        false
    }

    pub fn start(&self) -> Result<Value, String> {
        let _guard = self.state.op_lock.lock().unwrap();
        self.start_locked()
    }

    fn start_locked(&self) -> Result<Value, String> {
        let port = self.state.config.port;

        // 1. ¿Ya hay un proceso respondiendo en el puerto?
        if self.is_port_open() {
            let mut inner = self.state.inner.lock().unwrap();
            inner.lifecycle = Lifecycle::IDLE;
            return Ok(external_result(port));
        }

        // 2. Localizar el binario.
        let bin = self.find_binary().ok_or_else(binary_not_found_message)?;
        let cwd = bin
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));

        // 3. Spawnear con el entorno heredado y stdio ['ignore','pipe','pipe'].
        let mut command = Command::new(&bin);
        command
            .args(&self.state.config.spawn_args)
            .current_dir(&cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(err) => {
                // En Node el error de spawn llega por `proc.on('error')` y
                // `start()` igual termina en el mensaje de timeout; acá no hay
                // hijo que esperar, así que se reporta el mismo mensaje ya.
                eprintln!("{}", spawn_error_message(&err.to_string()));
                return Err(port_timeout_message(port));
            }
        };
        let pid = child.id();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        {
            let mut inner = self.state.inner.lock().unwrap();
            inner.child = Some(child);
            inner.lifecycle = Lifecycle {
                is_owned: true,
                pid: Some(pid),
                stopping: false,
            };
        }

        if let Some(out) = stdout {
            spawn_log_reader(out, LogStream::Stdout);
        }
        if let Some(err) = stderr {
            spawn_log_reader(err, LogStream::Stderr);
        }
        spawn_monitor(Arc::clone(&self.state), pid);

        // 4. Esperar a que el puerto se abra.
        let ready = self.wait_for_port(
            true,
            self.state.config.ready_wait,
            self.state.config.ready_interval,
        );
        if !ready {
            let timeout = self.state.config.stop_kill_timeout;
            self.stop_locked(timeout);
            return Err(port_timeout_message(port));
        }

        Ok(spawned_result(port, pid))
    }

    pub fn stop(&self) -> Value {
        let _guard = self.state.op_lock.lock().unwrap();
        let timeout = self.state.config.stop_kill_timeout;
        self.stop_locked(timeout)
    }

    fn stop_locked(&self, timeout: Duration) -> Value {
        let pid = {
            let mut inner = self.state.inner.lock().unwrap();
            let lifecycle = inner.lifecycle;
            if !lifecycle.is_owned || lifecycle.pid.is_none() {
                return stop_not_owned_response();
            }
            inner.lifecycle.stopping = true;
            lifecycle.pid.expect("pid checked above")
        };

        send_terminate(&self.state, pid);

        let deadline = Instant::now() + timeout;
        let mut inner = self.state.inner.lock().unwrap();
        loop {
            if inner.child.is_none() {
                break;
            }
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let (guard, _) = self
                .state
                .condvar
                .wait_timeout(inner, deadline - now)
                .unwrap();
            inner = guard;
        }

        if inner.child.is_some() {
            // Timeout: `finish()` de JS limpia el estado observable y mata con
            // SIGKILL sin esperar el evento 'exit'.
            inner.lifecycle = Lifecycle::IDLE;
            drop(inner);
            send_kill(&self.state, pid);
            self.state.condvar.notify_all();
            return stop_done_response();
        }

        if inner.lifecycle.stopping {
            inner.lifecycle = Lifecycle::IDLE;
        }
        drop(inner);
        self.state.condvar.notify_all();
        stop_done_response()
    }

    pub fn restart(&self) -> Result<Value, String> {
        let _guard = self.state.op_lock.lock().unwrap();
        self.stop_locked(self.state.config.stop_kill_timeout);
        // Esperar a que el puerto realmente cierre.
        self.wait_for_port(
            false,
            self.state.config.port_close_wait,
            self.state.config.port_close_interval,
        );
        self.start_locked()
    }
}

#[cfg(unix)]
fn send_terminate(_state: &State, pid: u32) {
    signal_pid(pid, 15); // SIGTERM
}

#[cfg(unix)]
fn send_kill(_state: &State, pid: u32) {
    signal_pid(pid, 9); // SIGKILL
}

#[cfg(not(unix))]
fn send_terminate(state: &State, _pid: u32) {
    if let Ok(mut inner) = state.inner.lock() {
        if let Some(child) = inner.child.as_mut() {
            let _ = child.kill();
        }
    }
}

#[cfg(not(unix))]
fn send_kill(state: &State, _pid: u32) {
    send_terminate(state, 0);
}

fn spawn_log_reader<R: Read + Send + 'static>(reader: R, stream: LogStream) {
    thread::spawn(move || {
        let (out, err) = (std::io::stdout(), std::io::stderr());
        match stream {
            LogStream::Stdout => forward_log_lines(reader, stream, &mut out.lock()),
            LogStream::Stderr => forward_log_lines(reader, stream, &mut err.lock()),
        }
    });
}

/// Decodifica con `from_utf8_lossy`: un byte no UTF-8 (p. ej. un path Unix
/// arbitrario en un log de `conduitd`) no debe cortar la lectura ni cerrar el
/// pipe del hijo; los errores de escritura se ignoran en vez de paniquear.
fn forward_log_lines<R: Read, W: Write>(reader: R, stream: LogStream, out: &mut W) {
    let (mut reader, mut buf) = (BufReader::new(reader), Vec::new());
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let bytes: &[u8] = &buf;
        let line = bytes.strip_suffix(b"\n").unwrap_or(bytes);
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let text = String::from_utf8_lossy(line);
        let _ = writeln!(out, "{}", log_line(stream, text.trim()));
    }
}

/// Cosecha el hijo y aplica la transición de salida. Cosecha solo el pid que
/// este monitor lanzó (un restart puede dejar un monitor viejo vivo hasta que
/// su hijo sea cosechado).
fn spawn_monitor(state: Arc<State>, pid: u32) {
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(EXIT_POLL_MS));
        let outcome = {
            let mut inner = state.inner.lock().unwrap();
            let mine = match inner.child.as_mut() {
                Some(child) if child.id() == pid => child,
                _ => return,
            };
            match mine.try_wait() {
                Ok(Some(exit)) => {
                    inner.child = None;
                    let (code, signal) = exit_code_and_signal(&exit);
                    let (lifecycle, outcome) = on_child_exit(inner.lifecycle, code, signal);
                    inner.lifecycle = lifecycle;
                    Some(outcome)
                }
                Ok(None) => None,
                Err(err) => {
                    inner.child = None;
                    let (lifecycle, outcome) = on_child_exit(inner.lifecycle, None, None);
                    inner.lifecycle = lifecycle;
                    eprintln!("{}", spawn_error_message(&err.to_string()));
                    Some(outcome)
                }
            }
        };

        if let Some(outcome) = outcome {
            state.condvar.notify_all();
            if let Some(message) = outcome.warning_message() {
                eprintln!("{}", message);
            }
            if let Some(handler) = &state.on_exit {
                handler(outcome);
            }
            return;
        }
    });
}

// --- Cableado Tauri (canales `t3-daemon` del dispatcher genérico) ---

pub struct DaemonState(pub Arc<DaemonManager>);

/// `conduit:getDaemonInfo`
pub fn handle_get_daemon_info(app: &AppHandle) -> Result<Value, String> {
    match app.try_state::<DaemonState>() {
        None => Ok(daemon_info_response(None, DEFAULT_PORT, DEFAULT_HOST, false)),
        Some(state) => {
            let manager = &state.0;
            let lifecycle = manager.lifecycle();
            let config = &manager.state.config;
            let is_running = manager.is_port_open();
            Ok(daemon_info_response(
                Some(&lifecycle),
                config.port,
                &config.host,
                is_running,
            ))
        }
    }
}

/// `conduit:restartDaemon`
pub fn handle_restart_daemon(app: &AppHandle) -> Result<Value, String> {
    println!("[Main] Petición de reinicio de conduitd recibida");
    let state = match app.try_state::<DaemonState>() {
        Some(state) => state,
        None => return Ok(restart_daemon_failure("daemon_manager_unavailable")),
    };
    match state.0.restart() {
        Ok(result) => Ok(restart_daemon_success(result)),
        Err(err) => {
            eprintln!("{}", restart_daemon_error_message(&err));
            Ok(restart_daemon_failure(&err))
        }
    }
}

/// `conduit:restartApp`: detiene el daemon, responde `{ success: true }` y
/// relanza el proceso (equivalente a `cleanupAndQuit()` + `app.relaunch()` +
/// `app.exit(0)` en `gui/main.js:256-267`).
pub fn handle_restart_app(app: &AppHandle) -> Result<Value, String> {
    println!("[Main] Reiniciando aplicación completa y demonio...");
    if let Some(state) = app.try_state::<DaemonState>() {
        state.0.stop();
    }
    let handle = app.clone();
    thread::spawn(move || {
        // Dar tiempo a que el invoke responda antes de relanzar.
        thread::sleep(Duration::from_millis(50));
        handle.restart();
    });
    Ok(restart_app_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::sync::Mutex;
    use std::time::Instant;

    static SEQ: AtomicU64 = AtomicU64::new(0);

    /// Directorio temporal propio de cada test; se borra en Drop.
    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> TempDir {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "conduit-t3-{}-{}-{}-{}",
                tag,
                std::process::id(),
                SEQ.fetch_add(1, Ordering::SeqCst),
                nanos
            ));
            std::fs::create_dir_all(&path).unwrap();
            TempDir { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn free_port() -> u16 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    }

    fn fake_binary(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{}\n", body)).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        path
    }

    fn test_config(port: u16, dir: &Path) -> DaemonConfig {
        DaemonConfig {
            port,
            host: "127.0.0.1".to_string(),
            binary_path: None,
            spawn_args: Vec::new(),
            probe_timeout: Duration::from_millis(150),
            ready_wait: Duration::from_millis(5_000),
            ready_interval: Duration::from_millis(20),
            port_close_wait: Duration::from_millis(2_000),
            port_close_interval: Duration::from_millis(20),
            stop_kill_timeout: Duration::from_millis(500),
            exe_dir: Some(dir.to_path_buf()),
            resource_dir: None,
            platform: Some(Platform::Unix),
            read_process_env: false,
        }
    }

    fn wait_until_dead(pid: u32, timeout: Duration) -> bool {
        let start = Instant::now();
        while start.elapsed() < timeout {
            if signal_pid(pid, 0) != 0 {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        signal_pid(pid, 0) != 0
    }

    // --- Lógica pura: constantes y mensajes exactos de daemon-manager.js ---

    #[test]
    fn config_defaults_match_daemon_manager_js() {
        let c = DaemonConfig::default();
        assert_eq!(c.port, 50051);
        assert_eq!(c.host, "127.0.0.1");
        assert_eq!(c.binary_path, None);
        assert!(c.spawn_args.is_empty());
        assert_eq!(c.probe_timeout, Duration::from_millis(300));
        assert_eq!(c.ready_wait, Duration::from_millis(10_000));
        assert_eq!(c.ready_interval, Duration::from_millis(150));
        assert_eq!(c.port_close_wait, Duration::from_millis(3_000));
        assert_eq!(c.port_close_interval, Duration::from_millis(100));
        assert_eq!(c.stop_kill_timeout, Duration::from_millis(3_000));
        assert!(c.read_process_env);
    }

    #[test]
    fn user_visible_messages_match_daemon_manager_js() {
        assert_eq!(
            binary_not_found_message(),
            "No se encontró el binario conduitd en las rutas predeterminadas."
        );
        assert_eq!(
            port_timeout_message(50051),
            "Tiempo de espera agotado: conduitd no abrió el puerto 50051 en 10s."
        );
        assert_eq!(
            unexpected_exit_message(Some(1), None),
            "[DaemonManager] conduitd finalizó inesperadamente con código 1, señal null"
        );
        assert_eq!(
            unexpected_exit_message(None, Some("SIGTERM")),
            "[DaemonManager] conduitd finalizó inesperadamente con código null, señal SIGTERM"
        );
        assert_eq!(
            spawn_error_message("No such file or directory (os error 2)"),
            "[DaemonManager] Error al ejecutar conduitd: No such file or directory (os error 2)"
        );
        assert_eq!(log_line(LogStream::Stdout, "listo"), "[conduitd] listo");
        assert_eq!(log_line(LogStream::Stderr, "boom"), "[conduitd:err] boom");
        assert_eq!(
            restart_daemon_error_message("boom"),
            "Error al reiniciar conduitd: boom"
        );
        assert_eq!(
            startup_spawned_log(4242),
            "[Main] conduitd auto-iniciado exitosamente como Sidecar (PID 4242)"
        );
        assert_eq!(
            startup_external_log(50051),
            "[Main] Conectado a conduitd pre-existente en puerto 50051"
        );
        assert_eq!(
            startup_error_log("boom"),
            "[Main] Advertencia: no se pudo auto-iniciar conduitd: boom"
        );
    }

    // --- Lógica pura: resolución del binario ---

    #[test]
    fn binary_candidates_follow_daemon_manager_js_order() {
        let exe_dir = Path::new("/opt/conduit/bin");
        let res = Path::new("/opt/conduit/resources");
        assert_eq!(
            binary_candidates(Platform::Unix, exe_dir, Some(res)),
            vec![
                PathBuf::from("/opt/conduit/bin/conduitd"),
                PathBuf::from("/opt/conduit/bin/bin/conduitd"),
                PathBuf::from("/opt/conduit/resources/bin/conduitd"),
                PathBuf::from("/opt/conduit/resources/conduitd"),
            ]
        );
    }

    #[test]
    fn binary_candidates_include_exe_and_bare_names_on_windows() {
        let exe_dir = Path::new("/app");
        assert_eq!(
            binary_candidates(Platform::Windows, exe_dir, None),
            vec![
                PathBuf::from("/bin/conduitd.exe"),
                PathBuf::from("/app/bin/conduitd.exe"),
                PathBuf::from("/bin/conduitd"),
                PathBuf::from("/app/bin/conduitd"),
            ]
        );
    }

    #[test]
    fn resolve_binary_prefers_explicit_then_env_then_candidates() {
        let explicit = PathBuf::from("/explicit/conduitd");
        let env = PathBuf::from("/env/conduitd");
        let candidate = PathBuf::from("/cand/conduitd");
        let cands = vec![candidate.clone()];
        let all = |_p: &Path| true;

        assert_eq!(
            resolve_binary(Some(&explicit), Some("/env/conduitd"), &cands, &all, &all),
            Some(explicit.clone())
        );
        assert_eq!(
            resolve_binary(None, Some("/env/conduitd"), &cands, &all, &all),
            Some(env)
        );
        assert_eq!(
            resolve_binary(None, None, &cands, &all, &all),
            Some(candidate)
        );

        let only_cand = |p: &Path| p == Path::new("/cand/conduitd");
        assert_eq!(
            resolve_binary(
                Some(&explicit),
                Some("/env/conduitd"),
                &cands,
                &only_cand,
                &only_cand
            ),
            Some(PathBuf::from("/cand/conduitd"))
        );
    }

    #[test]
    fn resolve_binary_requires_regular_file_for_candidates() {
        let cands = vec![PathBuf::from("/cand/conduitd")];
        let exists = |_p: &Path| true;
        let is_file = |_p: &Path| true;
        let not_a_file = |_p: &Path| false;
        // Candidato que existe pero no es archivo regular: se descarta.
        assert_eq!(resolve_binary(None, None, &cands, &exists, &not_a_file), None);
        // Camino positivo del mismo candidato (control).
        assert_eq!(
            resolve_binary(None, None, &cands, &exists, &is_file),
            Some(PathBuf::from("/cand/conduitd"))
        );
        assert_eq!(resolve_binary(None, None, &[], &exists, &exists), None);
    }

    // --- Lógica pura: schedule de espera y predicado de readiness ---

    #[test]
    fn poll_schedule_pins_the_js_waits() {
        let c = DaemonConfig::default();
        assert_eq!(poll_attempts(c.ready_wait, c.ready_interval), 67);
        assert_eq!(poll_attempts(c.port_close_wait, c.port_close_interval), 30);
    }

    #[test]
    fn readiness_predicate_compares_probe_with_target() {
        assert!(port_matches_target(true, true));
        assert!(port_matches_target(false, false));
        assert!(!port_matches_target(true, false));
        assert!(!port_matches_target(false, true));
    }

    // --- Lógica pura: máquina de estados ---

    #[test]
    fn child_exit_transitions_to_idle_and_flags_unexpected_exit() {
        let running = Lifecycle {
            is_owned: true,
            pid: Some(4242),
            stopping: false,
        };
        let (next, outcome) = on_child_exit(running, Some(1), None);
        assert_eq!(next, Lifecycle::IDLE);
        assert!(outcome.was_owned);
        assert!(!outcome.was_stopping);
        assert!(outcome.warns());
        assert!(outcome.notifies_renderer());
        assert_eq!(
            outcome.warning_message(),
            Some(
                "[DaemonManager] conduitd finalizó inesperadamente con código 1, señal null"
                    .to_string()
            )
        );

        let stopping = Lifecycle {
            is_owned: true,
            pid: Some(4242),
            stopping: true,
        };
        let (next, outcome) = on_child_exit(stopping, None, Some("SIGTERM".to_string()));
        assert_eq!(next, Lifecycle::IDLE);
        assert!(outcome.was_owned);
        assert!(outcome.was_stopping);
        assert!(!outcome.warns());
        assert!(!outcome.notifies_renderer());
        assert_eq!(outcome.warning_message(), None);
    }

    #[test]
    fn exit_after_stop_timeout_repeats_the_js_quirk() {
        // En daemon-manager.js, el finish() del timeout deja isOwned=false y
        // stopping=false antes de que llegue el evento 'exit'; el handler lee
        // esos valores en ese momento, así que avisa igual.
        let (_, outcome) = on_child_exit(Lifecycle::IDLE, None, Some("SIGKILL".to_string()));
        assert!(!outcome.was_owned);
        assert!(!outcome.was_stopping);
        assert!(outcome.notifies_renderer());
        assert_eq!(
            outcome.warning_message(),
            Some(
                "[DaemonManager] conduitd finalizó inesperadamente con código null, señal SIGKILL"
                    .to_string()
            )
        );
    }

    #[test]
    fn signal_names_match_node() {
        assert_eq!(signal_name(15), "SIGTERM");
        assert_eq!(signal_name(9), "SIGKILL");
        assert_eq!(signal_name(2), "SIGINT");
        assert_eq!(signal_name(64), "SIG64");
    }

    // --- Lógica pura: formas de respuesta de los canales ---

    #[test]
    fn daemon_info_response_matches_main_js_shape() {
        assert_eq!(
            daemon_info_response(None, DEFAULT_PORT, DEFAULT_HOST, false),
            json!({"isOwned": false, "isRunning": false, "port": 50051})
        );
        let running = Lifecycle {
            is_owned: true,
            pid: Some(4242),
            stopping: false,
        };
        assert_eq!(
            daemon_info_response(Some(&running), 50051, "127.0.0.1", true),
            json!({
                "isOwned": true,
                "pid": 4242,
                "port": 50051,
                "host": "127.0.0.1",
                "isRunning": true
            })
        );
        assert_eq!(
            daemon_info_response(Some(&Lifecycle::IDLE), 50051, "127.0.0.1", true),
            json!({
                "isOwned": false,
                "pid": null,
                "port": 50051,
                "host": "127.0.0.1",
                "isRunning": true
            })
        );
    }

    #[test]
    fn lifecycle_responses_match_main_js_shape() {
        assert_eq!(
            spawned_result(50051, 4242),
            json!({"spawned": true, "port": 50051, "pid": 4242})
        );
        assert_eq!(
            external_result(50051),
            json!({"spawned": false, "port": 50051, "external": true})
        );
        assert_eq!(
            stop_not_owned_response(),
            json!({"stopped": false, "reason": "not_owned_or_running"})
        );
        assert_eq!(stop_done_response(), json!({"stopped": true}));
        assert_eq!(
            restart_daemon_success(spawned_result(50051, 4242)),
            json!({"success": true, "spawned": true, "port": 50051, "pid": 4242})
        );
        assert_eq!(
            restart_daemon_success(external_result(50051)),
            json!({"success": true, "spawned": false, "port": 50051, "external": true})
        );
        assert_eq!(
            restart_daemon_failure("boom"),
            json!({"success": false, "error": "boom"})
        );
        assert_eq!(restart_app_response(), json!({"success": true}));
    }

    // --- Comportamiento con binario falso (nunca un daemon real) ---

    #[test]
    fn start_attaches_to_an_external_daemon_when_the_port_is_open() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let dir = TempDir::new("external");
        let mgr = DaemonManager::new(test_config(port, dir.path()));

        let res = mgr.start().unwrap();
        assert_eq!(res, external_result(port));
        assert!(!mgr.lifecycle().is_owned);
        assert!(mgr.is_port_open());
        assert_eq!(mgr.stop(), stop_not_owned_response());
        assert_eq!(
            mgr.status(),
            json!({"isOwned": false, "pid": null, "port": port, "host": "127.0.0.1"})
        );
        drop(listener);
    }

    #[test]
    fn start_without_binary_returns_the_exact_not_found_message() {
        let port = free_port();
        let dir = TempDir::new("missing");
        let mgr = DaemonManager::new(test_config(port, dir.path()));

        let err = mgr.start().unwrap_err();
        assert_eq!(
            err,
            "No se encontró el binario conduitd en las rutas predeterminadas."
        );
        assert!(!mgr.lifecycle().is_owned);
        assert_eq!(mgr.lifecycle().pid, None);
        assert_eq!(
            mgr.status(),
            json!({"isOwned": false, "pid": null, "port": port, "host": "127.0.0.1"})
        );
    }

    #[test]
    fn find_binary_with_matches_the_js_resolution_order() {
        let dir = TempDir::new("find");
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::write(bin_dir.join("conduitd"), "#!/bin/sh\n").unwrap();
        let explicit = dir.path().join("explicit-conduitd");
        std::fs::write(&explicit, "#!/bin/sh\n").unwrap();

        let config = test_config(free_port(), dir.path());
        let mgr = DaemonManager::new(config);

        let exists = |p: &Path| p.exists();
        let is_file = |p: &Path| p.is_file();

        // `path.resolve(__dirname, '../bin', name)` desde exe_dir=dir → dir/bin
        assert_eq!(
            mgr.find_binary_with(None, &exists, &is_file),
            Some(dir.path().join("bin").join("conduitd"))
        );
        // CONDUITD_PATH tiene precedencia sobre los candidatos
        assert_eq!(
            mgr.find_binary_with(Some(explicit.to_string_lossy().as_ref()), &exists, &is_file),
            Some(explicit.clone())
        );
        // `binaryPath` explícito solo exige existSync (a diferencia de los
        // candidatos): un directorio con ese path también se devuelve.
        let dir_named = dir.path().join("bin2");
        std::fs::create_dir_all(&dir_named).unwrap();
        let mut config2 = test_config(free_port(), dir.path());
        config2.binary_path = Some(dir_named.clone());
        let mgr2 = DaemonManager::new(config2);
        assert_eq!(
            mgr2.find_binary_with(None, &exists, &is_file),
            Some(dir_named)
        );
    }

    #[test]
    fn start_spawns_the_fake_binary_and_stop_terminates_it() {
        let dir = TempDir::new("spawn");
        let bin = fake_binary(dir.path(), "conduitd", "exec sleep 30");
        let port = free_port();
        let mut config = test_config(port, dir.path());
        config.binary_path = Some(bin);

        // El binario falso no abre el puerto: una hebra del test lo abre para
        // ejercitar la espera de readiness.
        let opener = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
        });

        let mgr = DaemonManager::new(config);
        let res = mgr.start().unwrap();
        let pid = res.get("pid").and_then(Value::as_u64).expect("pid") as u32;
        assert_eq!(res, json!({"spawned": true, "port": port, "pid": pid}));
        assert!(mgr.lifecycle().is_owned);
        assert_eq!(mgr.lifecycle().pid, Some(pid));
        assert_eq!(
            mgr.status(),
            json!({"isOwned": true, "pid": pid, "port": port, "host": "127.0.0.1"})
        );

        let listener = opener.join().unwrap();
        assert_eq!(mgr.stop(), stop_done_response());
        assert_eq!(mgr.lifecycle(), Lifecycle::IDLE);
        assert!(wait_until_dead(pid, Duration::from_secs(2)));
        drop(listener);
    }

    #[test]
    fn start_times_out_with_the_exact_message_and_cleans_up_the_child() {
        let dir = TempDir::new("timeout");
        let bin = fake_binary(dir.path(), "conduitd", "exec sleep 30");
        let port = free_port();
        let mut config = test_config(port, dir.path());
        config.binary_path = Some(bin);
        config.ready_wait = Duration::from_millis(300);
        config.ready_interval = Duration::from_millis(50);
        config.stop_kill_timeout = Duration::from_millis(500);

        let mgr = DaemonManager::new(config);
        let err = mgr.start().unwrap_err();
        assert_eq!(
            err,
            format!(
                "Tiempo de espera agotado: conduitd no abrió el puerto {} en 10s.",
                port
            )
        );
        assert!(!mgr.lifecycle().is_owned);
        assert_eq!(mgr.lifecycle().pid, None);
        assert_eq!(mgr.stop(), stop_not_owned_response());
    }

    #[test]
    fn unexpected_child_exit_clears_state_and_notifies_the_callback() {
        let dir = TempDir::new("exit");
        let bin = fake_binary(dir.path(), "conduitd", "exec sleep 30");
        let port = free_port();
        let mut config = test_config(port, dir.path());
        config.binary_path = Some(bin);

        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let mgr = Arc::new(DaemonManager::with_on_exit(
            config,
            Some(Arc::new(move |outcome| {
                let _ = tx.lock().unwrap().send(outcome);
            })),
        ));

        let opener = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
        });

        let res = mgr.start().unwrap();
        let pid = res.get("pid").and_then(Value::as_u64).expect("pid") as u32;
        let listener = opener.join().unwrap();

        // Crash externo del hijo (no es stop()).
        signal_pid(pid, 9);
        let outcome = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("callback de salida");
        assert!(outcome.was_owned);
        assert!(!outcome.was_stopping);
        assert!(outcome.notifies_renderer());
        assert_eq!(outcome.code, None);
        assert_eq!(outcome.signal, Some("SIGKILL".to_string()));
        assert_eq!(mgr.lifecycle(), Lifecycle::IDLE);
        assert_eq!(mgr.status()["pid"], Value::Null);
        drop(listener);
    }

    #[test]
    fn stop_escalates_to_sigkill_after_the_configured_timeout() {
        let dir = TempDir::new("sigkill");
        // sh ignora SIGTERM y gira en un loop interno (sin procesos hijos).
        let bin = fake_binary(dir.path(), "conduitd", "trap '' TERM\nwhile :; do :; done");
        let port = free_port();
        let mut config = test_config(port, dir.path());
        config.binary_path = Some(bin);
        config.stop_kill_timeout = Duration::from_millis(250);

        let opener = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
        });

        let mgr = DaemonManager::new(config);
        let res = mgr.start().unwrap();
        let pid = res.get("pid").and_then(Value::as_u64).expect("pid") as u32;
        let listener = opener.join().unwrap();

        let started = Instant::now();
        assert_eq!(mgr.stop(), stop_done_response());
        let elapsed = started.elapsed();
        assert!(
            elapsed >= Duration::from_millis(200),
            "stop debe esperar el timeout antes de SIGKILL: {:?}",
            elapsed
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "stop no debe colgarse: {:?}",
            elapsed
        );
        assert_eq!(mgr.lifecycle(), Lifecycle::IDLE);
        assert!(wait_until_dead(pid, Duration::from_secs(2)));
        drop(listener);
    }

    #[test]
    fn restart_stops_the_port_and_spawns_again() {
        let dir = TempDir::new("restart");
        let bin = fake_binary(dir.path(), "conduitd", "exec sleep 30");
        let port = free_port();
        let mut config = test_config(port, dir.path());
        config.binary_path = Some(bin);

        let opener = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
        });

        let mgr = DaemonManager::new(config);
        let first = mgr.start().unwrap();
        let first_pid = first.get("pid").and_then(Value::as_u64).expect("pid") as u32;
        let listener = opener.join().unwrap();

        // Simula el cierre del daemon (libera el puerto) y la reapertura que
        // provoca el nuevo start() lanzado por restart().
        let closer = std::thread::spawn(move || {
            drop(listener);
            std::thread::sleep(Duration::from_millis(200));
            std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
        });

        let res = mgr.restart().unwrap();
        let second_pid = res.get("pid").and_then(Value::as_u64).expect("pid") as u32;
        assert_eq!(res["spawned"], Value::Bool(true));
        assert_eq!(res["port"], json!(port));
        assert_ne!(first_pid, second_pid);
        assert!(mgr.lifecycle().is_owned);

        let listener = closer.join().unwrap();
        assert_eq!(mgr.stop(), stop_done_response());
        assert!(wait_until_dead(second_pid, Duration::from_secs(2)));
        drop(listener);
    }

    #[test]
    fn log_reader_keeps_forwarding_after_a_non_utf8_line() {
        let dir = TempDir::new("loglossy");
        let bin = fake_binary(dir.path(), "noisy", "printf 'ruta: /tmp/caf\\377\\nlinea valida\\n'");
        let mut child = Command::new(&bin).stdout(Stdio::piped()).spawn().unwrap();
        let (mut sink, mut reader) = (Vec::new(), BufReader::new(child.stdout.take().unwrap()));
        forward_log_lines(&mut reader, LogStream::Stdout, &mut sink);
        let out = String::from_utf8(sink).unwrap();
        // La línea no UTF-8 se convierte con pérdida y el lector sigue leyendo:
        // el hijo pudo terminar de escribir (sin SIGPIPE).
        assert!(child.wait().unwrap().success());
        assert_eq!(
            out.lines().collect::<Vec<_>>(),
            vec!["[conduitd] ruta: /tmp/caf\u{FFFD}", "[conduitd] linea valida"]
        );
        // Un sink que falla al escribir (archivo abierto en solo-lectura) no
        // debe entrar en pánico.
        let mut ro = std::fs::File::open(dir.path().join("noisy")).unwrap();
        forward_log_lines(&b"linea\ndos\n"[..], LogStream::Stderr, &mut ro);
    }
}
