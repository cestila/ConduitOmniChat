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

  // Los args viajan como array JSON posicional: se rellenan hasta la aridad
  // declarada con null (JSON no tiene undefined), igual que el IPC posicional de
  // Electron cuando el llamador omite argumentos finales.
  function normalizeArgs(argsLike, arity) {
    var declared = typeof arity === 'number' && arity >= 0 ? arity : 0;
    var length = Math.max(declared, argsLike.length);
    var out = [];
    for (var i = 0; i < length; i++) {
      var value = argsLike[i];
      out.push(value === undefined ? null : value);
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
