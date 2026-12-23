// The cassette recorder at /tape. The "tape" is one 16 kHz mono sample buffer with a play head,
// so recording appends at the head, and winding, the counter and the reels all follow it.
const RATE = 16000, MAX = 180, WIND = 14;
const $ = id => document.getElementById(id);
const deck = $('deck'), tray = $('tray'), gift = $('gift');
const keys = Object.fromEntries([...document.querySelectorAll('[data-key]')].map(b => [b.dataset.key, b]));
const still = matchMedia('(prefers-reduced-motion: reduce)');

let tape = new Float32Array(RATE * MAX), end = 0, head = 0;
let mode = 'stop', paused = false, locked = false, link = '', level = 0;
let ctx, voice = null, mic = null, job = 0;

const note = t => { if ($('note').textContent !== t) $('note').textContent = t; };
const say = t => { $('say').textContent = t; };

/* ---------- sound ---------- */
function session(type) { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch {} }
async function wake() {
  ctx ||= new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise(r => setTimeout(r, 800))]).catch(() => {});
}
function noise(sec) {
  const b = ctx.createBuffer(1, ctx.sampleRate * sec, ctx.sampleRate), d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return b;
}
function clunk(big) {
  navigator.vibrate?.(big ? 18 : 8);
  if (!ctx || ctx.state !== 'running') return;
  const t = ctx.currentTime, s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
  s.buffer = noise(.09); f.type = 'bandpass'; f.frequency.value = big ? 420 : 1100; f.Q.value = 1.2;
  g.gain.setValueAtTime(big ? .7 : .35, t); g.gain.exponentialRampToValueAtTime(.001, t + .085);
  s.connect(f).connect(g).connect(ctx.destination); s.start();
}
function silence() {
  if (!voice) return;
  head = where(); const v = voice; voice = null;
  v.src.onended = null; v.stop.forEach(n => { try { n.stop(); } catch {} }); v.out.disconnect();
}
const where = () => voice ? Math.max(0, Math.min(end, voice.from + (ctx.currentTime - voice.t0) * RATE * voice.rate)) : head;

// rate 1 plays; +/-WIND spools, with the tape chattering faintly past the head
function roll(rate) {
  const back = rate < 0, buf = ctx.createBuffer(1, end, RATE), d = buf.getChannelData(0);
  let peak = .05;
  for (let i = 0; i < end; i++) peak = Math.max(peak, Math.abs(tape[i]));
  const gain = Math.min(5, .9 / peak);
  for (let i = 0; i < end; i++) d[i] = tape[back ? end - 1 - i : i] * gain;
  const src = ctx.createBufferSource(), hp = ctx.createBiquadFilter(), lp = ctx.createBiquadFilter(), out = ctx.createGain(), meter = ctx.createAnalyser();
  src.buffer = buf; src.playbackRate.value = Math.abs(rate);
  hp.type = 'highpass'; hp.frequency.value = rate === 1 ? 160 : 900; lp.type = 'lowpass'; lp.frequency.value = 6200;
  out.gain.value = rate === 1 ? 1 : .1;
  src.connect(hp).connect(lp).connect(out).connect(ctx.destination); out.connect(meter);
  const stop = [src];
  if (rate === 1) {
    const wow = ctx.createOscillator(), depth = ctx.createGain(), hiss = ctx.createBufferSource(), hg = ctx.createGain();
    wow.frequency.value = .7; depth.gain.value = .003; wow.connect(depth).connect(src.playbackRate);
    hiss.buffer = noise(2); hiss.loop = true; hg.gain.value = .006; hiss.connect(hg).connect(out);
    wow.start(); hiss.start(); stop.push(wow, hiss);
  }
  voice = { src, out, meter, stop, rate, from: head, t0: ctx.currentTime };
  src.onended = () => { silence(); head = back ? 0 : end; finish(); };
  src.start(0, (back ? end - head : head) / RATE);
}

/* ---------- microphone ---------- */
const worklet = `registerProcessor('tape', class extends AudioWorkletProcessor {
  constructor() { super(); this.p = 0; this.last = 0; this.buf = []; }
  process([[x]]) {
    if (x) {
      const step = sampleRate / ${RATE};
      for (; this.p < x.length; this.p += step) {
        const i = Math.floor(this.p), a = i ? x[i - 1] : this.last;
        this.buf.push(a + (x[i] - a) * (this.p - i));
      }
      this.p -= x.length; this.last = x[x.length - 1];
      if (this.buf.length >= 800) { this.port.postMessage(new Float32Array(this.buf)); this.buf = []; }
    }
    return true;
  }
});`;
async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('unsupported');
  session('play-and-record');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
  try {
    if (!ctx.tapeReady) {
      const url = URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' }));
      await ctx.audioWorklet.addModule(url); ctx.tapeReady = true; URL.revokeObjectURL(url);
    }
    await wake();
    const src = ctx.createMediaStreamSource(stream), lp = ctx.createBiquadFilter(), node = new AudioWorkletNode(ctx, 'tape'), mute = ctx.createGain();
    lp.type = 'lowpass'; lp.frequency.value = 7000; mute.gain.value = 0;
    src.connect(lp).connect(node).connect(mute).connect(ctx.destination);
    stream.getTracks()[0].onended = () => { if (mode === 'rec') stop(); };
    return { stream, src, node, mute };
  } catch (e) { stream.getTracks().forEach(t => t.stop()); throw e; }
}
function closeMic() {
  if (!mic) return;
  mic.node.port.onmessage = null; mic.src.disconnect(); mic.mute.disconnect();
  mic.stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
  mic = null; level = 0; session('playback');
}
function write(chunk) {
  if (mode !== 'rec' || paused) return;
  const n = Math.min(chunk.length, tape.length - head);
  tape.set(chunk.subarray(0, n), head); head += n; end = head;
  let sum = 0; for (const v of chunk) sum += v * v;
  level = Math.min(1, Math.sqrt(sum / chunk.length) * 7);
  if (head >= tape.length) { stop(); note('That’s the end of the tape! EJECT to send it'); }
}

/* ---------- the keys ---------- */
function show() {
  deck.dataset.mode = mode;
  const down = { rec: mode === 'rec', play: mode === 'play' || mode === 'rec', rew: mode === 'rew', ff: mode === 'ff', pause: paused };
  for (const k in keys) keys[k].setAttribute('aria-pressed', String(!!down[k]));
  keys.rec.classList.toggle('nudge', !locked && !end && mode === 'stop');
  keys.play.classList.toggle('nudge', locked && end > 0 && head === 0 && mode === 'stop');
}
function idle() {
  if (locked) note(!end ? 'Finding your tape…' : head >= end ? 'The end. PLAY to hear it again' : 'Press PLAY');
  else note(!end ? 'Press REC and say something' : 'EJECT to label it and send it');
}
function finish() { mode = 'stop'; paused = false; clunk(); show(); idle(); }
function stop() {
  job++; const was = mode;
  silence(); closeMic(); mode = 'stop'; paused = false; show(); idle();
  if (was === 'rec') { link = ''; keep(); }
}

async function press(k) {
  await wake();
  clunk(k === 'stop');
  if (k === 'stop') return mode === 'stop' ? eject() : stop();
  if (k === 'pause') return pause();
  if (k === mode) return;
  if (k === 'rec') return record();
  if (mode === 'rec' || mode === 'arm') stop();
  if (!end) return note(locked ? 'Finding your tape…' : 'Nothing on it yet. Press REC first');
  job++; silence(); paused = false; session('playback');
  if (k === 'play') { if (head >= end - RATE / 10) head = 0; mode = 'play'; note(locked ? 'Turn it up' : 'Playing it back'); roll(1); }
  if (k === 'rew') { if (head <= 0) { mode = 'stop'; show(); return note('Already at the start'); } mode = 'rew'; note('Rewinding…'); roll(-WIND); }
  if (k === 'ff') { if (head >= end) { mode = 'stop'; show(); return note('Already at the end'); } mode = 'ff'; note('Winding on…'); roll(WIND); }
  show();
}
async function record() {
  if (locked) return note('This tape’s tab is snapped off, so nobody can tape over it');
  if (mode === 'arm') return;
  silence();
  if (head >= tape.length) return note('The tape is full. EJECT for a blank one');
  const me = ++job; mode = 'arm'; paused = false; show(); note('Say yes to the microphone');
  try {
    const m = await openMic();
    if (me !== job) { m.stream.getTracks().forEach(t => t.stop()); return; }
    mic = m; mic.node.port.onmessage = e => write(e.data);
    mode = 'rec'; note('Recording! Press STOP when you’re done'); show();
  } catch (e) {
    if (me !== job) return;
    mode = 'stop'; show(); session('playback');
    note(e.name === 'NotAllowedError' ? 'The mic is blocked. Allow it in your browser, then press REC'
      : e.name === 'NotFoundError' ? 'No microphone found on this device' : 'Can’t reach the mic here. Try Safari or Chrome');
  }
}
function pause() {
  if (mode === 'rec') { paused = !paused; level = 0; note(paused ? 'Paused. Press PAUSE to carry on' : 'Recording! Press STOP when you’re done'); }
  else if (mode === 'play') {
    paused = !paused;
    if (paused) { silence(); note('Paused. Press PAUSE to carry on'); } else { roll(1); note(locked ? 'Turn it up' : 'Playing it back'); }
  }
  show();
}
for (const k in keys) keys[k].addEventListener('click', () => press(k));
document.addEventListener('visibilitychange', () => { if (document.hidden && mode === 'rec') stop(); });

/* ---------- reels, counter, lamps ---------- */
const packs = side => document.querySelectorAll(`[data-pack=${side}]`), left = packs('l'), right = packs('r');
const reels = document.querySelectorAll('[data-reel]'), digits = $('count').children, lamps = $('level').querySelectorAll('i');
const wave = new Float32Array(1024);
let turn = 0, before = 0, drawn = -1;
function frame(now) {
  const dt = Math.min(.05, (now - before) / 1000); before = now;
  const at = where();
  if (at !== drawn) {
    drawn = at; const f = at / tape.length;
    left.forEach(c => c.setAttribute('r', Math.sqrt(285 ** 2 + (1 - f) * 148216).toFixed(1)));
    right.forEach(c => c.setAttribute('r', Math.sqrt(285 ** 2 + f * 148216).toFixed(1)));
    const s = String(Math.floor(at / RATE)).padStart(3, '0');
    for (let i = 0; i < 3; i++) if (digits[i].textContent !== s[i]) digits[i].textContent = s[i];
  }
  const speed = paused ? 0 : { play: 110, rec: 110, ff: 900, rew: -900 }[mode] || 0;
  if (speed && !still.matches) { turn = (turn - speed * dt) % 360; reels.forEach(r => r.setAttribute('transform', `rotate(${turn.toFixed(1)})`)); }
  let lit = mode === 'rec' ? level : 0;
  if (voice && mode === 'play') { voice.meter.getFloatTimeDomainData(wave); let s = 0; for (const v of wave) s += v * v; lit = Math.min(1, Math.sqrt(s / wave.length) * 5); }
  lamps.forEach((l, i) => l.classList.toggle('on', lit * 5 > i + .25));
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

/* ---------- eject: label, link, share ---------- */
function labels() {
  const to = $('to').value.trim(), from = $('from').value.trim();
  document.querySelector('[data-to]').textContent = to ? `To ${to}` : '';
  document.querySelector('[data-from]').textContent = from ? `From ${from}` : '';
}
function trayState(text) {
  $('name-row').hidden = locked || !!link || !end;
  $('make').hidden = locked || !!link; $('make').disabled = !end; $('made').hidden = !link; $('wav').hidden = !end; $('blank').hidden = locked;
  $('blank').textContent = 'Blank tape'; delete $('blank').dataset.sure; $('link').value = link;
  $('share').textContent = navigator.share ? 'Share the link' : 'Copy the link';
  say(text ?? (locked ? 'Save the audio if you’d like to keep it.' : !end ? 'This tape is blank. Put it back and press REC.' : link ? 'Anyone with this link can play it for a year.' : 'Check the label, then make a link to send.'));
}
function eject() { deck.classList.add('out'); trayState(); tray.showModal(); tray.focus(); } // focus the tray so no phone keyboard pops up
tray.addEventListener('close', () => { deck.classList.remove('out'); labels(); clunk(); idle(); show(); });
$('back').addEventListener('click', () => tray.close());
for (const id of ['to', 'from']) $(id).addEventListener('input', () => { if (link) { link = ''; trayState(); } keep(); });

const slug = v => v.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
$('name').addEventListener('change', () => { $('name').value = slug($('name').value); });
$('form').addEventListener('submit', async e => {
  e.preventDefault();
  if (locked || !end || link || $('make').disabled) return;
  $('make').disabled = true; $('make').textContent = 'Making the link…';
  const to = $('to').value.trim(), from = $('from').value.trim(), name = slug($('name').value); let text;
  $('to').readOnly = $('from').readOnly = $('blank').disabled = true;
  try {
    const res = await fetch('/api/tapes', { method: 'POST', body: pack(), headers: { 'content-type': 'application/octet-stream', 'x-tape': encodeURIComponent(JSON.stringify({ to, from, name })) } });
    if (!res.ok) throw new Error(String(res.status));
    link = `${location.origin}/tape/#${(await res.json()).id}`; keep();
  } catch (err) {
    text = err.message === '409' ? 'That link name is taken. Try another.' : err.message === '400' ? 'Link names need at least 3 letters or numbers.' : err.message === '429' ? 'That’s a lot of tapes. Wait an hour, then try again.' : 'The link didn’t save. Check your connection and try again. Your recording is still here.';
  }
  $('to').readOnly = $('from').readOnly = $('blank').disabled = false;
  $('make').textContent = 'Make a link'; trayState(text);
});
$('share').addEventListener('click', async () => {
  if (navigator.share) {
    try { await navigator.share({ title: 'A tape for you', url: link }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(link); say('Link copied. Paste it in a message.'); }
  catch { $('link').focus(); $('link').select(); say('Copy the link above and paste it in a message.'); }
});
$('blank').addEventListener('click', () => {
  if (end && !$('blank').dataset.sure) { $('blank').dataset.sure = 1; $('blank').textContent = 'Erase this one?'; return; }
  tape = new Float32Array(RATE * MAX); end = head = 0; link = ''; $('to').value = $('to').defaultValue; keep(); tray.close();
});
$('wav').addEventListener('click', () => {
  const v = new DataView(new ArrayBuffer(44 + end * 2)), str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + end * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, end * 2, true);
  for (let i = 0; i < end; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, tape[i])) * 32767, true);
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([v], { type: 'audio/wav' })); a.download = 'xmas-tape.wav'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
});

/* ---------- mu-law: one byte per sample ---------- */
function pack() {
  const out = new Uint8Array(end);
  for (let i = 0; i < end; i++) {
    const x = Math.max(-1, Math.min(1, tape[i])), y = Math.log1p(255 * Math.abs(x)) / Math.log(256);
    out[i] = Math.round((x < 0 ? -y : y) * 127) + 128;
  }
  return out;
}
function unpack(bytes) {
  end = Math.min(bytes.length, tape.length); head = 0;
  for (let i = 0; i < end; i++) { const y = (bytes[i] - 128) / 127; tape[i] = Math.sign(y) * (256 ** Math.abs(y) - 1) / 255; }
}

/* ---------- an unsent tape survives a reload, on this device only ---------- */
const store = (type, fn) => new Promise((ok, no) => {
  const open = indexedDB.open('tape', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('t');
  open.onerror = () => no(open.error);
  open.onsuccess = () => { const db = open.result, r = fn(db.transaction('t', type).objectStore('t')); r.onsuccess = () => { ok(r.result); db.close(); }; r.onerror = () => { no(r.error); db.close(); }; };
});
let saving;
function keep() {
  if (locked) return;
  clearTimeout(saving);
  saving = setTimeout(() => store('readwrite', s => s.put({ audio: pack(), to: $('to').value, from: $('from').value, link }, 'draft')).catch(() => {}), 150);
}

/* ---------- start ---------- */
async function load(id) {
  locked = true; gift.hidden = false; $('stage').inert = true;
  $('to').readOnly = $('from').readOnly = true; $('to').value = $('from').value = '';
  show(); idle();
  try {
    const res = await fetch(`/api/tapes?id=${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(String(res.status));
    const meta = JSON.parse(decodeURIComponent(res.headers.get('x-tape') || '%7B%7D'));
    unpack(new Uint8Array(await res.arrayBuffer()));
    $('to').value = meta.to || ''; $('from').value = meta.from || '';
    $('tag-to').textContent = meta.to ? `To ${meta.to}` : ''; $('tag-from').textContent = meta.from ? `From ${meta.from}` : '';
    labels(); show(); idle();
  } catch (e) {
    note(e.message === '404' ? 'No tape here. Ask for the link again' : 'The tape got stuck. Reload to try again');
  }
}
gift.addEventListener('click', async () => {
  gift.classList.add('open'); $('stage').inert = false; session('playback');
  setTimeout(() => { gift.hidden = true; keys.play.focus({ preventScroll: true }); }, still.matches ? 50 : 1400);
  await wake(); clunk(true);
});
addEventListener('hashchange', () => location.reload());

const id = location.hash.slice(1);
// Show the short address. The home page sends /#recording back here, so reloads still work.
history.replaceState(null, '', `/#recording${id ? `-${id}` : ''}`);
if (id) load(id);
else {
  labels(); show();
  store('readonly', s => s.get('draft')).then(d => {
    if (!d || end || mode !== 'stop') return;
    unpack(d.audio); head = end; $('to').value = d.to || $('to').defaultValue; $('from').value = d.from; link = d.link || ''; labels(); show(); idle();
  }).catch(() => {});
}
