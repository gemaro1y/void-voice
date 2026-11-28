'use strict';

/* ═══════════════════════════════ утилиты ═══════════════════════════════ */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const socket = io();

const CLIENT_ID =
  sessionStorage.getItem('void.cid') ||
  (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now());
sessionStorage.setItem('void.cid', CLIENT_ID);

const AVATAR_GRADIENTS = [
  ['#e8b4a0', '#c97b63'],
  ['#a8c3b0', '#6f9a82'],
  ['#d9c39a', '#b99a63'],
  ['#a9b8d4', '#7d8fb3'],
  ['#d6b0c4', '#b07f9b'],
  ['#c9c2b6', '#9c9488'],
  ['#b7c9c2', '#82998f'],
  ['#d8b8a0', '#a98363'],
];

function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function avatarGradient(name) {
  let h = 0;
  const str = String(name || '?');
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  const [a, b] = AVATAR_GRADIENTS[h % AVATAR_GRADIENTS.length];
  return `linear-gradient(140deg, ${a}, ${b})`;
}

function normalizeRoom(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 32);
}

function randomRoom() {
  return Math.random().toString(36).slice(2, 8);
}

const pad = (n) => String(n).padStart(2, '0');
const clock = (ts) => {
  const d = new Date(ts || Date.now());
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function setIcon(el, href) {
  const use = el && el.querySelector('use');
  if (use) use.setAttribute('href', href);
}

const DEFAULT_SETTINGS = {
  inputDeviceId: '',
  cameraId: '',
  outputDeviceId: '',
  noiseSuppression: true,
  ptt: false,
  pttKey: 'KeyV',
  sfx: true,
  theme: 'loft',
};

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(localStorage.getItem('void.settings') || '{}') || {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem('void.settings', JSON.stringify(S.settings));
  } catch {
    /* ignore */
  }
}

/* ═══════════════════════════════ состояние ═══════════════════════════════ */
const S = {
  phase: 'lobby', // lobby | joining | room
  selfId: null,
  name: '',
  room: '',
  peers: new Map(),
  rejoinNeeded: false,

  micStream: null,
  micTrack: null,
  camStream: null,
  screenStream: null,
  videoTrack: null,
  videoSource: 'none', // none | cam | screen
  localStream: null,
  localTile: null,
  localMember: null,

  muted: false,
  deafened: false,
  mutedBeforeDeafen: false,
  speaking: false,
  pttHeld: false,
  settings: loadSettings(),

  audioCtx: null,
  micSource: null,
  analyser: null,
  levelData: null,

  chatOpen: false,
  unread: 0,
  pttListening: false,
  rejoining: false,

  spotlight: null, // { id: 'local' | peerId, manual: boolean }
  typing: new Map(), // peerId -> { name, until }
  seenMsgs: new Set(),
  lastGroup: null,
};

let RTC_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
    {
      urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turns:openrelay.metered.ca:443'],
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
  ],
  iceCandidatePoolSize: 4,
  bundlePolicy: 'max-bundle',
};

/* TURN/STUN приходят с сервера: задаётся через env TURN_URLS / TURN_USERNAME / TURN_CREDENTIAL */
const rtcConfigReady = (async () => {
  try {
    const res = await fetch('/api/rtc');
    if (!res.ok) return;
    const cfg = await res.json();
    if (cfg && Array.isArray(cfg.iceServers) && cfg.iceServers.length) {
      RTC_CONFIG.iceServers = cfg.iceServers;
    }
  } catch {
    /* нет ответа — останутся дефолтные ICE */
  }
})();

const audioSink = document.createElement('div');
audioSink.style.display = 'none';
document.body.appendChild(audioSink);

/* ═══════════════════════════════ вход ═══════════════════════════════ */
function initLobby() {
  const params = new URLSearchParams(location.search);
  const roomFromUrl = normalizeRoom(params.get('room'));

  $('#join-name').value = localStorage.getItem('void.name') || '';
  $('#join-room').value = roomFromUrl || normalizeRoom(localStorage.getItem('void.room')) || randomRoom();
  updateInvitePreview();

  $('#join-room').addEventListener('input', (e) => {
    e.target.value = normalizeRoom(e.target.value);
    updateInvitePreview();
  });

  $('#gen-room').addEventListener('click', () => {
    $('#join-room').value = randomRoom();
    updateInvitePreview();
  });

  $('#join-btn').addEventListener('click', startJoin);
  $('#join-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') startJoin();
  });
  $('#join-room').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') startJoin();
  });

  if (!localStorage.getItem('void.name')) setTimeout(() => $('#join-name').focus(), 350);
}

function updateInvitePreview() {
  const room = normalizeRoom($('#join-room').value) || 'room';
  $('#invite-preview').textContent = `${location.origin}/?room=${room}`;
}

async function startJoin() {
  if (S.phase !== 'lobby') return;
  const btn = $('#join-btn');
  const errBox = $('#join-error');
  const name = ($('#join-name').value || '').trim().slice(0, 24) || 'Гость';
  const room = normalizeRoom($('#join-room').value) || randomRoom();

  errBox.textContent = '';
  btn.disabled = true;
  const label = $('#join-btn span');
  const oldLabel = label ? label.textContent : '';
  if (label) label.textContent = 'Подключаемся…';

  S.name = name;
  S.room = room;
  await rtcConfigReady;

  try {
    try {
      await ensureMic(S.settings.inputDeviceId);
      S.muted = false;
    } catch (err) {
      console.warn('mic error', err);
      S.muted = true;
      toast('Микрофон недоступен — зайдёшь без звука', 'err');
    }

    localStorage.setItem('void.name', name);
    localStorage.setItem('void.room', room);

    const url = new URL(location.href);
    url.searchParams.set('room', room);
    history.replaceState(null, '', url);

    const err = await joinRoom();
    if (err) {
      errBox.textContent = err;
      if (S.micStream) {
        S.micStream.getTracks().forEach((t) => t.stop());
        S.micStream = null;
        S.micTrack = null;
      }
      S.phase = 'lobby';
      return;
    }

    enterRoomUI();
    startMeter();
  } finally {
    btn.disabled = false;
    if (label) label.textContent = oldLabel || 'Войти в комнату';
  }
}

async function joinRoom() {
  const res = await new Promise((resolve) => {
    socket.timeout(12000).emit(
      'join',
      { room: S.room, name: S.name, state: myState(), clientId: CLIENT_ID },
      (err, data) => resolve(err ? { error: 'Сервер не отвечает. Попробуй ещё раз.' } : data)
    );
  });

  if (!res || res.error) return (res && res.error) || 'Не удалось подключиться';

  S.selfId = res.selfId;
  S.phase = 'room';
  S.rejoinNeeded = false;

  destroyAllPeers();
  for (const p of res.peers || []) addPeer(p.id, p.name, p.state);

  // история чата за текущую сессию комнаты (дедуп по clientId+ts)
  for (const m of res.history || []) {
    const key = `${m.cid || m.id}:${m.ts}`;
    if (S.seenMsgs.has(key)) continue;
    S.seenMsgs.add(key);
    addMessage({
      name: m.name,
      text: m.text,
      ts: m.ts,
      mine: m.id === S.selfId || m.cid === CLIENT_ID,
      system: false,
      silent: true,
    });
  }
  scrollChat(true);

  // кинозал: подключаемся к тому, что уже смотрят
  if (res.media && res.media.url) {
    if (openMediaPlayer(res.media.url)) {
      M.byId = null;
      if (res.media.playing) {
        const elapsed = Math.min(30, Math.max(0, (Date.now() - res.media.updatedAt) / 1000));
        startPlayback(res.media.position + elapsed, Date.now());
      } else if (res.media.position > 0) {
        seekMedia(res.media.position, true);
      }
    }
  }

  updateCounts();
  return null;
}

async function rejoinRoom() {
  if (S.rejoining) return;
  S.rejoining = true;
  try {
    const err = await joinRoom();
    if (err) {
      toast('Не удалось вернуться в комнату', 'err');
      leaveRoom(true);
    }
  } finally {
    S.rejoining = false;
  }
}

function enterRoomUI() {
  $('#join-screen').classList.add('hidden');
  $('#room-screen').classList.remove('hidden');
  $('#room-title').textContent = S.room;
  $('#stage-room').textContent = S.room;

  S.localStream = new MediaStream();
  if (S.videoTrack) S.localStream.addTrack(S.videoTrack);

  createLocalTile();
  createLocalMember();
  updateCounts();
  updateControls();
  setConn(true);

  addSystemMessage(`Ты вошёл в комнату #${S.room}`);
  setChatOpen(window.matchMedia('(min-width: 981px)').matches, { focus: false });
}

function leaveRoom(reload = true) {
  S.phase = 'lobby';
  socket.emit('leave');
  stopTyping();
  stopAllMedia();
  closeMediaPlayer(false);
  destroyAllPeers();
  setSpotlight(null);
  S.typing.clear();
  renderTyping();
  S.lastGroup = null;
  if (reload) {
    location.assign(`/?room=${encodeURIComponent(S.room || '')}`);
  } else {
    S.localTile?.remove();
    S.localMember?.remove();
    S.localTile = null;
    S.localMember = null;
    $('#grid').innerHTML = '';
    $('#member-list').innerHTML = '';
    $('#room-screen').classList.add('hidden');
    $('#join-screen').classList.remove('hidden');
  }
}

function stopAllMedia() {
  [S.micStream, S.camStream, S.screenStream].forEach((stream) => {
    if (stream) stream.getTracks().forEach((t) => t.stop());
  });
  S.micStream = S.camStream = S.screenStream = null;
  S.micTrack = S.videoTrack = null;
  S.videoSource = 'none';
  S.speaking = false;
}

/* ═══════════════════════════════ микрофон / камера / экран ═══════════════════════════════ */
function effectiveMuted() {
  return S.muted || (S.settings.ptt && !S.pttHeld);
}

function myState() {
  return {
    muted: effectiveMuted(),
    deafened: S.deafened,
    video: S.videoSource === 'cam',
    screen: S.videoSource === 'screen',
    speaking: S.speaking,
  };
}

function broadcastState() {
  if (S.phase !== 'room') return;
  socket.emit('state', myState());
}

async function ensureMic(deviceId) {
  const audio = {
    echoCancellation: true,
    noiseSuppression: !!S.settings.noiseSuppression,
    autoGainControl: true,
    channelCount: 1,
  };
  if (deviceId) audio.deviceId = { exact: deviceId };

  const stream = await navigator.mediaDevices.getUserMedia({ audio });
  const track = stream.getAudioTracks()[0];
  if (!track) throw new Error('no audio track');

  // если устройство выдёрнули в момент разговора — пробуем вернуть звук сами
  track.addEventListener('ended', () => {
    if (S.phase !== 'room' || S.micTrack !== track) return;
    toast('Микрофон отключился — пробуем вернуть', 'err');
    ensureMic(S.settings.inputDeviceId).catch(() => {});
  });

  for (const peer of S.peers.values()) {
    if (peer.audioTx) peer.audioTx.sender.replaceTrack(track).catch(() => {});
  }

  if (S.micStream) S.micStream.getTracks().forEach((t) => t.stop());
  S.micStream = stream;
  S.micTrack = track;
  track.enabled = !effectiveMuted();

  setupAnalyser(stream);
  refreshDevices();
  updateControls();
  return track;
}

function setupAnalyser(stream) {
  try {
    if (!S.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      S.audioCtx = new Ctx();
    }
    if (S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
    if (S.micSource) {
      try {
        S.micSource.disconnect();
      } catch {
        /* ignore */
      }
    }
    S.micSource = S.audioCtx.createMediaStreamSource(stream);
    S.analyser = S.audioCtx.createAnalyser();
    S.analyser.fftSize = 1024;
    S.analyser.smoothingTimeConstant = 0.65;
    S.micSource.connect(S.analyser);
    S.levelData = new Uint8Array(S.analyser.fftSize);
  } catch (err) {
    console.warn('analyser error', err);
  }
}

function startMeter() {
  if (!S.analyser) return;
  const loop = () => {
    if (S.phase !== 'room') return;
    if (S.analyser && S.levelData) {
      S.analyser.getByteTimeDomainData(S.levelData);
      let sum = 0;
      for (let i = 0; i < S.levelData.length; i++) {
        const v = (S.levelData[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / S.levelData.length);
      const level = Math.min(1, rms * 5.5);

      const fill = $('#mic-level');
      if (fill) fill.style.width = `${Math.round(level * 100)}%`;

      const speaking = level > 0.07 && !effectiveMuted();
      if (speaking !== S.speaking) {
        S.speaking = speaking;
        updateLocalTile();
        broadcastState();
      }
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

function applyMicState() {
  const on = !effectiveMuted();
  if (S.micStream) S.micStream.getAudioTracks().forEach((t) => (t.enabled = on));
  if (!on && S.speaking) S.speaking = false;
  updateControls();
  updateLocalTile();
  broadcastState();
}

async function toggleMic() {
  if (!S.micStream) {
    try {
      await ensureMic(S.settings.inputDeviceId);
      S.muted = false;
    } catch {
      toast('Нет доступа к микрофону', 'err');
      return;
    }
  } else {
    S.muted = !S.muted;
  }
  if (!S.muted) S.deafened = false;
  applyDeafen();
  applyMicState();
}

function toggleDeafen() {
  if (!S.deafened) {
    S.mutedBeforeDeafen = S.muted;
    S.deafened = true;
    S.muted = true;
  } else {
    S.deafened = false;
    S.muted = !!S.mutedBeforeDeafen;
    S.mutedBeforeDeafen = false;
  }
  applyDeafen();
  applyMicState();
}

function applyDeafen() {
  for (const peer of S.peers.values()) {
    if (peer.audioEl) peer.audioEl.muted = S.deafened || peer.localMuted;
  }
  updateControls();
}

function camConstraints() {
  const video = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
  if (S.settings.cameraId) video.deviceId = { exact: S.settings.cameraId };
  return video;
}

async function toggleCam() {
  if (S.videoSource === 'cam') {
    stopVideo();
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: camConstraints() });
    const track = stream.getVideoTracks()[0];
    await switchVideo(track, 'cam', stream);
  } catch (err) {
    if (err && err.name === 'NotAllowedError') toast('Камера запрещена — разреши доступ в браузере', 'err');
    else if (err && err.name === 'NotFoundError') toast('Камера не найдена', 'err');
    else toast('Не удалось включить камеру', 'err');
  }
}

async function toggleScreen() {
  if (S.videoSource === 'screen') {
    stopVideo();
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    toast('Браузер не поддерживает демонстрацию экрана', 'err');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 } },
      audio: false,
    });
    const track = stream.getVideoTracks()[0];
    track.addEventListener('ended', () => {
      if (S.videoSource === 'screen') stopVideo();
    });
    await switchVideo(track, 'screen', stream);
  } catch (err) {
    if (err && err.name !== 'NotAllowedError') console.warn('screen error', err);
  }
}

async function switchVideo(track, source, stream) {
  const oldCam = S.camStream;
  const oldScreen = S.screenStream;

  S.videoTrack = track;
  S.videoSource = source;
  S.camStream = source === 'cam' ? stream : null;
  S.screenStream = source === 'screen' ? stream : null;

  for (const peer of S.peers.values()) {
    if (peer.videoTx) peer.videoTx.sender.replaceTrack(track).catch(() => {});
  }

  S.localStream.getVideoTracks().forEach((t) => S.localStream.removeTrack(t));
  if (track) S.localStream.addTrack(track);

  if (oldCam && oldCam !== stream) oldCam.getTracks().forEach((t) => t.stop());
  if (oldScreen && oldScreen !== stream) oldScreen.getTracks().forEach((t) => t.stop());

  const localVideo = S.localTile?.querySelector('video');
  if (localVideo) localVideo.play().catch(() => {});

  if (source === 'screen' && (!S.spotlight || !S.spotlight.manual)) setSpotlight('local', false);

  updateLocalTile();
  updateControls();
  broadcastState();
}

function stopVideo() {
  const cam = S.camStream;
  const screen = S.screenStream;

  S.videoTrack = null;
  S.videoSource = 'none';
  S.camStream = null;
  S.screenStream = null;

  for (const peer of S.peers.values()) {
    if (peer.videoTx) peer.videoTx.sender.replaceTrack(null).catch(() => {});
  }
  S.localStream.getVideoTracks().forEach((t) => S.localStream.removeTrack(t));
  if (cam) cam.getTracks().forEach((t) => t.stop());
  if (screen) screen.getTracks().forEach((t) => t.stop());

  if (S.spotlight && S.spotlight.id === 'local' && !S.spotlight.manual) setSpotlight(null);

  updateLocalTile();
  updateControls();
  broadcastState();
}

/* ═══════════════════════════════ звуки интерфейса ═══════════════════════════════ */
const SFX = {
  tone(freq, dur, { type = 'sine', gain = 0.05, delay = 0 } = {}) {
    if (S.settings.sfx === false) return;
    const ctx = this.ctx();
    if (!ctx) return;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(gain, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  },
  ctx() {
    try {
      if (!S.audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        S.audioCtx = new Ctx();
      }
      if (S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
      return S.audioCtx;
    } catch {
      return null;
    }
  },
  join() {
    this.tone(587.33, 0.14);
    this.tone(880, 0.18, { delay: 0.09 });
  },
  leave() {
    this.tone(493.88, 0.14);
    this.tone(329.63, 0.2, { delay: 0.09 });
  },
  msg() {
    this.tone(880, 0.09, { gain: 0.035 });
  },
  react() {
    this.tone(1046.5, 0.08, { type: 'triangle', gain: 0.04 });
  },
};

/* ═══════════════════════════════ тема ═══════════════════════════════ */
function applyTheme(name) {
  const t = ['night', 'aurora'].includes(name) ? name : 'loft';
  S.settings.theme = t;
  if (t === 'loft') document.body.removeAttribute('data-theme');
  else document.body.dataset.theme = t;
  $$('.theme-chip').forEach((chip) => chip.classList.toggle('active', chip.dataset.theme === t));
}

/* ═══════════════════════════════ WebRTC ═══════════════════════════════ */
const pendingSignals = new Map();

function queueSignal(from, data) {
  const list = pendingSignals.get(from) || [];
  if (list.length < 40) list.push(data);
  pendingSignals.set(from, list);
}

function flushSignals(id) {
  const list = pendingSignals.get(id);
  if (!list) return;
  pendingSignals.delete(id);
  for (const data of list) handleSignal({ ...data, from: id });
}

function sendSignal(to, payload) {
  socket.emit('signal', { to, ...payload });
}

function addPeer(id, name, state) {
  if (!id || id === S.selfId || S.peers.has(id)) return S.peers.get(id);

  const peer = {
    id,
    name: name || 'Гость',
    state: {
      muted: !!(state && state.muted),
      deafened: !!(state && state.deafened),
      video: !!(state && state.video),
      screen: !!(state && state.screen),
      speaking: !!(state && state.speaking),
    },
    pc: null,
    audioTx: null,
    videoTx: null,
    stream: new MediaStream(),
    audioEl: null,
    tile: null,
    memberEl: null,
    volume: 1,
    localMuted: false,
    makingOffer: false,
    ignoreOffer: false,
    settingAnswer: false,
    connState: 'new',
    iceTimer: null,
    rebuildTimer: null,
    rebuilding: false,
  };

  S.peers.set(id, peer);
  createTile(peer);
  createMember(peer);
  createPeerConnection(peer);
  flushSignals(id);
  updateCounts();
  return peer;
}

function createPeerConnection(peer) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  peer.pc = pc;
  peer.makingOffer = false;
  peer.ignoreOffer = false;
  peer.settingAnswer = false;

  peer.audioTx = pc.addTransceiver('audio', { direction: 'sendrecv' });
  peer.videoTx = pc.addTransceiver('video', { direction: 'sendrecv' });

  if (S.micTrack) peer.audioTx.sender.replaceTrack(S.micTrack).catch(() => {});
  if (S.videoTrack) peer.videoTx.sender.replaceTrack(S.videoTrack).catch(() => {});

  pc.onnegotiationneeded = async () => {
    try {
      peer.makingOffer = true;
      await pc.setLocalDescription();
      sendSignal(peer.id, { description: pc.localDescription });
    } catch (err) {
      console.warn('negotiation error', err);
    } finally {
      peer.makingOffer = false;
    }
  };

  pc.onicecandidate = ({ candidate }) => {
    if (candidate) sendSignal(peer.id, { candidate });
  };

  pc.ontrack = ({ track }) => {
    for (const old of peer.stream.getTracks()) {
      if (old.kind === track.kind && old !== track) peer.stream.removeTrack(old);
    }
    if (!peer.stream.getTracks().includes(track)) peer.stream.addTrack(track);
    attachPeerMedia(peer);
    track.onunmute = () => attachPeerMedia(peer);
    track.onmute = () => attachPeerMedia(peer);
  };

  /* ── watchdog связи: чиним «никого не слышно» ──
     Состояние обновляет индикатор на плитке, а failed/disconnected
     сначала лечатся restartIce, потом полной пересборкой PC. */
  pc.onconnectionstatechange = () => {
    updatePeerConn(peer, pc.connectionState);
    if (pc.connectionState === 'failed') schedulePeerRebuild(peer);
    else if (pc.connectionState === 'connected') {
      clearPeerRecovery(peer);
      attachPeerMedia(peer);
      peer.audioEl?.play().catch(() => {});
    }
  };

  pc.oniceconnectionstatechange = () => {
    const st = pc.iceConnectionState;
    if (st === 'disconnected') scheduleIceRevive(peer);
    else if (st === 'failed') schedulePeerRebuild(peer);
    else if (st === 'connected' || st === 'completed') clearPeerRecovery(peer);
  };
}

function updatePeerConn(peer, state) {
  peer.connState = state;
  if (peer.tile) peer.tile.classList.toggle('conn-bad', state !== 'connected');
  updateVoiceStatus();
}

function scheduleIceRevive(peer) {
  if (peer.rebuilding || peer.iceTimer) return;
  peer.iceTimer = setTimeout(() => {
    peer.iceTimer = null;
    if (!peer.pc || peer.rebuilding) return;
    if (peer.pc.iceConnectionState !== 'disconnected') return;
    console.warn('ice disconnected, restarting for', peer.id);
    try {
      peer.pc.restartIce();
    } catch {
      /* ignore */
    }
    // если через 7 секунд связи всё ещё нет — пересобираем соединение целиком
    peer.iceTimer = setTimeout(() => {
      peer.iceTimer = null;
      if (!peer.pc || peer.rebuilding) return;
      if (['disconnected', 'failed'].includes(peer.pc.iceConnectionState)) rebuildPeer(peer);
    }, 7000);
  }, 2500);
}

function schedulePeerRebuild(peer) {
  if (peer.rebuilding) return;
  clearTimeout(peer.rebuildTimer);
  peer.rebuildTimer = setTimeout(() => rebuildPeer(peer), 1800);
}

function clearPeerRecovery(peer) {
  clearTimeout(peer.iceTimer);
  clearTimeout(peer.rebuildTimer);
  peer.iceTimer = null;
  peer.rebuildTimer = null;
}

function rebuildPeer(peer) {
  if (!S.peers.has(peer.id) || peer.rebuilding) return;
  peer.rebuilding = true;
  clearPeerRecovery(peer);
  console.warn('rebuilding peer connection', peer.id);
  try {
    peer.pc?.close();
  } catch {
    /* ignore */
  }
  peer.pc = null;
  setTimeout(() => {
    peer.rebuilding = false;
    if (!S.peers.has(peer.id)) return;
    createPeerConnection(peer);
    flushSignals(peer.id);
    updatePeerConn(peer, 'connecting');
  }, 400);
}

function attachPeerMedia(peer) {
  if (!peer.tile) return;
  const video = peer.tile.querySelector('video');
  if (video && video.srcObject !== peer.stream) {
    video.srcObject = peer.stream;
    video.play().catch(() => {});
  }
  if (peer.audioEl && peer.audioEl.srcObject !== peer.stream) {
    peer.audioEl.srcObject = peer.stream;
    peer.audioEl.play().catch(() => {});
  }
}

async function handleSignal({ from, description, candidate }) {
  const peer = S.peers.get(from);
  if (!peer || !peer.pc) {
    queueSignal(from, { description, candidate });
    return;
  }
  const pc = peer.pc;

  try {
    if (description) {
      const polite = String(S.selfId) > String(from);
      const readyForOffer =
        !peer.makingOffer && (pc.signalingState === 'stable' || peer.settingAnswer);
      const offerCollision = description.type === 'offer' && !readyForOffer;

      peer.ignoreOffer = !polite && offerCollision;
      if (peer.ignoreOffer) return;

      peer.settingAnswer = description.type === 'answer';
      await pc.setRemoteDescription(description);
      peer.settingAnswer = false;

      if (description.type === 'offer') {
        await pc.setLocalDescription();
        sendSignal(from, { description: pc.localDescription });
      }
    } else if (candidate) {
      try {
        await pc.addIceCandidate(candidate);
      } catch (err) {
        if (!peer.ignoreOffer) console.warn('ice candidate error', err);
      }
    }
  } catch (err) {
    console.warn('signal error', err);
  }
}

function removePeer(id) {
  const peer = S.peers.get(id);
  if (!peer) return;
  if (S.spotlight && S.spotlight.id === id) setSpotlight(null);
  S.typing.delete(id);
  renderTyping();
  clearPeerRecovery(peer);
  try {
    peer.pc?.close();
  } catch {
    /* ignore */
  }
  if (peer.audioEl) {
    peer.audioEl.pause();
    peer.audioEl.srcObject = null;
    peer.audioEl.remove();
  }
  peer.tile?.remove();
  peer.memberEl?.remove();
  pendingSignals.delete(id);
  S.peers.delete(id);
  updateCounts();
}

function destroyAllPeers() {
  for (const id of [...S.peers.keys()]) removePeer(id);
  pendingSignals.clear();
}

/* ═══════════════════════════════ кинозал ═══════════════════════════════ */
const M = {
  active: false,
  type: null, // 'yt' | 'file'
  el: null, // <video> для прямых ссылок
  iframe: null,
  playing: false,
  position: 0,
  duration: 0,
  estBase: 0,
  estAt: 0,
  ytState: null,
  byId: null, // кто сейчас «ведёт» просмотр
  dragging: false,
  tapTimer: null,
  uiTimer: null,
};

const YT_STATE_PLAYING = 1;

const fmtTime = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
};

function parseMedia(raw) {
  const t = String(raw || '').trim();
  if (!/^https?:\/\//i.test(t)) return null;
  let u;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www|m)\./, '');
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1);
    if (/^[\w-]{6,}$/.test(id)) return { type: 'yt', id };
  }
  if (host.endsWith('youtube.com')) {
    if (u.pathname === '/watch') {
      const id = u.searchParams.get('v');
      if (id && /^[\w-]{6,}$/.test(id)) return { type: 'yt', id };
    }
    const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{6,})/);
    if (m) return { type: 'yt', id: m[1] };
  }
  if (/\.(mp4|webm|ogg|ogv)(\?|#|$)/i.test(u.pathname + u.search)) return { type: 'file', url: u.href };
  return null;
}

function stageWindow() {
  return document.querySelector('.stage-window');
}

function openMediaCard() {
  $('#media-card').classList.remove('hidden');
  $('#media-empty').classList.remove('hidden');
  $('#media-player').classList.add('hidden');
  $('#media-error').textContent = '';
  stageWindow()?.classList.add('watching');
  setTimeout(() => $('#media-url')?.focus(), 120);
}

function hideMediaCard() {
  $('#media-card').classList.add('hidden');
  stageWindow()?.classList.remove('watching');
}

function showTap() {
  $('#media-tap')?.classList.remove('hidden');
}

function hideTap() {
  clearTimeout(M.tapTimer);
  M.tapTimer = null;
  $('#media-tap')?.classList.add('hidden');
}

function checkTap() {
  clearTimeout(M.tapTimer);
  M.tapTimer = setTimeout(() => {
    if (!M.active || !M.playing) return;
    const stuck = M.type === 'yt' ? M.ytState !== YT_STATE_PLAYING : M.el && M.el.paused;
    if (stuck) showTap();
  }, 900);
}

function ytHandshake() {
  try {
    M.iframe?.contentWindow?.postMessage(
      JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }),
      '*'
    );
  } catch {
    /* ignore */
  }
}

function ytCmd(func, args = []) {
  try {
    M.iframe?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args }), '*');
  } catch {
    /* ignore */
  }
}

function openMediaPlayer(url, { position = 0, autoplay = false } = {}) {
  const parsed = parseMedia(url);
  if (!parsed) return false;

  closeMediaPlayer(false);
  M.active = true;
  M.type = parsed.type;
  M.playing = false;
  M.position = 0;
  M.duration = 0;
  M.estBase = 0;
  M.estAt = Date.now();
  M.ytState = null;
  M.dragging = false;

  $('#media-card').classList.remove('hidden');
  $('#media-empty').classList.add('hidden');
  $('#media-player').classList.remove('hidden');
  $('#media-error').textContent = '';
  stageWindow()?.classList.add('watching');

  const stage = $('#media-stage');
  stage.innerHTML = '';

  if (parsed.type === 'yt') {
    const iframe = document.createElement('iframe');
    iframe.className = 'media-frame';
    iframe.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.src =
      `https://www.youtube.com/embed/${encodeURIComponent(parsed.id)}` +
      `?enablejsapi=1&rel=0&modestbranding=1&playsinline=1&autoplay=1` +
      `&origin=${encodeURIComponent(location.origin)}`;
    iframe.addEventListener('load', ytHandshake);
    stage.appendChild(iframe);
    M.iframe = iframe;
    setTimeout(() => {
      if (M.iframe === iframe) ytHandshake();
    }, 1500);
  } else {
    const video = document.createElement('video');
    video.className = 'media-video';
    video.src = parsed.url;
    video.playsInline = true;
    video.preload = 'auto';
    video.addEventListener('loadedmetadata', () => {
      M.duration = video.duration || 0;
      updateMediaUI();
    });
    video.addEventListener('timeupdate', () => {
      if (M.el === video) M.position = video.currentTime;
      updateMediaUI();
    });
    video.addEventListener('play', () => {
      if (M.el === video) {
        M.playing = true;
        hideTap();
        updateMediaUI();
      }
    });
    video.addEventListener('pause', () => {
      if (M.el === video) {
        M.playing = false;
        updateMediaUI();
      }
    });
    stage.appendChild(video);
    M.el = video;
  }

  startMediaUI();
  if (autoplay) startPlayback(position, Date.now());
  else if (position > 0) seekMedia(position, true);
  updateMediaUI();
  return true;
}

function closeMediaPlayer(broadcast = true) {
  stopMediaUITimer();
  hideTap();
  if (M.type === 'file' && M.el) {
    try {
      M.el.pause();
      M.el.removeAttribute('src');
      M.el.load();
    } catch {
      /* ignore */
    }
  }
  if (M.iframe) M.iframe.src = 'about:blank';
  M.active = false;
  M.type = null;
  M.el = null;
  M.iframe = null;
  M.playing = false;
  M.byId = null;
  M.duration = 0;
  M.position = 0;
  const stage = $('#media-stage');
  if (stage) stage.innerHTML = '';
  hideMediaCard();
  if (broadcast && S.phase === 'room') socket.emit('media', { action: 'close' });
}

function mediaPosition() {
  if (!M.active) return 0;
  if (M.type === 'file' && M.el) return M.el.currentTime;
  if (M.type === 'yt') return M.estBase + (M.playing ? (Date.now() - M.estAt) / 1000 : 0);
  return 0;
}

function seekMedia(time, silent = false) {
  const t = Math.max(0, time);
  if (M.type === 'file' && M.el) {
    try {
      M.el.currentTime = t;
    } catch {
      /* метаданные ещё не готовы */
    }
  } else if (M.type === 'yt') {
    ytCmd('seekTo', [t, true]);
  }
  M.estBase = t;
  M.estAt = Date.now();
  M.position = t;
  if (!silent) updateMediaUI();
}

function startPlayback(time, ts) {
  if (!M.active) return;
  const latency = ts ? Math.min(3, Math.max(0, (Date.now() - ts) / 1000)) : 0;
  seekMedia(time + latency, true);
  M.playing = true;
  if (M.type === 'file' && M.el) {
    M.el.play().catch(() => showTap());
  } else if (M.type === 'yt') {
    ytCmd('playVideo');
    checkTap();
  }
  updateMediaUI();
}

function stopPlayback(time) {
  if (!M.active) return;
  seekMedia(time != null ? time : mediaPosition(), true);
  M.playing = false;
  if (M.type === 'file' && M.el) M.el.pause();
  else if (M.type === 'yt') ytCmd('pauseVideo');
  hideTap();
  updateMediaUI();
}

function applyMedia(data) {
  switch (data.action) {
    case 'load':
      if (openMediaPlayer(data.url, { position: 0, autoplay: data.playing !== false })) {
        M.byId = data.from;
      }
      break;
    case 'close':
      closeMediaPlayer(false);
      break;
    case 'play':
      M.byId = data.from;
      startPlayback(data.time, data.ts);
      break;
    case 'pause':
      M.byId = data.from;
      stopPlayback(data.time);
      break;
    case 'seek':
      M.byId = data.from;
      seekMedia(data.time);
      break;
    case 'sync':
      if (M.active && data.from !== S.selfId && M.playing) {
        const target = data.time + (Date.now() - data.ts) / 1000;
        if (Math.abs(mediaPosition() - target) > 1.5) seekMedia(target, true);
      }
      break;
  }
  updateMediaUI();
}

function toggleMediaPlayback() {
  if (!M.active) return;
  M.byId = S.selfId;
  if (M.playing) {
    socket.emit('media', { action: 'pause', time: mediaPosition() });
    stopPlayback(mediaPosition());
  } else {
    const t = mediaPosition();
    socket.emit('media', { action: 'play', time: t });
    startPlayback(t, Date.now());
  }
}

function tryLoadMedia() {
  const input = $('#media-url');
  const err = $('#media-error');
  const url = (input.value || '').trim();
  err.textContent = '';
  if (!url) return;
  if (!parseMedia(url)) {
    err.textContent = 'Пока понимаю только YouTube и прямые ссылки на mp4/webm.';
    return;
  }
  input.value = '';
  if (!openMediaPlayer(url)) return;
  M.byId = S.selfId;
  socket.emit('media', { action: 'load', url });
  if (M.type === 'file') startPlayback(0, Date.now());
  updateMediaUI();
}

function startMediaUI() {
  stopMediaUITimer();
  M.uiTimer = setInterval(updateMediaUI, 500);
}

function stopMediaUITimer() {
  if (M.uiTimer) {
    clearInterval(M.uiTimer);
    M.uiTimer = null;
  }
}

function updateMediaUI() {
  if (!M.active) return;
  const playBtn = $('#media-play');
  if (playBtn) setIcon(playBtn, M.playing ? '#i-pause' : '#i-play');
  const cur = $('#media-cur');
  const dur = $('#media-dur');
  const seek = $('#media-seek');
  if (cur) cur.textContent = fmtTime(mediaPosition());
  if (dur) dur.textContent = fmtTime(M.duration);
  if (seek && !M.dragging && M.duration > 0) {
    seek.value = String(Math.min(1000, Math.round((mediaPosition() / M.duration) * 1000)));
  }
}

/* сообщения от YouTube-iframe (время, состояние) */
window.addEventListener('message', (e) => {
  if (!M.active || M.type !== 'yt' || !M.iframe) return;
  if (e.source !== M.iframe.contentWindow) return;
  if (e.origin !== 'https://www.youtube.com' && e.origin !== 'https://www.youtube-nocookie.com') return;
  let d;
  try {
    d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data;
  } catch {
    return;
  }
  if (!d || d.event !== 'infoDelivery' || !d.info) return;
  const info = d.info;
  if (typeof info.currentTime === 'number') {
    M.estBase = info.currentTime;
    M.estAt = Date.now();
    M.position = info.currentTime;
  }
  const len = Number(info.videoData && info.videoData.lengthSeconds);
  if (len > 0) M.duration = len;
  if (typeof info.playerState === 'number') {
    M.ytState = info.playerState;
    M.playing = info.playerState === YT_STATE_PLAYING;
    if (M.playing) hideTap();
    updateMediaUI();
  }
});

/* ═══════════════════════════════ плитки и участники ═══════════════════════════════ */
function tileById(id) {
  if (id === 'local') return S.localTile;
  return S.peers.get(id)?.tile || null;
}

function setSpotlight(id, manual = true) {
  const grid = $('#grid');
  const clearPrev = () => {
    if (!S.spotlight) return;
    const prev = tileById(S.spotlight.id);
    if (prev) {
      prev.classList.remove('spotlighted');
      const btn = prev.querySelector('.tile-btn');
      if (btn) setIcon(btn, '#i-expand');
    }
  };

  clearPrev();
  if (!id || (!tileById(id) && id !== 'local')) {
    S.spotlight = null;
    if (grid) grid.classList.remove('has-spotlight');
    return;
  }
  const el = tileById(id);
  if (!el) {
    S.spotlight = null;
    if (grid) grid.classList.remove('has-spotlight');
    return;
  }
  S.spotlight = { id, manual };
  el.classList.add('spotlighted');
  const btn = el.querySelector('.tile-btn');
  if (btn) setIcon(btn, '#i-shrink');
  if (grid) grid.classList.add('has-spotlight');
}

function toggleSpotlight(id) {
  const pinned = S.spotlight && S.spotlight.id === id;
  setSpotlight(pinned ? null : id, true);
}

function buildTileActions(tileId, withVolume, peer) {
  const actions = document.createElement('div');
  actions.className = 'tile-actions';

  const expandBtn = document.createElement('button');
  expandBtn.className = 'tile-btn';
  expandBtn.type = 'button';
  expandBtn.title = 'Увеличить';
  expandBtn.innerHTML = '<svg><use href="#i-expand"/></svg>';
  expandBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleSpotlight(tileId);
  });
  actions.append(expandBtn);

  if (withVolume && peer) {
    const vol = document.createElement('input');
    vol.type = 'range';
    vol.min = '0';
    vol.max = '100';
    vol.value = String(Math.round(peer.volume * 100));
    vol.className = 'tile-vol';
    vol.title = 'Громкость';
    vol.addEventListener('input', () => {
      peer.volume = Number(vol.value) / 100;
      if (peer.audioEl) peer.audioEl.volume = peer.volume;
      const mv = peer.memberEl && peer.memberEl.querySelector('.member-vol');
      if (mv) mv.value = vol.value;
    });
    actions.append(vol);
  }
  return actions;
}

function createTile(peer) {
  const el = document.createElement('div');
  el.className = 'tile';
  el.dataset.id = peer.id;

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  video.srcObject = peer.stream;

  const avatar = document.createElement('div');
  avatar.className = 'tile-avatar';
  const av = document.createElement('span');
  av.textContent = initials(peer.name);
  av.style.background = avatarGradient(peer.name);
  avatar.append(av);

  const tag = document.createElement('div');
  tag.className = 'tile-tag';
  tag.innerHTML = '<svg><use href="#i-monitor"/></svg> Экран';

  const conn = document.createElement('div');
  conn.className = 'tile-conn';
  conn.textContent = 'связь…';

  const footer = document.createElement('div');
  footer.className = 'tile-footer';
  const nameEl = document.createElement('span');
  nameEl.className = 'tile-name';
  const mic = document.createElement('span');
  mic.className = 'tile-mic';
  mic.innerHTML =
    '<svg class="ico-on"><use href="#i-mic"/></svg><svg class="ico-off"><use href="#i-mic-off"/></svg>';
  const nameText = document.createElement('span');
  nameText.className = 'tile-name-text';
  nameText.textContent = peer.name;
  nameEl.append(mic, nameText);
  footer.append(nameEl);

  const actions = buildTileActions(peer.id, true, peer);

  el.append(video, avatar, tag, conn, footer, actions);
  $('#grid').appendChild(el);

  peer.tile = el;
  el.addEventListener('dblclick', () => toggleSpotlight(peer.id));
  peer.audioEl = document.createElement('audio');
  peer.audioEl.autoplay = true;
  peer.audioEl.srcObject = peer.stream;
  peer.audioEl.volume = peer.volume;
  peer.audioEl.muted = S.deafened || peer.localMuted;
  audioSink.appendChild(peer.audioEl);
  needsUnlock = true; // до первого клика браузер может молчать — разблокируем по клику
  peer.audioEl.play().catch(() => {});
  video.play().catch(() => {});

  updateTile(peer);
  updatePeerConn(peer, 'new');
}

function updateTile(peer) {
  const el = peer.tile;
  if (!el) return;
  const st = peer.state || {};
  const hasVideo = !!(st.video || st.screen);
  el.classList.toggle('tile-muted', !!st.muted);
  el.classList.toggle('speaking', !!st.speaking && !st.muted);
  el.classList.toggle('video-on', hasVideo);
  el.classList.toggle('screen', !!st.screen);
  el.classList.toggle('mirror', !!st.video && !st.screen);
  updateNowSpeaking();
}

function createLocalTile() {
  const el = document.createElement('div');
  el.className = 'tile local';
  el.dataset.id = 'local';

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  video.srcObject = S.localStream;

  const avatar = document.createElement('div');
  avatar.className = 'tile-avatar';
  const av = document.createElement('span');
  av.textContent = initials(S.name);
  av.style.background = avatarGradient(S.name);
  avatar.append(av);

  const tag = document.createElement('div');
  tag.className = 'tile-tag';
  tag.innerHTML = '<svg><use href="#i-monitor"/></svg> Твой экран';

  const footer = document.createElement('div');
  footer.className = 'tile-footer';
  const nameEl = document.createElement('span');
  nameEl.className = 'tile-name';
  const mic = document.createElement('span');
  mic.className = 'tile-mic';
  mic.innerHTML =
    '<svg class="ico-on"><use href="#i-mic"/></svg><svg class="ico-off"><use href="#i-mic-off"/></svg>';
  const nameText = document.createElement('span');
  nameText.className = 'tile-name-text';
  nameEl.append(mic, nameText);
  footer.append(nameEl);

  const actions = buildTileActions('local', false, null);

  el.append(video, avatar, tag, footer, actions);
  $('#grid').prepend(el);

  S.localTile = el;
  el.addEventListener('dblclick', () => toggleSpotlight('local'));
  video.play().catch(() => {});
  updateLocalTile();
}

function updateLocalTile() {
  const el = S.localTile;
  if (!el) return;
  const muted = effectiveMuted();
  el.classList.toggle('tile-muted', muted);
  el.classList.toggle('speaking', S.speaking && !muted);
  el.classList.toggle('video-on', S.videoSource !== 'none');
  el.classList.toggle('screen', S.videoSource === 'screen');
  el.classList.toggle('mirror', S.videoSource === 'cam');
  const nameEl = el.querySelector('.tile-name-text');
  if (nameEl) nameEl.textContent = `${S.name} (ты)`;
  updateLocalMember();
  updateNowSpeaking();
}

function memberElement(id, name, isSelf) {
  const el = document.createElement('div');
  el.className = 'member';
  el.dataset.id = id;

  const av = document.createElement('div');
  av.className = 'member-avatar';
  av.textContent = initials(name);
  av.style.background = avatarGradient(name);

  const main = document.createElement('div');
  main.className = 'member-main';
  const nm = document.createElement('div');
  nm.className = 'member-name';
  nm.textContent = name;
  if (isSelf) {
    const you = document.createElement('span');
    you.className = 'you';
    you.textContent = 'ты';
    nm.append(you);
  }
  const sub = document.createElement('div');
  sub.className = 'member-sub';
  main.append(nm, sub);

  const icons = document.createElement('div');
  icons.className = 'member-icons';
  icons.innerHTML = `
    <svg class="mi-muted"><use href="#i-mic-off"/></svg>
    <svg class="mi-deaf"><use href="#i-headphones-off"/></svg>
    <svg class="mi-cam"><use href="#i-video"/></svg>
    <svg class="mi-screen"><use href="#i-monitor"/></svg>`;

  el.append(av, main, icons);
  return el;
}

function createMember(peer) {
  const el = memberElement(peer.id, peer.name, false);
  const vol = document.createElement('input');
  vol.type = 'range';
  vol.min = '0';
  vol.max = '100';
  vol.value = String(Math.round(peer.volume * 100));
  vol.className = 'member-vol';
  vol.title = 'Громкость';
  vol.addEventListener('input', () => {
    peer.volume = Number(vol.value) / 100;
    if (peer.audioEl) peer.audioEl.volume = peer.volume;
  });
  el.appendChild(vol);
  peer.memberEl = el;
  $('#member-list').appendChild(el);
  updateMember(peer);
}

function updateMember(peer) {
  const el = peer.memberEl;
  if (!el) return;
  const st = peer.state || {};
  el.classList.toggle('speaking', !!st.speaking && !st.muted);
  el.querySelector('.mi-muted').classList.toggle('show', !!st.muted);
  el.querySelector('.mi-deaf').classList.toggle('show', !!st.deafened);
  el.querySelector('.mi-cam').classList.toggle('show', !!st.video);
  el.querySelector('.mi-screen').classList.toggle('show', !!st.screen);
  const sub = el.querySelector('.member-sub');
  if (sub) sub.textContent = st.screen ? 'Демонстрация экрана' : st.video ? 'Камера включена' : '';
}

function createLocalMember() {
  const el = memberElement('local', S.name, true);
  el.classList.add('local');
  S.localMember = el;
  $('#member-list').prepend(el);
  updateLocalMember();
}

function updateLocalMember() {
  const el = S.localMember;
  if (!el) return;
  const muted = effectiveMuted();
  el.classList.toggle('speaking', S.speaking && !muted);
  el.querySelector('.mi-muted').classList.toggle('show', muted);
  el.querySelector('.mi-deaf').classList.toggle('show', S.deafened);
  el.querySelector('.mi-cam').classList.toggle('show', S.videoSource === 'cam');
  el.querySelector('.mi-screen').classList.toggle('show', S.videoSource === 'screen');
  const sub = el.querySelector('.member-sub');
  if (sub)
    sub.textContent =
      S.videoSource === 'screen' ? 'Демонстрация экрана' : S.videoSource === 'cam' ? 'Камера включена' : '';
}

function updateCounts() {
  const total = S.peers.size + (S.phase === 'room' ? 1 : 0);
  const grid = $('#grid');
  if (grid) grid.dataset.count = String(Math.min(4, Math.max(1, total)));
  const mc = $('#member-count');
  const sp = $('#stage-people');
  if (mc) mc.textContent = String(total);
  if (sp) sp.textContent = String(total);
  updateNowSpeaking();
  updateVoiceStatus();
}

/* честный статус связи: сокет может быть жив, а WebRTC у кого-то — нет */
function updateVoiceStatus() {
  const chip = $('.conn-chip');
  if (!chip || S.phase !== 'room') return;
  const dot = $('#conn-dot');
  const text = $('#conn-text');
  if (!dot || !text) return;

  const bad = [...S.peers.values()].filter((p) => p.connState !== 'connected').length;
  if (S.rejoinNeeded || bad > 0) {
    dot.classList.remove('off');
    dot.classList.add('warn');
    text.textContent = bad > 0 ? `Настраиваем связь (${bad})…` : 'Переподключение…';
  } else {
    dot.classList.remove('off', 'warn');
    text.textContent = 'Подключено';
  }
}

function updateNowSpeaking() {
  const label = $('#now-speaking');
  const eq = $('#speak-eq');
  if (!label || !eq) return;

  const speakers = [];
  if (S.speaking && !effectiveMuted()) speakers.push(S.name);
  for (const peer of S.peers.values()) {
    if (peer.state && peer.state.speaking && !peer.state.muted) speakers.push(peer.name);
  }

  const mid = label.parentElement;
  if (!speakers.length) {
    label.textContent = 'Тишина в эфире';
    if (mid) mid.classList.remove('active');
    eq.classList.remove('on');
    return;
  }

  label.textContent =
    speakers.length === 1
      ? `Говорит ${speakers[0]}`
      : `Говорят: ${speakers.slice(0, 2).join(', ')}${
          speakers.length > 2 ? ` и ещё ${speakers.length - 2}` : ''
        }`;
  if (mid) mid.classList.add('active');
  eq.classList.add('on');
}

/* ═══════════════════════════════ управление ═══════════════════════════════ */
function updateControls() {
  const muted = effectiveMuted();

  const micBtn = $('#btn-mic');
  micBtn.classList.toggle('on', !muted);
  micBtn.classList.toggle('off', muted);
  setIcon(micBtn, muted ? '#i-mic-off' : '#i-mic');
  micBtn.dataset.tip = muted ? 'Включить микрофон' : 'Выключить микрофон';

  const deafBtn = $('#btn-deafen');
  deafBtn.classList.toggle('on', S.deafened);
  setIcon(deafBtn, S.deafened ? '#i-headphones-off' : '#i-headphones');
  deafBtn.dataset.tip = S.deafened ? 'Выключить режим наушников' : 'Наушники (deafen)';

  const camBtn = $('#btn-cam');
  camBtn.classList.toggle('on', S.videoSource === 'cam');
  setIcon(camBtn, S.videoSource === 'cam' ? '#i-video' : '#i-video-off');
  camBtn.dataset.tip = S.videoSource === 'cam' ? 'Выключить камеру' : 'Включить камеру';

  const scrBtn = $('#btn-screen');
  scrBtn.classList.toggle('on', S.videoSource === 'screen');
  setIcon(scrBtn, S.videoSource === 'screen' ? '#i-monitor' : '#i-monitor-off');
  scrBtn.dataset.tip = S.videoSource === 'screen' ? 'Остановить демонстрацию' : 'Демонстрация экрана';
}

function bindControls() {
  $('#btn-mic').addEventListener('click', toggleMic);
  $('#btn-deafen').addEventListener('click', toggleDeafen);
  $('#btn-cam').addEventListener('click', toggleCam);
  $('#btn-screen').addEventListener('click', toggleScreen);
  $('#btn-settings').addEventListener('click', openSettings);
  $('#btn-leave').addEventListener('click', () => leaveRoom(true));

  $('#copy-invite').addEventListener('click', copyInvite);
  $('#copy-invite-2').addEventListener('click', copyInvite);

  $('#chat-toggle').addEventListener('click', () => {
    if (S.chatOpen) setChatOpen(false);
    else setChatOpen(true, { tab: 'chat' });
  });
  $('#chat-close').addEventListener('click', () => setChatOpen(false));
  $('#tab-chat').addEventListener('click', () => setTab('chat'));
  $('#tab-people').addEventListener('click', () => setTab('people'));
  $('#people-btn').addEventListener('click', () => setChatOpen(true, { tab: 'people', focus: false }));
  $('#chat-form').addEventListener('submit', sendChat);
  $('#chat-input').addEventListener('input', onChatInput);

  const searchInput = $('#people-search');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      $$('#member-list .member').forEach((el) => {
        const nm = el.querySelector('.member-name')?.textContent || '';
        el.style.display = !q || nm.toLowerCase().includes(q) ? '' : 'none';
      });
    });
  }

  /* кинозал */
  $('#btn-watch').addEventListener('click', () => {
    if (M.active) {
      closeMediaPlayer(true);
      return;
    }
    const card = $('#media-card');
    if (card.classList.contains('hidden')) openMediaCard();
    else hideMediaCard();
  });
  $('#media-load').addEventListener('click', tryLoadMedia);
  $('#media-url').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      tryLoadMedia();
    }
  });
  $('#media-play').addEventListener('click', toggleMediaPlayback);
  $('#media-close').addEventListener('click', () => closeMediaPlayer(true));
  $('#media-tap').addEventListener('click', () => {
    hideTap();
    if (!M.active) return;
    if (M.type === 'file' && M.el) M.el.play().catch(() => showTap());
    else if (M.type === 'yt') {
      ytCmd('playVideo');
      M.playing = true;
      updateMediaUI();
    }
  });
  const seekEl = $('#media-seek');
  seekEl.addEventListener('input', () => {
    M.dragging = true;
    const t = (Number(seekEl.value) / 1000) * (M.duration || 0);
    $('#media-cur').textContent = fmtTime(t);
  });
  seekEl.addEventListener('change', () => {
    M.dragging = false;
    if (!M.active || !M.duration) return;
    const t = (Number(seekEl.value) / 1000) * M.duration;
    socket.emit('media', { action: 'seek', time: t });
    seekMedia(t);
    M.byId = S.selfId;
  });

  bindReactions();
}

/* ─────────────── реакции ─────────────── */
function bindReactions() {
  const wrap = document.querySelector('.react-wrap');
  const btn = $('#btn-react');
  const pop = $('#react-pop');
  if (!btn || !pop) return;

  const close = () => pop.classList.add('hidden');

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    pop.classList.toggle('hidden');
  });
  pop.addEventListener('click', (e) => e.stopPropagation());

  $$('.react-emoji', pop).forEach((b) => {
    b.addEventListener('click', () => {
      if (S.phase === 'room') socket.emit('reaction', b.dataset.emoji);
      close();
    });
  });

  document.addEventListener('click', (e) => {
    if (!pop.classList.contains('hidden') && !wrap.contains(e.target)) close();
  });
}

function floatEmoji(emoji, name) {
  const layer = $('#fx-layer');
  if (!layer) return;
  const el = document.createElement('span');
  el.className = 'fx-emoji';
  el.textContent = emoji;
  el.style.setProperty('--x', `${(12 + Math.random() * 74).toFixed(1)}%`);
  el.style.setProperty('--dx', `${Math.round(-50 + Math.random() * 100)}px`);
  el.style.setProperty('--r', `${Math.round(-14 + Math.random() * 28)}deg`);
  el.style.setProperty('--s', `${Math.round(26 + Math.random() * 18)}px`);
  el.style.setProperty('--t', `${(2.3 + Math.random() * 1.1).toFixed(2)}s`);
  if (name) el.title = name;
  layer.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function copyInvite() {
  const url = `${location.origin}/?room=${encodeURIComponent(S.room)}`;
  try {
    await navigator.clipboard.writeText(url);
    toast('Ссылка скопирована — кидай друзьям');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast('Ссылка скопирована');
    } catch {
      toast(url);
    }
    ta.remove();
  }
}

/* ═══════════════════════════════ чат ═══════════════════════════════ */
function setChatOpen(open, opts = {}) {
  S.chatOpen = open;
  $('#chat-panel').classList.toggle('open', open);
  $('#room-screen').classList.toggle('chat-closed', !open);
  $('#chat-toggle').classList.toggle('active', open);
  if (open) {
    if (opts.tab) setTab(opts.tab);
    S.unread = 0;
    updateChatBadge();
    scrollChat(true);
    if (opts.focus !== false) setTimeout(() => $('#chat-input').focus(), 140);
  }
}

function setTab(tab) {
  const chat = tab !== 'people';
  $('#tab-chat').classList.toggle('active', chat);
  $('#tab-people').classList.toggle('active', !chat);
  $('#chat-pane').classList.toggle('hidden', !chat);
  $('#people-pane').classList.toggle('hidden', chat);
  if (chat) {
    S.unread = 0;
    updateChatBadge();
    scrollChat(true);
  }
}

function updateChatBadge() {
  const badge = $('#chat-badge');
  badge.textContent = String(S.unread);
  badge.classList.toggle('hidden', S.unread === 0);
}

function scrollChat(force) {
  const box = $('#chat-messages');
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  if (force || nearBottom) box.scrollTop = box.scrollHeight;
}

const URL_RE = /https?:\/\/[^\s<>"')\]}]+/gi;

function linkifyInto(el, text) {
  let last = 0;
  let found = false;
  for (const m of text.matchAll(URL_RE)) {
    found = true;
    const idx = m.index;
    if (idx > last) el.appendChild(document.createTextNode(text.slice(last, idx)));
    const a = document.createElement('a');
    a.href = m[0];
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.className = 'msg-link';
    a.textContent = m[0];
    el.appendChild(a);
    last = idx + m[0].length;
  }
  if (!found) {
    el.textContent = text;
    return;
  }
  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
}

function addMessage({ name, text, ts, mine, system, silent }) {
  const box = $('#chat-messages');
  if (!box) return;

  const empty = box.querySelector('.chat-empty');
  if (empty) empty.remove();

  if (system) {
    S.lastGroup = null;
    const el = document.createElement('div');
    el.className = 'msg-system';
    el.textContent = text;
    box.appendChild(el);
  } else {
    const displayName = mine ? S.name || 'Я' : String(name || '?');
    const authorKey = mine ? '__me__' : displayName;
    const time = ts || Date.now();
    const canGroup = Boolean(
      S.lastGroup && S.lastGroup.key === authorKey && time - S.lastGroup.ts < 5 * 60 * 1000
    );

    const el = document.createElement('div');
    el.className = 'msg' + (mine ? ' mine' : '') + (canGroup ? ' continued' : '');

    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    avatar.textContent = initials(displayName);
    avatar.style.background = avatarGradient(displayName);

    const body = document.createElement('div');
    body.className = 'msg-body';

    const head = document.createElement('div');
    head.className = 'msg-head';
    const author = document.createElement('span');
    author.className = 'msg-author';
    author.textContent = mine ? 'Ты' : name;
    if (!mine) {
      const hexes = avatarGradient(name).match(/#[0-9a-f]{6}/gi);
      if (hexes) author.style.color = hexes[hexes.length - 1];
    }
    const timeEl = document.createElement('span');
    timeEl.className = 'msg-time';
    timeEl.textContent = clock(time);
    head.append(author, timeEl);

    const bodyText = document.createElement('div');
    bodyText.className = 'msg-text';
    bodyText.title = clock(time);
    linkifyInto(bodyText, String(text));

    body.append(head, bodyText);
    el.append(avatar, body);
    box.appendChild(el);

    S.lastGroup = { key: authorKey, ts: time };
  }

  scrollChat(false);

  if (!silent && !system && !mine && !S.chatOpen) {
    S.unread++;
    updateChatBadge();
  }
}

function addSystemMessage(text) {
  addMessage({ text, system: true });
}

function sendChat(e) {
  e.preventDefault();
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text) return;
  if (S.phase !== 'room') return;
  socket.emit('chat', text, (res) => {
    if (res && res.error) toast(res.error, 'err');
  });
  input.value = '';
  stopTyping();
}

/* ─────────────── «печатает…» ─────────────── */
let typingTimer = null;
let typingActive = false;
let typingCleanupTimer = null;

function onChatInput() {
  const hasText = Boolean($('#chat-input').value.trim());
  if (!hasText) {
    if (typingActive) stopTyping();
    return;
  }
  if (!typingActive && S.phase === 'room') {
    typingActive = true;
    socket.emit('typing', true);
  }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(stopTyping, 2200);
}

function stopTyping() {
  clearTimeout(typingTimer);
  typingTimer = null;
  if (typingActive) {
    typingActive = false;
    if (S.phase === 'room') socket.emit('typing', false);
  }
}

function renderTyping() {
  const line = $('#typing-line');
  const namesEl = $('#typing-names');
  if (!line || !namesEl) return;
  const names = [...S.typing.values()].map((v) => v.name);
  if (!names.length) {
    line.classList.add('hidden');
    return;
  }
  namesEl.textContent =
    names.length === 1
      ? `${names[0]} печатает…`
      : names.length === 2
        ? `${names[0]} и ${names[1]} печатают…`
        : `${names.slice(0, 2).join(', ')} и ещё ${names.length - 2} печатают…`;
  line.classList.remove('hidden');
}

function scheduleTypingCleanup() {
  if (typingCleanupTimer) return;
  typingCleanupTimer = setTimeout(() => {
    typingCleanupTimer = null;
    const now = Date.now();
    let changed = false;
    for (const [id, v] of S.typing) {
      if (v.until <= now) {
        S.typing.delete(id);
        changed = true;
      }
    }
    renderTyping();
    if (S.typing.size) scheduleTypingCleanup();
  }, 1400);
}

/* ═══════════════════════════════ настройки ═══════════════════════════════ */
function fillSelect(select, devices, selected, defaultLabel) {
  if (!select) return;
  const current = selected || select.value;
  select.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = defaultLabel;
  select.appendChild(def);
  devices.forEach((d, i) => {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `Устройство ${i + 1}`;
    select.appendChild(opt);
  });
  if ([...select.options].some((o) => o.value === current)) select.value = current;
}

async function refreshDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  let devices = [];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    return;
  }
  fillSelect($('#set-mic'), devices.filter((d) => d.kind === 'audioinput'), S.settings.inputDeviceId, 'По умолчанию');
  fillSelect($('#set-cam'), devices.filter((d) => d.kind === 'videoinput'), S.settings.cameraId, 'По умолчанию');
  fillSelect($('#set-out'), devices.filter((d) => d.kind === 'audiooutput'), S.settings.outputDeviceId, 'По умолчанию');

  const out = $('#set-out');
  const supported = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
  out.disabled = !supported;
  out.title = supported ? '' : 'Браузер не поддерживает выбор устройства вывода';
}

function openSettings() {
  $('#set-ns').checked = !!S.settings.noiseSuppression;
  $('#set-ptt').checked = !!S.settings.ptt;
  $('#set-sfx').checked = S.settings.sfx !== false;
  $('#set-ptt-key').textContent = keyLabel(S.settings.pttKey);
  $('#settings-modal').classList.remove('hidden');
  applyTheme(S.settings.theme);
  refreshDevices();
}

function closeSettings() {
  $('#settings-modal').classList.add('hidden');
  S.pttListening = false;
  $('#set-ptt-key').classList.remove('listening');
}

function keyLabel(code) {
  if (!code) return '—';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code === 'Space') return 'Space';
  if (code.startsWith('Shift')) return 'Shift';
  if (code.startsWith('Control')) return 'Ctrl';
  if (code.startsWith('Alt')) return 'Alt';
  return code;
}

function bindSettings() {
  $('#settings-close').addEventListener('click', closeSettings);
  $('#settings-modal').addEventListener('click', (e) => {
    if (e.target === $('#settings-modal')) closeSettings();
  });

  $('#set-mic').addEventListener('change', async (e) => {
    S.settings.inputDeviceId = e.target.value;
    saveSettings();
    try {
      await ensureMic(S.settings.inputDeviceId);
      toast('Микрофон переключён');
    } catch {
      toast('Не удалось переключить микрофон', 'err');
    }
  });

  $('#set-cam').addEventListener('change', async (e) => {
    S.settings.cameraId = e.target.value;
    saveSettings();
    if (S.videoSource === 'cam') {
      stopVideo();
      await toggleCam();
    }
  });

  $('#set-out').addEventListener('change', async (e) => {
    S.settings.outputDeviceId = e.target.value;
    saveSettings();
    for (const peer of S.peers.values()) {
      if (peer.audioEl && peer.audioEl.setSinkId) {
        try {
          await peer.audioEl.setSinkId(S.settings.outputDeviceId || '');
        } catch {
          /* ignore */
        }
      }
    }
  });

  $('#set-ns').addEventListener('change', async (e) => {
    S.settings.noiseSuppression = e.target.checked;
    saveSettings();
    if (S.micStream) {
      try {
        await ensureMic(S.settings.inputDeviceId);
      } catch {
        /* ignore */
      }
    }
  });

  $('#set-ptt').addEventListener('change', (e) => {
    S.settings.ptt = e.target.checked;
    saveSettings();
    applyMicState();
  });

  $('#set-ptt-key').addEventListener('click', () => {
    S.pttListening = true;
    const btn = $('#set-ptt-key');
    btn.textContent = 'нажми…';
    btn.classList.add('listening');
  });

  $('#set-sfx').addEventListener('change', (e) => {
    S.settings.sfx = e.target.checked;
    saveSettings();
    if (e.target.checked) SFX.msg();
  });

  $$('.theme-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      applyTheme(chip.dataset.theme);
      saveSettings();
    });
  });
}

/* ═══════════════════════════════ клавиатура ═══════════════════════════════ */
function isTyping(e) {
  const t = e.target;
  return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}

function bindKeys() {
  document.addEventListener('keydown', (e) => {
    if (S.pttListening) {
      e.preventDefault();
      e.stopPropagation();
      if (e.code !== 'Escape') {
        S.settings.pttKey = e.code;
        saveSettings();
      }
      S.pttListening = false;
      const btn = $('#set-ptt-key');
      btn.classList.remove('listening');
      btn.textContent = keyLabel(S.settings.pttKey);
      return;
    }

    if (e.key === 'Escape') {
      const pop = $('#react-pop');
      if (pop && !pop.classList.contains('hidden')) pop.classList.add('hidden');
      if (!$('#settings-modal').classList.contains('hidden')) closeSettings();
      else if (!M.active && !$('#media-card').classList.contains('hidden')) hideMediaCard();
      else if (S.chatOpen) setChatOpen(false);
      return;
    }

    if (isTyping(e)) return;
    if (S.phase !== 'room') return;

    if (e.ctrlKey && e.shiftKey && e.code === 'KeyM') {
      e.preventDefault();
      toggleMic();
      return;
    }
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyD') {
      e.preventDefault();
      toggleDeafen();
      return;
    }
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyE') {
      e.preventDefault();
      toggleCam();
      return;
    }

    if (S.settings.ptt && e.code === S.settings.pttKey) {
      e.preventDefault();
      if (!S.pttHeld) {
        S.pttHeld = true;
        applyMicState();
      }
    }
  });

  document.addEventListener('keyup', (e) => {
    if (S.settings.ptt && e.code === S.settings.pttKey && S.pttHeld) {
      S.pttHeld = false;
      applyMicState();
    }
  });

  window.addEventListener('blur', () => {
    if (S.pttHeld) {
      S.pttHeld = false;
      applyMicState();
    }
  });
}

/* ═══════════════════════════════ сокет ═══════════════════════════════ */
function setConn(ok) {
  const dot = $('#conn-dot');
  const text = $('#conn-text');
  if (!dot || !text) return;
  dot.classList.toggle('off', !ok);
  if (!ok) text.textContent = 'Переподключение…';
  updateVoiceStatus();
}

function bindSocket() {
  socket.on('connect', async () => {
    setConn(true);
    const changedSocket = S.selfId && socket.id !== S.selfId;
    if (S.phase === 'room' && (S.rejoinNeeded || changedSocket)) {
      await rejoinRoom();
    }
  });

  socket.on('disconnect', () => {
    setConn(false);
    if (S.phase === 'room') S.rejoinNeeded = true;
  });

  socket.on('peer-joined', ({ id, name, state }) => {
    addPeer(id, name, state);
    SFX.join();
  });

  socket.on('peer-left', ({ id }) => {
    removePeer(id);
    SFX.leave();
  });

  socket.on('peer-state', ({ id, state }) => {
    const peer = S.peers.get(id);
    if (!peer) return;
    const wasScreen = peer.state.screen;
    peer.state = { ...peer.state, ...state };
    updateTile(peer);
    updateMember(peer);
    // автоспотлайт: кто начал показывать экран — тот и в фокусе
    if (!wasScreen && peer.state.screen && (!S.spotlight || !S.spotlight.manual)) setSpotlight(id, false);
    if (wasScreen && !peer.state.screen && S.spotlight && S.spotlight.id === id && !S.spotlight.manual) {
      setSpotlight(null);
    }
  });

  socket.on('signal', (data) => {
    handleSignal(data);
  });

  socket.on('chat', (msg) => {
    const key = `${msg.cid || msg.id}:${msg.ts}`;
    if (S.seenMsgs.has(key)) return;
    S.seenMsgs.add(key);
    if (S.seenMsgs.size > 800) S.seenMsgs.clear();
    const mine = msg.id === socket.id || msg.cid === CLIENT_ID;
    S.typing.delete(msg.id);
    renderTyping();
    addMessage({
      name: msg.name,
      text: msg.text,
      ts: msg.ts,
      mine,
      system: false,
    });
    if (!mine) SFX.msg();
  });

  socket.on('typing', ({ id, name, on }) => {
    if (id === socket.id) return;
    if (on) S.typing.set(id, { name, until: Date.now() + 3200 });
    else S.typing.delete(id);
    renderTyping();
    scheduleTypingCleanup();
  });

  socket.on('reaction', ({ emoji, name }) => {
    floatEmoji(emoji, name);
    SFX.react();
  });

  socket.on('media', (data) => {
    if (!data || typeof data !== 'object') return;
    if (data.action === 'sync' && data.from === S.selfId) return;
    if (data.from === S.selfId && data.action !== 'sync') return; // своё уже применили локально
    applyMedia(data);
  });

  socket.on('system', ({ text, ts }) => {
    addMessage({ text, ts, system: true });
  });
}

/* ═══════════════════════════════ тосты ═══════════════════════════════ */
function toast(text, kind) {
  const box = $('#toasts');
  if (!box) return;
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'err' ? ' err' : '');
  el.textContent = text;
  box.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 300);
  }, 3200);
}

/* ═══════════════════════════════ звук ═══════════════════════════════ */
let needsUnlock = false;

function unlockAudio() {
  if (S.audioCtx && S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
  if (!needsUnlock) return;
  needsUnlock = false;
  for (const peer of S.peers.values()) peer.audioEl?.play().catch(() => {});
}

/* ═══════════════════════════════ старт ═══════════════════════════════ */
function init() {
  applyTheme(S.settings.theme);
  initLobby();
  bindControls();
  bindSettings();
  bindKeys();
  bindSocket();

  // ведущий кинозала раз в 4 секунды синхронизирует остальных
  setInterval(() => {
    if (S.phase === 'room' && M.active && M.playing && M.byId === S.selfId) {
      socket.emit('media', { action: 'sync', time: mediaPosition(), playing: true });
    }
  }, 4000);

  document.addEventListener('pointerdown', unlockAudio);
  window.addEventListener('beforeunload', () => {
    [S.micStream, S.camStream, S.screenStream].forEach((s) => s && s.getTracks().forEach((t) => t.stop()));
  });

  // если чат пустой — показать заглушку
  const box = $('#chat-messages');
  if (box) {
    const empty = document.createElement('div');
    empty.className = 'chat-empty';
    empty.innerHTML = '<svg><use href="#i-message"/></svg><div>Тут пока пусто.<br>Напиши первым — все увидят.</div>';
    box.appendChild(empty);
  }
}

init();
