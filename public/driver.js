// Driver page: one load, opened from the private link the office sent. No app and no account.
// Every tap is first saved on the phone (IndexedDB) and then sent. Without signal it waits and is sent when the phone is
// online again, in the order it was made. Each tap has its own id, so the server applies it once even if it arrives twice.
(function () {
  const token = window.location.pathname.split('/').filter(Boolean).pop() || '';
  const api = `/api/public/driver/${encodeURIComponent(token)}`;
  const $ = (id) => document.getElementById(id);
  const VIEW_KEY = `orbisync-driver-view:${token}`;
  const RETRY_MS = 30 * 1000;
  const statusText = {
    Dispatched: 'Truck booked: go to pickup', 'In Transit': 'On the way', Exception: 'Delayed: the office is on it',
    Delivered: 'Delivered', Cancelled: 'Cancelled'
  };
  const doneText = { loaded: 'Loaded', on_the_way: 'On the way', delivered: 'Delivered', pod: 'Photo' };
  let view = null;

  /* ---------- small helpers ---------- */
  function newId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  function log(text, kind) {
    const item = document.createElement('li');
    if (kind) item.className = kind;
    item.textContent = `${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${text}`;
    $('log').prepend(item);
    while ($('log').children.length > 8) $('log').lastElementChild.remove();
  }

  /* ---------- the queue on the phone (IndexedDB; a memory list if the browser has none) ---------- */
  const memory = [];
  let dbPromise = null;
  function openDb() {
    if (!('indexedDB' in window)) return Promise.resolve(null);
    if (!dbPromise) {
      dbPromise = new Promise((resolve) => {
        const request = window.indexedDB.open('orbisync-driver', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('queue', { keyPath: 'clientId' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      });
    }
    return dbPromise;
  }
  async function store(mode, work) {
    const db = await openDb();
    if (!db) {
      const value = work(null);
      return value && typeof value === 'object' && 'result' in value ? value.result : value;
    }
    return new Promise((resolve, reject) => {
      const tx = db.transaction('queue', mode);
      const result = work(tx.objectStore('queue'));
      tx.oncomplete = () => resolve(result && 'result' in result ? result.result : undefined);
      tx.onerror = () => reject(tx.error);
    });
  }
  async function enqueue(item) {
    const entry = { ...item, token, seq: Date.now() + Math.random() };
    await store('readwrite', (queue) => (queue ? queue.put(entry) : memory.push(entry)));
  }
  async function pending() {
    const all = await store('readonly', (queue) => (queue ? queue.getAll() : { result: memory.slice() }));
    return (all || []).filter((entry) => entry.token === token).sort((a, b) => a.seq - b.seq);
  }
  async function remove(clientId) {
    await store('readwrite', (queue) => {
      if (queue) return queue.delete(clientId);
      const index = memory.findIndex((entry) => entry.clientId === clientId);
      if (index >= 0) memory.splice(index, 1);
      return null;
    });
  }

  /* ---------- the screen ---------- */
  function show(data) {
    if (!data) return;
    view = data;
    try { window.localStorage.setItem(VIEW_KEY, JSON.stringify(data)); } catch (_) { /* private mode: fine */ }
    $('loading').classList.add('hidden');
    $('load').classList.remove('hidden');
    $('company').textContent = data.company || '';
    $('title').textContent = `Load ${data.load}${data.reference ? ` · ${data.reference}` : ''}`;
    $('status').textContent = statusText[data.status] || data.status;
    $('status').className = `status status-${String(data.status).toLowerCase().replace(/\s+/g, '-')}`;
    $('origin').textContent = data.origin;
    $('destination').textContent = data.destination;
    $('pickup').textContent = data.pickup ? `Pickup ${data.pickup}` : '';
    $('delivery').textContent = data.delivery ? `Delivery ${data.delivery}` : '';
    $('details').textContent = data.truckPlate ? `Truck ${data.truckPlate}` : '';
    const allowed = new Set(data.actions || []);
    $('actions').classList.toggle('hidden', !allowed.size);
    $('loaded').classList.toggle('hidden', !allowed.has('loaded'));
    $('onTheWay').classList.toggle('hidden', !allowed.has('on_the_way'));
    $('delivered').classList.toggle('hidden', !allowed.has('delivered'));
    $('photoLabel').classList.toggle('hidden', !allowed.has('pod') || data.photos >= data.maxPhotos);
    $('photoCount').textContent = data.photos ? `${data.photos} photo${data.photos === 1 ? '' : 's'} received.` : '';
    const expires = new Date(data.expiresAt);
    $('expires').textContent = Number.isNaN(expires.getTime()) ? '' : `This link works until ${expires.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.`;
    document.title = `${data.load} · ${statusText[data.status] || data.status}`;
  }
  function showDead(message) {
    $('loading').classList.add('hidden');
    $('load').classList.add('hidden');
    $('actions').classList.add('hidden');
    const title = document.createElement('h1');
    title.textContent = 'Link not working';
    const text = document.createElement('p');
    text.className = 'muted';
    text.textContent = message;
    $('driver').prepend(title, text);
  }
  async function showQueue() {
    const waiting = (await pending()).length;
    $('queue').classList.toggle('hidden', !waiting);
    $('queue').textContent = waiting ? `${waiting} waiting for signal. They are sent by themselves when the phone is online. Keep this page open if you can.` : '';
  }

  /* ---------- sending ---------- */
  let flushing = false;
  let retryTimer = null;
  function later() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(flush, RETRY_MS);
  }
  async function send(entry) {
    if (entry.kind === 'pod') {
      return fetch(`${api}/pod?clientId=${encodeURIComponent(entry.clientId)}&at=${encodeURIComponent(entry.at)}`, {
        method: 'POST', headers: { 'content-type': entry.type }, body: entry.blob
      });
    }
    const body = { clientId: entry.clientId, kind: entry.kind, at: entry.at };
    if (entry.position) Object.assign(body, entry.position);
    return fetch(`${api}/report`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      for (const entry of await pending()) {
        let response;
        try {
          response = await send(entry);
        } catch (_) {
          later(); // no signal: try again later, in the same order
          return;
        }
        let data = {};
        try { data = await response.json(); } catch (_) { data = {}; }
        if (response.status === 429 || response.status >= 500) {
          later();
          return;
        }
        await remove(entry.clientId);
        if (response.ok) {
          log(`${doneText[entry.kind]}: ${data.message || 'sent'}`, 'ok');
          if (data.load) show(data.load);
        } else if (response.status === 404) {
          log(data.message || 'This link is not valid any more.', 'error');
        } else {
          log(`${doneText[entry.kind]} not accepted: ${data.message || `error ${response.status}`}`, 'error');
        }
      }
    } finally {
      flushing = false;
      await showQueue();
    }
  }

  /* ---------- taps ---------- */
  // The phone's location, if the driver allows it. Never blocks a tap for long: without a fix the tap goes without one.
  function position() {
    return new Promise((resolve) => {
      if (!('geolocation' in navigator)) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        (fix) => resolve({ lat: fix.coords.latitude, lng: fix.coords.longitude, accuracy: Math.round(fix.coords.accuracy || 0) }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
      );
    });
  }
  async function tap(kind, button) {
    if (kind === 'delivered' && !window.confirm('Mark this load as delivered?')) return;
    button.disabled = true;
    try {
      const at = new Date().toISOString();
      const fix = await position();
      await enqueue({ clientId: newId(), kind, at, position: fix });
      if (!fix && kind === 'on_the_way') log('The phone did not share its location. Allow location for this page to send it.', 'error');
      await showQueue();
      await flush();
    } finally {
      setTimeout(() => { button.disabled = false; }, 1500);
    }
  }

  // Photos are made smaller on the phone (at most 1600 px, JPEG) so they go through on a weak signal.
  async function shrink(file) {
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
      if (blob) return { blob, type: 'image/jpeg' };
    } catch (_) { /* fall back to the file itself */ }
    return ['image/jpeg', 'image/png', 'image/webp'].includes(file.type) ? { blob: file, type: file.type } : null;
  }
  async function photo(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    const ready = await shrink(file);
    if (!ready) {
      log('This photo type cannot be sent. Take the photo with the camera, or choose a JPEG or PNG.', 'error');
      return;
    }
    await enqueue({ clientId: newId(), kind: 'pod', at: new Date().toISOString(), blob: ready.blob, type: ready.type });
    log('Photo saved on the phone. Sending…');
    await showQueue();
    await flush();
  }

  // A copy of this page (with its own headers, which allow location and camera) for opening it without signal.
  function keepPage() {
    if (!('caches' in window) || !('serviceWorker' in navigator)) return;
    fetch(window.location.pathname, { cache: 'no-store', credentials: 'omit' })
      .then((response) => (response.ok ? window.caches.open('orbisync-driver-v1').then((cache) => cache.put('/driver-page', response)) : null))
      .catch(() => {});
  }

  /* ---------- start ---------- */
  async function load() {
    try {
      const response = await fetch(api, { cache: 'no-store' });
      const data = await response.json();
      if (response.status === 404) {
        try { window.localStorage.removeItem(VIEW_KEY); } catch (_) { /* fine */ }
        return showDead(data.message || 'Please ask the office for a new link.');
      }
      if (!response.ok) throw new Error(data.message || 'unavailable');
      show(data);
      keepPage();
    } catch (_) {
      // No signal: show what the phone saw last time; taps are kept until there is signal.
      let saved = null;
      try { saved = JSON.parse(window.localStorage.getItem(VIEW_KEY) || 'null'); } catch (_) { saved = null; }
      if (saved) {
        show(saved);
        log('No signal. Taps are saved on the phone and sent later.');
      } else {
        $('loading').textContent = 'No signal. Open this link again when the phone is online.';
      }
    }
  }

  document.querySelectorAll('.action[data-kind]').forEach((button) => button.addEventListener('click', () => tap(button.dataset.kind, button)));
  $('photo').addEventListener('change', photo);
  window.addEventListener('online', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') flush(); });
  setInterval(flush, RETRY_MS);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/driver-sw.js', { scope: '/d/' }).catch(() => {});
  load().then(showQueue).then(flush);
}());
