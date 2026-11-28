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
};

const RTC_CONFIG = {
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
  stopAllMedia();
  destroyAllPeers();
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

  updateLocalTile();
  updateControls();
  broadcastState();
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

  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'failed') {
      try {
        pc.restartIce();
      } catch {
        /* ignore */
      }
    }
  };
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

/* ═══════════════════════════════ плитки и участники ═══════════════════════════════ */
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

  el.append(video, avatar, tag, footer);
  $('#grid').appendChild(el);

  peer.tile = el;
  peer.audioEl = document.createElement('audio');
  peer.audioEl.autoplay = true;
  peer.audioEl.srcObject = peer.stream;
  peer.audioEl.volume = peer.volume;
  peer.audioEl.muted = S.deafened || peer.localMuted;
  audioSink.appendChild(peer.audioEl);
  peer.audioEl.play().catch(() => {});
  video.play().catch(() => {});

  updateTile(peer);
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

  el.append(video, avatar, tag, footer);
  $('#grid').prepend(el);

  S.localTile = el;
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

function addMessage({ name, text, ts, mine, system }) {
  const box = $('#chat-messages');
  if (!box) return;

  const empty = box.querySelector('.chat-empty');
  if (empty) empty.remove();

  if (system) {
    const el = document.createElement('div');
    el.className = 'msg-system';
    el.textContent = text;
    box.appendChild(el);
  } else {
    const el = document.createElement('div');
    el.className = 'msg' + (mine ? ' mine' : '');

    const head = document.createElement('div');
    head.className = 'msg-head';
    const author = document.createElement('span');
    author.className = 'msg-author';
    author.textContent = mine ? 'Ты' : name;
    author.style.color = mine ? '#9aa4ff' : avatarGradient(name).match(/#[0-9a-f]{6}/gi)?.[0] || '#cfd6ea';
    const time = document.createElement('span');
    time.className = 'msg-time';
    time.textContent = clock(ts);
    head.append(author, time);

    const body = document.createElement('div');
    body.className = 'msg-text';
    body.textContent = text;

    el.append(head, body);
    box.appendChild(el);
  }

  scrollChat(false);

  if (!system && !mine && !S.chatOpen) {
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
  socket.emit('chat', text);
  input.value = '';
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
  $('#set-ptt-key').textContent = keyLabel(S.settings.pttKey);
  $('#settings-modal').classList.remove('hidden');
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
      if (!$('#settings-modal').classList.contains('hidden')) closeSettings();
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
  text.textContent = ok ? 'Подключено' : 'Переподключение…';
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
  });

  socket.on('peer-left', ({ id }) => {
    removePeer(id);
  });

  socket.on('peer-state', ({ id, state }) => {
    const peer = S.peers.get(id);
    if (!peer) return;
    peer.state = { ...peer.state, ...state };
    updateTile(peer);
    updateMember(peer);
  });

  socket.on('signal', (data) => {
    handleSignal(data);
  });

  socket.on('chat', (msg) => {
    addMessage({
      name: msg.name,
      text: msg.text,
      ts: msg.ts,
      mine: msg.id === socket.id,
      system: false,
    });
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
  initLobby();
  bindControls();
  bindSettings();
  bindKeys();
  bindSocket();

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
