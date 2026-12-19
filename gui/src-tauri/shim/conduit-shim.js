// Shim de `window.conduitAPI` para el shell Tauri v2 (T2).
//
// Reexpone el mismo objeto que `gui/preload.js` construye con contextBridge, pero
// cada método despacha por el comando genérico de Rust:
//
//     invoke('conduit', { channel, args })
//
// El mapa método→canal vive en `channels.json` (versionado). Este archivo se
// inyecta como initialization script en la webview (Rust lo concatena con el
// mapa) y también se puede requerir desde Node para los tests:
//
//     const shim = require('../src-tauri/shim/conduit-shim.js');
//     const conduitAPI = shim.createConduitAPI({ invoke, listen });
(function (root) {
  'use strict';

  var hasModule = typeof module === 'object' && module !== null && typeof module.exports === 'object';
  var defaultChannels = null;

  function loadChannels() {
    if (defaultChannels) return defaultChannels;
    if (root && root.__CONDUIT_SHIM_CHANNELS__) {
      defaultChannels = root.__CONDUIT_SHIM_CHANNELS__;
    } else if (hasModule) {
      defaultChannels = require('./channels.json');
    }
    if (!defaultChannels) {
      throw new Error('conduit shim: channel map (channels.json) is not available');
    }
    return defaultChannels;
  }

  // El IPC JSON de Tauri no transporta binarios: los `ArrayBuffer`/vistas
  // tipadas (p. ej. el buffer de `saveTempAttachment`/`saveVoiceNote`,
  // `gui/src/app.js:5170,2210`) viajan como `{ __conduit_binary__: <base64> }`
  // y `src/io.rs` los decodifica con la misma clave.
  var BINARY_ENVELOPE_KEY = '__conduit_binary__';
  var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function bytesToBase64(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i += 3) {
      var b0 = bytes[i];
      var has1 = i + 1 < bytes.length;
      var has2 = i + 2 < bytes.length;
      var b1 = has1 ? bytes[i + 1] : 0;
      var b2 = has2 ? bytes[i + 2] : 0;
      out += B64_ALPHABET.charAt(b0 >> 2);
      out += B64_ALPHABET.charAt(((b0 & 3) << 4) | (b1 >> 4));
      out += has1 ? B64_ALPHABET.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '=';
      out += has2 ? B64_ALPHABET.charAt(b2 & 63) : '=';
    }
    return out;
  }

  function encodeBinaryValue(value) {
    if (typeof ArrayBuffer === 'undefined' || value === null || value === undefined) {
      return null;
    }
    if (value instanceof ArrayBuffer) {
      var envelope = {};
      envelope[BINARY_ENVELOPE_KEY] = bytesToBase64(new Uint8Array(value));
      return envelope;
    }
    if (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) {
      var viewEnvelope = {};
      viewEnvelope[BINARY_ENVELOPE_KEY] = bytesToBase64(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      );
      return viewEnvelope;
    }
    return null;
  }

  // Los args viajan como array JSON posicional: se rellenan hasta la aridad
  // declarada con null (JSON no tiene undefined), igual que el IPC posicional de
  // Electron cuando el llamador omite argumentos finales.
  function normalizeArgs(argsLike, arity) {
    var declared = typeof arity === 'number' && arity >= 0 ? arity : 0;
    var length = Math.max(declared, argsLike.length);
    var out = [];
    for (var i = 0; i < length; i++) {
      var raw = argsLike[i];
      var value = raw === undefined ? null : raw;
      var binary = encodeBinaryValue(value);
      out.push(binary !== null ? binary : value);
    }
    return out;
  }

  function findInvoke(win) {
    if (!win) return null;
    var internals = win.__TAURI_INTERNALS__;
    if (internals && typeof internals.invoke === 'function') {
      return function (command, payload) { return internals.invoke(command, payload); };
    }
    var tauri = win.__TAURI__;
    if (tauri && tauri.core && typeof tauri.core.invoke === 'function') {
      return function (command, payload) { return tauri.core.invoke(command, payload); };
    }
    if (tauri && typeof tauri.invoke === 'function') {
      return function (command, payload) { return tauri.invoke(command, payload); };
    }
    return null;
  }

  function findListen(win) {
    if (!win) return null;
    var tauri = win.__TAURI__;
    if (tauri && tauri.event && typeof tauri.event.listen === 'function') {
      return function (eventName, handler) { return tauri.event.listen(eventName, handler); };
    }
    return null;
  }

  // Transporte del navegador: resuelve el puente de Tauri en cada llamada para no
  // depender del orden de los initialization scripts.
  function resolveTransport(win) {
    var target = win || root;
    return {
      invoke: function (command, payload) {
        var invoke = findInvoke(target);
        if (!invoke) throw new Error('conduit shim: Tauri invoke bridge is not available');
        return invoke(command, payload);
      },
      listen: function (eventName, handler) {
        var listen = findListen(target);
        if (!listen) return null;
        return listen(eventName, handler);
      },
    };
  }

  function warn(message) {
    if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
      console.warn(message);
    }
  }

  // Misma forma que preload.js: callback(payload) y una función de desuscripción
  // síncrona, aunque el listen de Tauri devuelva una promesa.
  function subscribe(transport, eventName, callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('conduit shim: ' + eventName + ' callback must be a function');
    }
    var unlisten = null;
    var disposed = false;
    var pending = null;
    try {
      pending = typeof transport.listen === 'function' ? transport.listen(eventName, function (event) {
        var payload = event && typeof event === 'object' && Object.prototype.hasOwnProperty.call(event, 'payload')
          ? event.payload
          : event;
        callback(payload);
      }) : null;
    } catch (err) {
      warn('conduit shim: could not subscribe to ' + eventName + ': ' + err.message);
      pending = null;
    }
    if (!pending) {
      warn('conduit shim: event bridge unavailable for ' + eventName);
    } else if (typeof pending.then === 'function') {
      pending.then(function (fn) {
        if (typeof fn !== 'function') return;
        if (disposed) {
          try { fn(); } catch (_) {}
        } else {
          unlisten = fn;
        }
      }, function (err) {
        warn('conduit shim: listen(' + eventName + ') failed: ' + (err && err.message ? err.message : err));
      });
    } else if (typeof pending === 'function') {
      unlisten = pending;
    }
    return function unsubscribe() {
      disposed = true;
      var fn = unlisten;
      unlisten = null;
      if (typeof fn === 'function') {
        try { fn(); } catch (_) {}
      }
    };
  }

  function createConduitAPI(transport, channelMap) {
    if (!transport || typeof transport.invoke !== 'function') {
      throw new TypeError('conduit shim: transport.invoke must be a function');
    }
    var data = channelMap || loadChannels();
    var invoke = transport.invoke;
    var api = {};

    Object.keys(data.methods || {}).forEach(function (name) {
      var entry = data.methods[name];
      api[name] = function () {
        var args = normalizeArgs(arguments, entry.arity);
        try {
          return invoke('conduit', { channel: entry.channel, args: args });
        } catch (err) {
          return Promise.reject(err);
        }
      };
    });

    Object.keys(data.events || {}).forEach(function (name) {
      var eventName = data.events[name];
      api[name] = function (callback) {
        return subscribe(transport, eventName, callback);
      };
    });

    Object.keys(data.nonIpcMethods || {}).forEach(function (name) {
      if (name === 'getPathForFile') {
        // T4c: límite documentado en channels.json. Tauri no expone
        // `webUtils.getPathForFile`: un `File` del DOM nunca revela su path,
        // así que se devuelve '' (sin lanzar ni inventar un canal IPC) para que
        // `resolveFilePath` (gui/src/app.js:2193-2206) caiga a
        // `addFileWithoutPath` → `saveTempAttachment` y el renderer siga
        // funcionando. Los paths reales vienen de `conduit:pickFiles`.
        api[name] = function () {
          return '';
        };
        return;
      }
      api[name] = function () {
        throw new Error('unimplemented_method: ' + name + ' (Electron-only, no IPC channel in preload.js)');
      };
    });

    return Object.freeze(api);
  }

  // Instala `window.conduitAPI` en la ventana/global indicada.
  function installConduitAPI(win) {
    var target = win || root;
    var data = target && target.__CONDUIT_SHIM_CHANNELS__ ? target.__CONDUIT_SHIM_CHANNELS__ : loadChannels();
    var api = createConduitAPI(resolveTransport(target), data);
    target.conduitAPI = api;
    return api;
  }

  if (hasModule) {
    module.exports = {
      createConduitAPI: createConduitAPI,
      installConduitAPI: installConduitAPI,
      resolveTransport: resolveTransport,
      loadChannels: loadChannels,
      encodeBinaryValue: encodeBinaryValue,
      CHANNELS: require('./channels.json'),
    };
  } else if (root) {
    // Contexto de webview: el mapa se inyecta antes que este archivo.
    if (!root.__CONDUIT_SHIM_CHANNELS__) {
      throw new Error('conduit shim: channel map must be injected before conduit-shim.js');
    }
    installConduitAPI(root);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
