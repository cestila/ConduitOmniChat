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

/// Resultado de la fase de arranque que corre bajo `op_lock`: el puerto ya
/// atiende (daemon ajeno) o hay un hijo propio al que esperar readiness.
enum StartClaim {
    External(Value),
    Owned { pid: u32 },
}

struct Inner {
    lifecycle: Lifecycle,
    child: Option<Child>,
    /// `Some(owned)`: un `restart()` está en el hueco de espera de cierre del
    /// puerto (sin `op_lock`) y `owned` dice si había detenido un hijo propio;
    /// un `stop()` que llegue ahí lo cancela antes de que spawnee (R4-001).
    restart_gap: Option<bool>,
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
                    restart_gap: None,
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

    /// Espera a que el puerto abra, abandonando si el hijo `pid` deja de ser
    /// nuestro (un `stop()` concurrente o un crash): no tiene sentido seguir
    /// esperando hasta el timeout de 10 s.
    fn wait_for_ready(&self, pid: u32) -> bool {
        let config = &self.state.config;
        let start = Instant::now();
        while start.elapsed() < config.ready_wait {
            if self.is_port_open() {
                return true;
            }
            let lifecycle = self.lifecycle();
            if !(lifecycle.is_owned && lifecycle.pid == Some(pid)) {
                return false;
            }
            thread::sleep(config.ready_interval);
        }
        false
    }

    pub fn start(&self) -> Result<Value, String> {
        let claim = {
            let _guard = self.state.op_lock.lock().unwrap();
            self.claim_start()?
        };
        self.finish_start(claim)
    }

    /// Fase de arranque bajo `op_lock`: decide qué hacer y, si hay que spawnear,
    /// lo hace. No espera readiness (`finish_start` la espera sin el lock).
    fn claim_start(&self) -> Result<StartClaim, String> {
        let port = self.state.config.port;

        // 1. Si ya somos dueños de un hijo vivo, no se pisa la propiedad ni se
        //    spawnea un segundo hijo: se espera al que ya tenemos (R3-003).
        let lifecycle = self.lifecycle();
        if lifecycle.is_owned {
            if let Some(pid) = lifecycle.pid {
                return Ok(StartClaim::Owned { pid });
            }
        }

        // 2. ¿Ya hay un proceso respondiendo en el puerto?
        if self.is_port_open() {
            let mut inner = self.state.inner.lock().unwrap();
            inner.lifecycle = Lifecycle::IDLE;
            return Ok(StartClaim::External(external_result(port)));
        }

        // 3. Localizar el binario.
        let bin = self.find_binary().ok_or_else(binary_not_found_message)?;
        let cwd = bin
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));

        // 4. Spawnear con el entorno heredado y stdio ['ignore','pipe','pipe'].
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

        Ok(StartClaim::Owned { pid })
    }

    /// Espera la readiness del hijo y limpia si vence el timeout. Corre **sin**
    /// `op_lock`: con el lock tomado, un `start()` en espera bloqueaba a
    /// `stop()`/`restart()` hasta 10 s (R3-004).
    fn finish_start(&self, claim: StartClaim) -> Result<Value, String> {
        let port = self.state.config.port;
        let pid = match claim {
            StartClaim::External(value) => return Ok(value),
            StartClaim::Owned { pid } => pid,
        };

        if self.wait_for_ready(pid) {
            return Ok(spawned_result(port, pid));
        }

        {
            let _guard = self.state.op_lock.lock().unwrap();
            // Solo se detiene el hijo si sigue siendo el nuestro: un `stop()`
            // concurrente ya pudo limpiar el estado y matarlo.
            let lifecycle = self.lifecycle();
            if lifecycle.is_owned && lifecycle.pid == Some(pid) {
                let timeout = self.state.config.stop_kill_timeout;
                self.stop_locked(timeout);
            }
        }
        Err(port_timeout_message(port))
    }

    pub fn stop(&self) -> Value {
        let _guard = self.state.op_lock.lock().unwrap();
        let timeout = self.state.config.stop_kill_timeout;
        let result = self.stop_locked(timeout);
        // Un `stop()` cancela el reinicio que esté en el hueco de espera del
        // puerto (R4-001): si ese reinicio había detenido un hijo propio, este
        // stop efectivamente lo detuvo y no debe spawnearse otro.
        let cancelled = self.state.inner.lock().unwrap().restart_gap.take();
        if result == stop_done_response() || cancelled == Some(true) {
            return stop_done_response();
        }
        result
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
        {
            let _guard = self.state.op_lock.lock().unwrap();
            let stopped = self.stop_locked(self.state.config.stop_kill_timeout);
            // Marca el reinicio en curso bajo el lock: un `stop()` en el hueco
            // de espera del puerto lo cancela (R4-001).
            let owned = stopped == stop_done_response();
            self.state.inner.lock().unwrap().restart_gap = Some(owned);
        }
        // Esperar a que el puerto realmente cierre, también sin `op_lock` para
        // no bloquear a `stop()`/`start()` (misma razón que en `start`).
        self.wait_for_port(
            false,
            self.state.config.port_close_wait,
            self.state.config.port_close_interval,
        );
        let claim = {
            let _guard = self.state.op_lock.lock().unwrap();
            // `None`: un `stop()` llegó en el hueco y canceló este reinicio, así
            // que no se spawnea nada y se informa el stop ya hecho (R4-001).
            if self.state.inner.lock().unwrap().restart_gap.take().is_none() {
                return Ok(stop_done_response());
            }
            self.claim_start()?
        };
        self.finish_start(claim)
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
    thread::spawn(move || match stream {
        LogStream::Stdout => {
            let mut out = std::io::stdout();
            forward_log_lines(reader, stream, &mut out);
        }
        LogStream::Stderr => {
            let mut err = std::io::stderr();
            forward_log_lines(reader, stream, &mut err);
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
    #[cfg(unix)]
    use std::sync::mpsc;
    use std::sync::Mutex;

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

    /// Puertos de los tests: rango propio fuera del rango efímero del kernel
    /// (32768-60999 en Linux) y una reserva por test. Antes cada test hacía
    /// `bind("127.0.0.1:0")`, soltaba el listener y reusaba el puerto: el kernel
    /// podía repartir el mismo puerto a dos tests en paralelo y el probe de
    /// readiness de uno veía el listener del otro (`external: true` en vez de
    /// spawn, o un `stop()` sin puerto que cerrar) → flake ~50% (R3-001).
    const TEST_PORT_BASE: u16 = 20_000;
    const TEST_PORT_SPAN: u16 = 8_000;

    /// Puertos ya entregados en este proceso (nunca se reparten dos veces).
    static TEST_PORTS_TAKEN: Mutex<Vec<u16>> = Mutex::new(Vec::new());

    /// Reserva de puerto de un test. Mantiene un listener vivo hasta `release()`
    /// (handoff) para que nadie más lo tome mientras el test arma el escenario,
    /// y conserva el puerto reservado mientras el guard viva.
    struct TestPort {
        port: u16,
        listener: Option<std::net::TcpListener>,
    }

    impl TestPort {
        fn reserve() -> TestPort {
            let mut taken = TEST_PORTS_TAKEN
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            // Offset por proceso: dos `cargo test` en paralelo no arrancan en el
            // mismo puerto.
            let base = (std::process::id() % TEST_PORT_SPAN as u32) as u16;
            for step in 0..TEST_PORT_SPAN {
                let port = TEST_PORT_BASE + (base + step) % TEST_PORT_SPAN;
                if taken.contains(&port) {
                    continue;
                }
                if let Ok(listener) = std::net::TcpListener::bind(("127.0.0.1", port)) {
                    taken.push(port);
                    return TestPort {
                        port,
                        listener: Some(listener),
                    };
                }
            }
            panic!("no hay puertos libres en el rango de tests");
        }

        /// Suelta el listener para que el test simule al daemon que abre el
        /// puerto. El puerto sigue reservado: ningún otro test lo recibe.
        ///
        /// Antes de volver espera a que el puerto deje de aceptar conexiones:
        /// si otro test hizo `fork()` mientras este listener estaba abierto, el
        /// hijo hereda el fd (CLOEXEC lo cierra recién en el `exec`) y el probe
        /// de `claim_start()` vería un daemon externo inexistente, así que
        /// `start()` devolvería `external` en vez de spawnear (flake ~1/300).
        /// Con el puerto ya cerrado, ningún fork posterior hereda nada.
        fn release(&mut self) -> u16 {
            self.listener = None;
            let deadline = Instant::now() + Duration::from_secs(2);
            while probe_port("127.0.0.1", self.port, Duration::from_millis(50)) {
                assert!(
                    Instant::now() < deadline,
                    "el puerto {} sigue abierto después de soltar el listener",
                    self.port
                );
                std::thread::sleep(Duration::from_millis(1));
            }
            self.port
        }
    }

    impl Drop for TestPort {
        fn drop(&mut self) {
            self.listener = None;
            let mut taken = TEST_PORTS_TAKEN
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            taken.retain(|port| *port != self.port);
        }
    }

    /// "Binario falso" de los tests: `/bin/sh -c <script>` en vez de un script
    /// escrito en un directorio temporal. Escribir un archivo ejecutable
    /// mientras otro test hace `fork()` deja el descriptor de escritura
    /// abierto en el hijo y el `exec` falla con `ETXTBSY` ("Text file busy") —
    /// la segunda causa del flake, además de los puertos repetidos. Además es
    /// Unix-only, así que los tests que lo usan van bajo `#[cfg(unix)]` para
    /// que `cargo test` compile en Windows (R3-002).
    #[cfg(unix)]
    const FAKE_SHELL: &str = "/bin/sh";

    #[cfg(unix)]
    fn fake_command(config: &mut DaemonConfig, script: &str) {
        config.binary_path = Some(PathBuf::from(FAKE_SHELL));
        config.spawn_args = vec!["-c".to_string(), script.to_string()];
    }

    /// Script del `sh` falso que ignora SIGTERM y recién después avisa que el
    /// trap está instalado escribiendo el archivo que llega en `$1`.
    #[cfg(unix)]
    const IGNORE_TERM_SCRIPT: &str = "trap '' TERM\n: > \"$1\"\nwhile :; do :; done";

    /// Monta el `sh` falso que ignora SIGTERM y devuelve la ruta del archivo de
    /// readiness. El hijo lo crea cuando el trap ya está instalado: si el test
    /// mandara SIGTERM antes, el hijo moriría al instante y la medición del
    /// timeout de `stop()` daría ~25ms en vez de los 250ms configurados (flake
    /// de T3c, carrera entre el spawn y la instalación del trap).
    #[cfg(unix)]
    fn fake_command_ignoring_term(config: &mut DaemonConfig, dir: &Path) -> PathBuf {
        let ready = dir.join("fake-shell-ready");
        config.binary_path = Some(PathBuf::from(FAKE_SHELL));
        config.spawn_args = vec![
            "-c".to_string(),
            IGNORE_TERM_SCRIPT.to_string(),
            // Con `sh -c`, el argumento siguiente es `$0`; `$1` es la ruta.
            "conduit-fake-shell".to_string(),
            ready.to_string_lossy().into_owned(),
        ];
        ready
    }

    /// Espera el handshake de readiness del `sh` falso (trap ya instalado).
    #[cfg(unix)]
    fn wait_until_trap_installed(ready: &Path) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready.exists() {
            assert!(
                Instant::now() < deadline,
                "el sh falso no instaló el trap a tiempo: {}",
                ready.display()
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Espera a que el manager tenga spawneado el hijo esperado. Es el handoff
    /// determinista de los tests que simulan un daemon que abre el puerto:
    /// abren el puerto solo después de que `start()` decidió spawnear, así el
    /// probe inicial de `start()` nunca ve el puerto abierto por timing.
    #[cfg(unix)]
    fn wait_until_spawned(mgr: &DaemonManager, previous: Option<u32>) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let pid = mgr.lifecycle().pid;
            if pid.is_some() && pid != previous {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "el manager no spawneó el hijo esperado"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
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

    #[cfg(unix)]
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
        // `ports` mantiene el listener vivo y el puerto reservado hasta el final.
        let ports = TestPort::reserve();
        let port = ports.port;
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
    }

    #[test]
    fn start_without_binary_returns_the_exact_not_found_message() {
        let mut ports = TestPort::reserve();
        let port = ports.release();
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

        let ports = TestPort::reserve();
        let config = test_config(ports.port, dir.path());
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
        let mut config2 = test_config(ports.port, dir.path());
        config2.binary_path = Some(dir_named.clone());
        let mgr2 = DaemonManager::new(config2);
        assert_eq!(
            mgr2.find_binary_with(None, &exists, &is_file),
            Some(dir_named)
        );
    }

    #[test]
    #[cfg(unix)]
    fn start_spawns_the_fake_binary_and_stop_terminates_it() {
        let dir = TempDir::new("spawn");
        let mut ports = TestPort::reserve();
        let port = ports.release();
        let mut config = test_config(port, dir.path());
        fake_command(&mut config, "exec sleep 30");

        // El binario falso no abre el puerto: una hebra del test lo abre para
        // ejercitar la espera de readiness.
        let mgr = Arc::new(DaemonManager::new(config));
        let opener = {
            let mgr = Arc::clone(&mgr);
            std::thread::spawn(move || {
                wait_until_spawned(&mgr, None);
                std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
            })
        };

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
    #[cfg(unix)]
    fn start_times_out_with_the_exact_message_and_cleans_up_the_child() {
        let dir = TempDir::new("timeout");
        let mut ports = TestPort::reserve();
        let port = ports.release();
        let mut config = test_config(port, dir.path());
        fake_command(&mut config, "exec sleep 30");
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
    #[cfg(unix)]
    fn unexpected_child_exit_clears_state_and_notifies_the_callback() {
        let dir = TempDir::new("exit");
        let mut ports = TestPort::reserve();
        let port = ports.release();
        let mut config = test_config(port, dir.path());
        fake_command(&mut config, "exec sleep 30");

        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let mgr = Arc::new(DaemonManager::with_on_exit(
            config,
            Some(Arc::new(move |outcome| {
                let _ = tx.lock().unwrap().send(outcome);
            })),
        ));

        let opener = {
            let mgr = Arc::clone(&mgr);
            std::thread::spawn(move || {
                wait_until_spawned(&mgr, None);
                std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
            })
        };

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
    #[cfg(unix)]
    fn stop_escalates_to_sigkill_after_the_configured_timeout() {
        let dir = TempDir::new("sigkill");
        // sh ignora SIGTERM y gira en un loop interno (sin procesos hijos).
        let mut ports = TestPort::reserve();
        let port = ports.release();
        let mut config = test_config(port, dir.path());
        let ready = fake_command_ignoring_term(&mut config, dir.path());
        config.stop_kill_timeout = Duration::from_millis(250);

        let mgr = Arc::new(DaemonManager::new(config));
        let opener = {
            let mgr = Arc::clone(&mgr);
            std::thread::spawn(move || {
                wait_until_spawned(&mgr, None);
                std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
            })
        };

        let res = mgr.start().unwrap();
        let pid = res.get("pid").and_then(Value::as_u64).expect("pid") as u32;
        let listener = opener.join().unwrap();
        // Handshake: el SIGTERM de `stop()` sólo puede llegar con el trap ya
        // instalado, así el hijo siempre espera el timeout antes del SIGKILL.
        wait_until_trap_installed(&ready);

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
    #[cfg(unix)]
    fn restart_stops_the_port_and_spawns_again() {
        let dir = TempDir::new("restart");
        let mut ports = TestPort::reserve();
        let port = ports.release();
        let mut config = test_config(port, dir.path());
        fake_command(&mut config, "exec sleep 30");

        let mgr = Arc::new(DaemonManager::new(config));
        let opener = {
            let mgr = Arc::clone(&mgr);
            std::thread::spawn(move || {
                wait_until_spawned(&mgr, None);
                std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
            })
        };

        let first = mgr.start().unwrap();
        let first_pid = first.get("pid").and_then(Value::as_u64).expect("pid") as u32;
        let listener = opener.join().unwrap();

        // Simula el cierre del daemon (libera el puerto) y la reapertura que
        // provoca el nuevo start() lanzado por restart().
        let closer = {
            let mgr = Arc::clone(&mgr);
            std::thread::spawn(move || {
                drop(listener);
                wait_until_spawned(&mgr, Some(first_pid));
                std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
            })
        };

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
    #[cfg(unix)]
    fn start_keeps_an_already_owned_child_instead_of_overwriting_it() {
        let dir = TempDir::new("owned");
        let mut ports = TestPort::reserve();
        let port = ports.release();
        let mut config = test_config(port, dir.path());
        fake_command(&mut config, "exec sleep 30");

        let mgr = Arc::new(DaemonManager::new(config));
        let opener = {
            let mgr = Arc::clone(&mgr);
            std::thread::spawn(move || {
                wait_until_spawned(&mgr, None);
                std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
            })
        };

        let first = mgr.start().unwrap();
        let pid = first.get("pid").and_then(Value::as_u64).expect("pid") as u32;
        let listener = opener.join().unwrap();

        // Segundo start() con el puerto ya abierto: el hijo es nuestro, así que
        // no se pierde la propiedad ni se reporta como daemon externo.
        let again = mgr.start().unwrap();
        assert_eq!(again, spawned_result(port, pid));
        assert!(mgr.lifecycle().is_owned);
        assert_eq!(mgr.lifecycle().pid, Some(pid));

        assert_eq!(mgr.stop(), stop_done_response());
        assert_eq!(mgr.lifecycle(), Lifecycle::IDLE);
        assert!(wait_until_dead(pid, Duration::from_secs(2)));
        drop(listener);
    }

    #[test]
    #[cfg(unix)]
    fn stop_during_the_start_readiness_wait_is_not_blocked_and_kills_the_child() {
        let dir = TempDir::new("stopduringstart");
        let mut ports = TestPort::reserve();
        let port = ports.release();
        let mut config = test_config(port, dir.path());
        fake_command(&mut config, "exec sleep 30");
        // El binario falso no abre el puerto: start() espera readiness.
        config.ready_wait = Duration::from_millis(1_200);
        config.ready_interval = Duration::from_millis(20);

        let mgr = Arc::new(DaemonManager::new(config));
        let starter = {
            let mgr = Arc::clone(&mgr);
            std::thread::spawn(move || mgr.start())
        };
        wait_until_spawned(&mgr, None);
        let pid = mgr.lifecycle().pid.expect("start spawneó el hijo");

        let started = Instant::now();
        assert_eq!(mgr.stop(), stop_done_response());
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(600),
            "stop no debe esperar el ready_wait de start(): {:?}",
            elapsed
        );
        assert!(wait_until_dead(pid, Duration::from_secs(2)));
        assert_eq!(mgr.lifecycle(), Lifecycle::IDLE);

        let err = starter.join().unwrap().unwrap_err();
        assert_eq!(
            err,
            format!(
                "Tiempo de espera agotado: conduitd no abrió el puerto {} en 10s.",
                port
            )
        );
    }

    #[test]
    #[cfg(unix)]
    fn stop_during_the_restart_port_close_gap_cancels_the_pending_spawn() {
        let dir = TempDir::new("stopduringrestart");
        let mut ports = TestPort::reserve();
        let port = ports.release();
        let mut config = test_config(port, dir.path());
        fake_command(&mut config, "exec sleep 10");
        let mgr = Arc::new(DaemonManager::new(config));
        let opener_mgr = Arc::clone(&mgr);
        let opener = std::thread::spawn(move || {
            wait_until_spawned(&opener_mgr, None);
            std::net::TcpListener::bind(("127.0.0.1", port)).unwrap()
        });
        let first_pid = mgr.start().unwrap()["pid"].as_u64().expect("pid") as u32;
        let listener = opener.join().unwrap();
        // `restart()` mata al hijo y espera el cierre del puerto sin `op_lock`
        // (R3-004); el `stop()` llega en ese hueco y debe cancelar el spawn en
        // vez de responder `not_owned_or_running` y dejar un hijo vivo (R4-001).
        let restarter = {
            let mgr = Arc::clone(&mgr);
            std::thread::spawn(move || mgr.restart())
        };
        assert!(wait_until_dead(first_pid, Duration::from_secs(2)));
        assert_eq!(mgr.stop(), stop_done_response());
        drop(listener); // el puerto cierra: sin cancelar, `restart()` spawnea
        assert_eq!(restarter.join().unwrap(), Ok(stop_done_response()));
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(mgr.lifecycle(), Lifecycle::IDLE);
    }

    #[test]
    #[cfg(unix)]
    fn log_reader_keeps_forwarding_after_a_non_utf8_line() {
        let dir = TempDir::new("loglossy");
        let mut child = Command::new(FAKE_SHELL)
            .args(["-c", "printf 'ruta: /tmp/caf\\377\\nlinea valida\\n'"])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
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
        let ro_path = dir.path().join("solo-lectura");
        std::fs::write(&ro_path, b"x").unwrap();
        let mut ro = std::fs::File::open(&ro_path).unwrap();
        forward_log_lines(&b"linea\ndos\n"[..], LogStream::Stderr, &mut ro);
    }

    #[test]
    fn spawn_log_reader_does_not_hold_stdio_locks_while_waiting_for_child_output() {
        struct BlockingPipeReader {
            rx: std::sync::mpsc::Receiver<Vec<u8>>,
            on_block: std::sync::mpsc::Sender<()>,
        }

        impl Read for BlockingPipeReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let _ = self.on_block.send(());
                match self.rx.recv() {
                    Ok(chunk) => {
                        let len = chunk.len().min(buf.len());
                        buf[..len].copy_from_slice(&chunk[..len]);
                        Ok(len)
                    }
                    Err(_) => Ok(0),
                }
            }
        }

        for stream in [LogStream::Stdout, LogStream::Stderr] {
            let label = match stream {
                LogStream::Stdout => "stdout",
                LogStream::Stderr => "stderr",
            };
            let (feed_tx, feed_rx) = std::sync::mpsc::channel::<Vec<u8>>();
            let (blocked_tx, blocked_rx) = std::sync::mpsc::channel::<()>();
            spawn_log_reader(
                BlockingPipeReader {
                    rx: feed_rx,
                    on_block: blocked_tx,
                },
                stream,
            );
            blocked_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("log reader should block waiting for child output");

            let (lock_tx, lock_rx) = std::sync::mpsc::channel::<()>();
            let probe = thread::spawn(move || {
                match stream {
                    LogStream::Stdout => {
                        let _guard = std::io::stdout().lock();
                    }
                    LogStream::Stderr => {
                        let _guard = std::io::stderr().lock();
                    }
                }
                let _ = lock_tx.send(());
            });

            let got_lock = lock_rx.recv_timeout(Duration::from_millis(500));
            drop(feed_tx);
            let _ = probe.join();
            assert!(
                got_lock.is_ok(),
                "spawn_log_reader held global {} lock while blocked on pipe",
                label
            );
        }
    }
}
