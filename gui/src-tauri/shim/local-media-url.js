// Reescritura shell-side de las URLs `local-media://` (T4, gap (a)).
//
// El renderer (`gui/src/app.js:2165,5742-5745,5778`) emite
// `local-media://<encodeURIComponent(absPath)>`. Esa forma la entiende Electron,
// pero `http::Uri` —el parser con el que wry construye el `Request` del protocolo—
// exige una authority no vacía y rechaza `%2F` en ella, así que el handler
// `local-media://` nunca la ve. En vez de tocar el renderer, este script
// reescribe la URL a `local-media://localhost/<path percent-encoded>`, la forma
// que `local_media_url_to_path` ya acepta:
//
//   local-media://%2Fhome%2FUser%2FPhoto.PNG
//     → local-media://localhost/home/User/Photo.PNG
//
// El path se percent-encodea por segmento (sin dejar `/` ni `"'()!*` crudos) y
// NO se normaliza a minúsculas: solo el host `localhost` es minúscula; el path
// conserva mayúsculas tal como las emitió el renderer.
//
// Se inyecta como initialization script (lo concatena `src/dispatcher.rs`) y
// también se puede requerir desde Node para los tests.
(function (root) {
  'use strict';

  var hasModule = typeof module === 'object' && module !== null && typeof module.exports === 'object';
  var INSTALLED_MARK = '__conduitLocalMediaRewrite';
  var PREFIX = 'local-media://';
  var URL_ATTRIBUTES = { src: true, href: true, poster: true, data: true };
  var URL_PATTERN = /local-media:\/\/[^\s"'<>]+/gi;

  // encodeURIComponent deja `!'()*` crudos; se escapan para que la URL reescrita
  // nunca corte un atributo HTML ni una string JS entre comillas.
  function encodeSegment(segment) {
    return encodeURIComponent(segment).replace(/[!'()*]/g, function (ch) {
      return '%' + ch.charCodeAt(0).toString(16).toUpperCase();
    });
  }

  function rewriteLocalMediaUrl(url) {
    if (typeof url !== 'string') return url;
    if (url.slice(0, PREFIX.length).toLowerCase() !== PREFIX) return url;
    var rest = url.slice(PREFIX.length);
    if (!rest) return url;
    var restLower = rest.toLowerCase();
    if (rest === 'localhost' || restLower.indexOf('localhost/') === 0) return url;

    var decoded;
    try {
      decoded = decodeURIComponent(rest);
    } catch (_) {
      return url;
    }
    if (!decoded) return url;

    var segments = decoded.split('/').map(encodeSegment);
    var encodedPath = segments.join('/');
    if (encodedPath.charAt(0) !== '/') encodedPath = '/' + encodedPath;
    return PREFIX + 'localhost' + encodedPath;
  }

  function rewriteLocalMediaText(text) {
    if (typeof text !== 'string' || text.indexOf('://') === -1) return text;
    return text.replace(URL_PATTERN, function (match) {
      return rewriteLocalMediaUrl(match);
    });
  }

  function patchAccessor(proto, property, mapValue) {
    if (!proto) return false;
    var descriptor = Object.getOwnPropertyDescriptor(proto, property);
    if (!descriptor || typeof descriptor.set !== 'function') return false;
    if (!descriptor.configurable) return false;
    Object.defineProperty(proto, property, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set: function (value) {
        descriptor.set.call(this, mapValue(value));
      },
    });
    return true;
  }

  function patchMethod(proto, name, wrap) {
    if (!proto || typeof proto[name] !== 'function') return false;
    var original = proto[name];
    proto[name] = wrap(original);
    return true;
  }

  // Instala la reescritura en las superficies del DOM por donde el renderer
  // asigna URLs: `innerHTML` (atributos `src="…"` y strings de `onclick`),
  // setters `src`/`poster`, `setAttribute` e `insertAdjacentHTML`.
  function installLocalMediaRewrite(win) {
    var target = win || root;
    if (!target || target[INSTALLED_MARK]) return false;

    var patched = false;
    var ElementCtor = target.Element;
    var elementProto = ElementCtor && ElementCtor.prototype;
    if (elementProto) {
      patched = patchAccessor(elementProto, 'innerHTML', rewriteLocalMediaText) || patched;
      patched =
        patchMethod(elementProto, 'setAttribute', function (original) {
          return function (name, value) {
            if (URL_ATTRIBUTES[String(name).toLowerCase()]) {
              return original.call(this, name, rewriteLocalMediaUrl(value));
            }
            return original.call(this, name, value);
          };
        }) || patched;
      patched =
        patchMethod(elementProto, 'insertAdjacentHTML', function (original) {
          return function (position, html) {
            return original.call(this, position, rewriteLocalMediaText(html));
          };
        }) || patched;
    }

    var ShadowRootCtor = target.ShadowRoot;
    if (ShadowRootCtor && ShadowRootCtor.prototype) {
      patched = patchAccessor(ShadowRootCtor.prototype, 'innerHTML', rewriteLocalMediaText) || patched;
    }

    if (target.HTMLImageElement && target.HTMLImageElement.prototype) {
      patched = patchAccessor(target.HTMLImageElement.prototype, 'src', rewriteLocalMediaUrl) || patched;
    }
    if (target.HTMLMediaElement && target.HTMLMediaElement.prototype) {
      patched = patchAccessor(target.HTMLMediaElement.prototype, 'src', rewriteLocalMediaUrl) || patched;
    }
    if (target.HTMLSourceElement && target.HTMLSourceElement.prototype) {
      patched = patchAccessor(target.HTMLSourceElement.prototype, 'src', rewriteLocalMediaUrl) || patched;
    }
    if (target.HTMLVideoElement && target.HTMLVideoElement.prototype) {
      patched = patchAccessor(target.HTMLVideoElement.prototype, 'poster', rewriteLocalMediaUrl) || patched;
    }

    if (patched) target[INSTALLED_MARK] = true;
    return patched;
  }

  if (hasModule) {
    module.exports = {
      rewriteLocalMediaUrl: rewriteLocalMediaUrl,
      rewriteLocalMediaText: rewriteLocalMediaText,
      installLocalMediaRewrite: installLocalMediaRewrite,
    };
  } else if (root) {
    installLocalMediaRewrite(root);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
