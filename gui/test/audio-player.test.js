const { createHarness, createChecker } = require('./dom-harness');

(async () => {
  const { check, finish } = createChecker();

  const conversations = [
    { id: 'conv-1', title: 'Ana', is_group: false, last_message_at_unix: 1000 }
  ];

  const messages = {
    'conv-1': [
      {
        id: 'm-aud-1',
        conversation_id: 'conv-1',
        sender_type: 'CONTACT',
        sender_name: 'Ana',
        body: '',
        sent_at_unix: 1700000100,
        attachments: [
          {
            id: 'att-aud-1',
            file_name: 'voice_note.ogg',
            mime_type: 'audio/ogg',
            download_status: 'cached',
            local_path: '/tmp/voice_note.ogg'
          }
        ]
      }
    ]
  };

  const app = createHarness({ conversations, messages });
  await app.start();
  await app.selectConversation('conv-1');
  await new Promise(r => setTimeout(r, 20));

  const feedHtml = app.el.messagesContainer.children.map(c => c.innerHTML).join('\n');

  check('renderiza tarjeta media-audio-card personalizada', feedHtml.includes('media-audio-card'));
  check('no usa controles nativos <audio controls>', !feedHtml.includes('<audio controls'));
  check('incluye botón play/pausa, pista de progreso y selector de velocidad',
    feedHtml.includes('audio-play-btn') &&
    feedHtml.includes('audio-waveform-track') &&
    feedHtml.includes('audio-speed-btn') &&
    feedHtml.includes('1x')
  );
  check('muestra duración inicial formateada 0:00', feedHtml.includes('0:00'));

  const longWaveform = Array.from({ length: 64 }, (_, i) => (i % 2 === 0 ? 20 : 80));
  const audio64Html = app.sandbox.renderAudioPlayerHTML(
    { id: 'att-64', duration_seconds: 12, waveform: longWaveform, is_voice: true },
    'local-media://%2Ftmp%2Fvoice.ogg',
    'audio/ogg; codecs=opus',
    'voice.ogg'
  );
  const barCount = (audio64Html.match(/class="audio-wave-bar"/g) || []).length;
  check('re-muestrea waveforms largos (64) para no desbordar la tarjeta', barCount === 32, `bars=${barCount}`);
  check('quita parámetros de códec en <source type> para WebKitGTK/GStreamer', audio64Html.includes('type="audio/ogg"') && !audio64Html.includes('codecs=opus'));

  // Si play() falla, no debe quedar el ícono en pausa.
  const icon = { className: 'fa-solid fa-play' };
  const fakeAudio = {
    paused: true,
    play: () => Promise.reject(new Error('not supported')),
    pause: () => {},
  };
  const fakeBtn = {
    closest: () => ({ querySelector: (sel) => (sel === '.audio-native-el' ? fakeAudio : null) }),
    querySelector: () => icon,
  };
  await app.sandbox.toggleAudioPlay(fakeBtn);
  await new Promise(r => setTimeout(r, 10));
  check('mantiene icono play cuando audio.play() rechaza', icon.className === 'fa-solid fa-play', icon.className);

  // Hidrata <source src="local-media://..."> a blob: vía fetch y reutiliza cache LRU.
  const fetchedUrls = [];
  let createdBlobCount = 0;
  const origFetch = app.sandbox.fetch;
  const origURL = app.sandbox.URL;
  const origBlob = app.sandbox.Blob;
  app.sandbox.fetch = async (url) => {
    fetchedUrls.push(url);
    return {
      ok: true,
      status: 200,
      blob: async () => ({ type: 'audio/ogg', size: 16 }),
    };
  };
  app.sandbox.Blob = function (parts, opts) {
    return { parts, type: (opts && opts.type) || '' };
  };
  app.sandbox.URL = {
    createObjectURL: () => `blob:conduit-test-${++createdBlobCount}`,
    revokeObjectURL: () => {},
  };

  const makeHydratableAudio = (src) => {
    const sourceEl = {
      getAttribute: (attr) => (attr === 'src' ? src : attr === 'type' ? 'audio/ogg' : ''),
    };
    const audioObj = {
      paused: true,
      src: '',
      innerHTML: '<source>',
      dataset: {},
      loaded: false,
      playedWith: [],
      getAttribute: () => '',
      querySelector: (sel) => (sel === 'source' ? sourceEl : null),
      load() { this.loaded = true; },
      play() { this.playedWith.push(this.src); return Promise.resolve(); },
      pause() {},
    };
    return audioObj;
  };

  const hydrateIcon1 = { className: 'fa-solid fa-play' };
  const audio1 = makeHydratableAudio('local-media://%2Ftmp%2Fvoice%201.ogg');
  const btn1 = {
    closest: () => ({ querySelector: (sel) => (sel === '.audio-native-el' ? audio1 : null) }),
    querySelector: () => hydrateIcon1,
  };
  await app.sandbox.toggleAudioPlay(btn1);
  check(
    'hidrata audio local-media:// a blob: URL vía fetch antes de reproducir',
    fetchedUrls.length === 1 &&
      fetchedUrls[0] === 'local-media://localhost/tmp/voice%201.ogg' &&
      audio1.src === 'blob:conduit-test-1' &&
      audio1.loaded === true &&
      audio1.playedWith[0] === 'blob:conduit-test-1' &&
      hydrateIcon1.className === 'fa-solid fa-pause',
    JSON.stringify({ fetchedUrls, src: audio1.src, loaded: audio1.loaded, playedWith: audio1.playedWith, icon: hydrateIcon1.className })
  );

  const hydrateIcon2 = { className: 'fa-solid fa-play' };
  const audio2 = makeHydratableAudio('local-media://localhost/tmp/voice%201.ogg');
  const btn2 = {
    closest: () => ({ querySelector: (sel) => (sel === '.audio-native-el' ? audio2 : null) }),
    querySelector: () => hydrateIcon2,
  };
  await app.sandbox.toggleAudioPlay(btn2);
  check(
    'reutiliza el blob: URL cacheado en una segunda reproducción',
    fetchedUrls.length === 1 &&
      createdBlobCount === 1 &&
      audio2.src === 'blob:conduit-test-1',
    JSON.stringify({ fetchedUrls: fetchedUrls.length, createdBlobCount, src: audio2.src })
  );

  app.sandbox.fetch = origFetch;
  app.sandbox.URL = origURL;
  app.sandbox.Blob = origBlob;

  // Normaliza audio/x-flac -> audio/flac para compatibilidad con WebKitGTK/GStreamer.
  const flacHtml = app.sandbox.renderAudioPlayerHTML(
    { id: 'att-flac', duration_seconds: 271, is_voice: false },
    'local-media://%2Ftmp%2Fsong.flac',
    'audio/x-flac',
    'song.flac'
  );
  check(
    'normaliza audio/x-flac a audio/flac en <source type>',
    flacHtml.includes('type="audio/flac"') && !flacHtml.includes('audio/x-flac'),
    flacHtml
  );

  // Cuando __CONDUIT_MEDIA_BASE_URL__ está definido, usa el servidor HTTP loopback.
  const origBase = app.sandbox.window.__CONDUIT_MEDIA_BASE_URL__;
  app.sandbox.window.__CONDUIT_MEDIA_BASE_URL__ = 'http://127.0.0.1:43210/deadbeef';
  const loopbackUrl = app.sandbox.resolvePlayableLocalMediaUrl('local-media://%2Fhome%2Fuser%2FMy%20Song.flac');
  check(
    'resolvePlayableLocalMediaUrl reescribe local-media:// al servidor loopback',
    loopbackUrl === 'http://127.0.0.1:43210/deadbeef/media/home/user/My%20Song.flac',
    loopbackUrl
  );
  const flacLoopbackHtml = app.sandbox.renderAudioPlayerHTML(
    { id: 'att-flac-2', duration_seconds: 271, is_voice: false },
    'local-media://%2Ftmp%2Fsong.flac',
    'audio/x-flac',
    'song.flac'
  );
  check(
    'renderAudioPlayerHTML apunta al servidor loopback cuando está disponible',
    flacLoopbackHtml.includes('src="http://127.0.0.1:43210/deadbeef/media/tmp/song.flac"'),
    flacLoopbackHtml
  );
  app.sandbox.window.__CONDUIT_MEDIA_BASE_URL__ = origBase;

  finish();
})();
