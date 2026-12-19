// Guardia de subframes de Conduit (T2c, R1-003).
//
// El handler `on_permission_request` de Tauri/wry solo recibe `PermissionKind`
// y el `Webview` top-level (`webview.url()`): no hay señal por frame, así que
// un iframe de terceros (YouTube/TikTok/Instagram en el renderer) no puede
// distinguirse desde Rust. Esta guardia se inyecta en TODOS los frames
// (`initialization_script_for_all_frames`) y, fuera del frame principal,
// reemplaza las APIs de captura por un rechazo `NotAllowedError`.
//
// En el frame principal (`window.top === window`) no hace nada: el permiso real
// lo sigue decidiendo `src/permissions.rs`. Es defensa en profundidad, no un
// chequeo de frame en el handler de permisos.
(function () {
  'use strict';
  try {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return;
    if (window.top === window) return;

    function denied() {
      var error;
      if (typeof DOMException === 'function') {
        error = new DOMException('Permission denied', 'NotAllowedError');
      } else {
        error = new Error('Permission denied');
        error.name = 'NotAllowedError';
      }
      return Promise.reject(error);
    }

    function block(target, name) {
      if (!target || typeof target[name] !== 'function') return;
      try {
        Object.defineProperty(target, name, {
          value: denied,
          writable: false,
          configurable: false
        });
      } catch (_) {
        try { target[name] = denied; } catch (_) {}
      }
    }

    var devices = navigator.mediaDevices;
    if (devices) {
      block(devices, 'getUserMedia');
      block(devices, 'getDisplayMedia');
    }
    block(navigator, 'getUserMedia');
    block(navigator, 'webkitGetUserMedia');
    block(navigator, 'mozGetUserMedia');
  } catch (_) {}
})();
