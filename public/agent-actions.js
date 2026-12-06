/* =========================================================
   ORBISYNC — three actions for people (stage 2)
   1. Analyse document
      · a document on a load → VAULT reads it and compares it with the load / leg (POST /api/ai/reviews kind "vault")
      · an order text or email → FLOW makes a draft for a NEW load (kind "flow"); the draft opens in the New Shipment
        form and the person presses Create there. The two are never mixed.
      The source and the fields are shown side by side; certainty per field (or "unknown"), differences from the load,
      every field editable. A VAULT reading is saved only when the person presses Save.
   2. Delay & risk — SENTINEL's rules, the last GPS position and the off-route check (no position is ever guessed).
   3. Prepare message — RELAY drafts a message to the customer or the carrier; it is sent only after the person
      checks the preview and confirms.
   Each action shows loading, error, empty and done states. Repeated clicks on the same document reuse the same
   review (the server answers with the existing one), so they cost one AI call.
   Relies on script.js: getAuthHeaders, hasPermission, notify, detailsShipmentId, loadDocuments, renderMessageList.
   ========================================================= */
(function () {
  const READABLE = ['cmr', 'pod', 'bill_of_lading', 'air_waybill', 'rail_waybill'];
  const TYPE_LABELS = { cmr: 'CMR', pod: 'Proof of delivery', bill_of_lading: 'Bill of lading', air_waybill: 'Air waybill', rail_waybill: 'Rail note', other: 'Other' };
  const FLOW_LABELS = { customer: 'Customer', customerPhone: 'Customer phone', reference: 'Reference', origin: 'Origin', destination: 'Destination', pickup: 'Pickup', delivery: 'Delivery', weight: 'Weight', equipment: 'Equipment', customerRate: 'Customer price' };
  const RELAY_PURPOSES = {
    customer: [['status_update', 'Status update'], ['booking_confirmation', 'Truck booked'], ['delivered', 'Delivered']],
    carrier: [['booking_confirmation', 'Booking confirmation']]
  };

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    Object.entries(attrs).forEach(([key, value]) => {
      if (value === undefined || value === null || value === false) return;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    });
    (Array.isArray(children) ? children : [children]).forEach((child) => {
      if (child === null || child === undefined || child === false) return;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    });
    return node;
  }

  async function api(method, url, body) {
    const response = await fetch(url, { method, headers: getAuthHeaders(), body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.message || 'The request failed.');
      error.data = data;
      error.status = response.status;
      throw error;
    }
    return data;
  }

  /* ---------- the window ---------- */
  function openModal(title, subtitle) {
    closeModal();
    const body = el('div', { class: 'ai-action-body', 'aria-live': 'polite' });
    const close = el('button', { class: 'modal-close', type: 'button', 'aria-label': 'Close', onclick: closeModal }, '×');
    const card = el('section', { class: 'modal-card ai-action-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'aiActionTitle' }, [
      close,
      el('div', { class: 'shipment-form-heading' }, [el('span', { class: 'eyebrow', text: 'ACTION' }), el('h2', { id: 'aiActionTitle', text: title }), subtitle ? el('p', { text: subtitle }) : null]),
      body
    ]);
    const overlay = el('div', { class: 'ai-action-modal', id: 'aiActionModal', onclick: (event) => { if (event.target === overlay) closeModal(); } }, card);
    document.addEventListener('keydown', escape);
    document.body.append(overlay);
    close.focus();
    return body;
  }
  function escape(event) { if (event.key === 'Escape') closeModal(); }
  let pollTimer = null;
  function closeModal() {
    clearTimeout(pollTimer);
    document.getElementById('aiActionModal')?.remove();
    document.removeEventListener('keydown', escape);
  }
  const isOpen = (body) => body.isConnected;
  const state = {
    loading: (body, text) => body.replaceChildren(el('p', { class: 'muted ai-action-busy', 'data-state': 'loading', text })),
    error: (body, message, manual) => body.replaceChildren(el('div', { 'data-state': 'error' }, [el('p', { class: 'warn-line', text: message }), manual || null])),
    empty: (body, message) => body.replaceChildren(el('p', { class: 'muted', 'data-state': 'empty', text: message }))
  };

  /* ---------- 1. Analyse document ---------- */
  // Waits for a review to finish (the reading runs as a background job).
  async function waitForReview(body, id, onReady, onFailed, started = Date.now()) {
    if (!isOpen(body)) return;
    let review;
    try {
      review = (await api('GET', `/api/ai/reviews/${Number(id)}`)).review;
    } catch (error) {
      return onFailed(error.message);
    }
    if (review.status === 'ready' || review.status === 'confirmed') return onReady(review);
    if (review.status === 'failed') return onFailed(review.error || 'The reading failed.');
    if (review.status === 'discarded') return onFailed('This reading was discarded. Read it again.');
    if (Date.now() - started > 120000) return onFailed('The reading is taking long. Close this window and try again in a minute.');
    pollTimer = setTimeout(() => waitForReview(body, id, onReady, onFailed, started), 1500);
  }

  async function startReview(body, request, onReady, manual) {
    state.loading(body, 'Starting…');
    let answer;
    try {
      answer = await api('POST', '/api/ai/reviews', request);
    } catch (error) {
      return state.error(body, error.message, manual);
    }
    const review = answer.review;
    if (review.status === 'ready' || review.status === 'confirmed') return onReady(review, !answer.started);
    if (review.status === 'failed' && !answer.started) {
      return state.error(body, `The last reading failed: ${review.error || 'unknown error'}`, el('span', { class: 'message-actions' }, [
        el('button', { class: 'btn btn-primary small', type: 'button', onclick: () => startReview(body, { ...request, force: true }, onReady, manual) }, 'Read again'), manual
      ]));
    }
    state.loading(body, request.kind === 'vault' ? 'VAULT is reading the document…' : 'FLOW is reading the order…');
    waitForReview(body, review.id, (done) => onReady(done, false), (message) => state.error(body, message, manual));
  }

  const fileUrl = (shipmentId, docId, inline) => `/api/shipments/${encodeURIComponent(shipmentId)}/documents/${Number(docId)}/file${inline ? '?inline=1' : ''}`;

  function analyseDocument(shipmentId, doc) {
    const body = openModal(`Analyse document: ${doc.filename}`, `${TYPE_LABELS[doc.type] || doc.type} · VAULT reads it and compares it with the load. Nothing is saved until you press Save.`);
    const manual = el('a', { class: 'btn btn-ghost small', href: fileUrl(shipmentId, doc.id, false) }, 'Open the file and check it by hand');
    startReview(body, { kind: 'vault', shipmentId, documentId: doc.id }, (review, reused) => showVaultReview(body, shipmentId, doc, review, reused), manual);
  }

  function showVaultReview(body, shipmentId, doc, review, reused) {
    const result = review.result || {};
    const viewer = doc.mime === 'application/pdf'
      ? el('iframe', { class: 'doc-viewer', src: fileUrl(shipmentId, doc.id, true), title: `Original: ${doc.filename}` })
      : el('img', { class: 'doc-viewer', src: fileUrl(shipmentId, doc.id, true), alt: `Original: ${doc.filename}` });
    const form = el('form', { class: 'doc-review-form', autocomplete: 'off' });
    const counts = { ok: 0, warn: 0, bad: 0, unknown: 0 };
    const confirmed = review.status === 'confirmed';
    for (const row of result.rows || []) {
      counts[row.level] = (counts[row.level] || 0) + 1;
      let input;
      if (row.key === 'signedByConsignee') {
        input = el('select', { name: row.key }, [['', 'Not sure'], ['true', 'Yes, signed or stamped'], ['false', 'No signature']].map(([value, label]) => el('option', { value }, label)));
        input.value = row.value === true ? 'true' : row.value === false ? 'false' : '';
      } else if (row.key === 'notes' || row.key === 'goods') {
        input = el('textarea', { name: row.key, rows: '2', maxlength: '300' });
        input.value = row.value ?? '';
      } else {
        input = el('input', { name: row.key, maxlength: '300' });
        input.value = row.value ?? '';
      }
      if (confirmed) input.disabled = true;
      const controls = [input];
      if (row.key === 'grossWeight') {
        const unit = el('select', { name: 'weightUnit', 'aria-label': 'Weight unit' }, [['', 'unit?'], ['kg', 'kg'], ['t', 't'], ['lb', 'lb']].map(([value, label]) => el('option', { value }, label)));
        unit.value = ['kg', 't', 'lb'].includes(row.unit) ? row.unit : '';
        if (confirmed) unit.disabled = true;
        controls.push(unit);
      }
      const sure = row.confidence === null ? 'unknown' : `${Math.round(row.confidence * 100)}% sure`;
      form.append(el('label', { class: `review-row level-${row.level}`, 'data-field': row.key }, [
        el('span', { class: 'review-label' }, [el('strong', { text: row.label }), el('small', { class: 'review-sure', text: sure })]),
        el('span', { class: 'review-input' }, controls),
        row.check && row.check.load !== null && row.check.load !== undefined ? el('small', { class: 'muted', text: `On the load: ${row.check.load}` }) : null,
        row.hint ? el('small', { class: 'review-hint', text: row.hint }) : null
      ]));
    }
    const message = el('p', { class: 'shipment-form-message', role: 'status' });
    const save = el('button', { class: 'btn btn-primary small', type: 'submit', disabled: confirmed }, confirmed ? 'Saved' : 'Save');
    const discard = el('button', { class: 'btn btn-ghost small', type: 'button', disabled: confirmed }, 'Discard');
    const again = el('button', { class: 'btn btn-ghost small', type: 'button' }, 'Read again');
    discard.addEventListener('click', async () => {
      try {
        await api('POST', `/api/ai/reviews/${review.id}/discard`);
        notify('Discarded. Nothing was saved.', 'ok');
        closeModal();
      } catch (error) {
        message.textContent = error.message;
      }
    });
    again.addEventListener('click', () => startReview(body, { kind: 'vault', shipmentId, documentId: doc.id, force: true }, (next) => showVaultReview(body, shipmentId, doc, next, false)));
    form.append(el('div', { class: 'tracking-form-footer' }, [message, el('span', { class: 'message-actions' }, [again, discard, save])]));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      save.disabled = true;
      const fields = {};
      for (const element of form.elements) if (element.name) fields[element.name] = element.value;
      try {
        const saved = await api('POST', `/api/ai/reviews/${review.id}/confirm`, { fields });
        notify(`Saved. ${saved.comparison?.mismatches ? `${saved.comparison.mismatches} difference(s) from the load.` : 'It matches the load.'}`, 'ok');
        closeModal();
        if (typeof loadDocuments === 'function') loadDocuments(shipmentId);
      } catch (error) {
        message.textContent = error.message;
        (error.data?.fields || []).forEach((key) => form.querySelector(`[data-field="${key}"]`)?.classList.add('level-bad'));
        save.disabled = false;
      }
    });
    const mismatches = (result.comparison?.checks || []).filter((check) => check.status === 'mismatch');
    const summary = el('div', { class: 'review-summary', 'data-state': 'success' }, [
      el('p', {}, [
        el('span', { class: 'chip level-ok', text: `${counts.ok || 0} sure` }), ' ',
        el('span', { class: 'chip level-warn', text: `${counts.warn || 0} to check` }), ' ',
        el('span', { class: 'chip level-bad', text: `${counts.bad || 0} wrong or unsure` }), ' ',
        el('span', { class: 'chip level-unknown', text: `${counts.unknown || 0} unknown` })
      ]),
      el('small', { class: 'muted', text: `Yellow: less than ${Math.round((result.threshold || 0.85) * 100)}% sure. Red: below 50% or not matching the load. "unknown": the reader gave no certainty.${reused ? ' This is the reading made before for the same file (no new AI call).' : ''}${confirmed ? ` Saved by ${review.confirmedByName || 'a person'}.` : ''}` }),
      mismatches.length ? el('ul', { class: 'review-mismatches' }, mismatches.map((check) => el('li', { class: 'warn-line', text: `${check.label}: paper "${check.document ?? '—'}", load "${check.load ?? '—'}"${check.hint ? ` — ${check.hint}` : ''}` }))) : null
    ]);
    body.replaceChildren(summary, el('div', { class: 'doc-review' }, [el('div', { class: 'doc-review-original' }, viewer), form]));
  }

  // From the load window: one readable document opens at once; several ask which; none says so.
  async function analyseForShipment(shipmentId) {
    const body = openModal('Analyse document', 'A document on this load, read by VAULT and compared with the load.');
    state.loading(body, 'Looking for documents…');
    let docs;
    try {
      docs = (await api('GET', `/api/shipments/${encodeURIComponent(shipmentId)}/documents`)).documents.filter((doc) => READABLE.includes(doc.type));
    } catch (error) {
      return state.error(body, error.message);
    }
    if (!docs.length) return state.empty(body, 'No CMR, proof of delivery, B/L, AWB or rail note on this load yet. Upload one under Documents.');
    if (docs.length === 1) return analyseDocument(shipmentId, docs[0]);
    body.replaceChildren(el('ul', { class: 'doc-choice' }, docs.map((doc) => el('li', {}, el('button', {
      class: 'btn btn-ghost small', type: 'button', onclick: () => analyseDocument(shipmentId, doc)
    }, `${TYPE_LABELS[doc.type] || doc.type} · ${doc.filename}`)))));
  }

  // FLOW: an order text → a draft for a NEW load (opened in the New Shipment form; Create is pressed there).
  function analyseOrderText(prefill = '') {
    const body = openModal('Analyse order text', 'FLOW reads a customer\'s message and makes a DRAFT for a new load. Nothing is created until you press Create in the form.');
    const text = el('textarea', { rows: '8', maxlength: '4000', placeholder: 'Paste the customer\'s email or message' });
    text.value = prefill;
    const manual = el('button', { class: 'btn btn-ghost small', type: 'button', onclick: () => { closeModal(); window.openShipmentModal?.({}, { emailText: text.value }); } }, 'Fill the form by hand');
    const go = el('button', { class: 'btn btn-primary small', type: 'button' }, 'Analyse');
    go.addEventListener('click', () => {
      if (!text.value.trim()) return state.empty(body, 'Paste the order text first.');
      const source = text.value;
      startReview(body, { kind: 'flow', text: source }, (review, reused) => showFlowReview(body, review, reused), manual);
    });
    body.replaceChildren(el('label', { class: 'span-2' }, ['Order text', text]), el('div', { class: 'tracking-form-footer' }, [el('small', { class: 'muted', text: 'At most 4000 characters. A long email in Inbox & tasks is read in parts there.' }), el('span', { class: 'message-actions' }, [manual, go])]));
  }

  function showFlowReview(body, review, reused) {
    const result = review.result || {};
    const draft = result.draft || {};
    const missing = new Set(result.missing || []);
    const rows = Object.entries(FLOW_LABELS).map(([key, label]) => {
      const value = draft[key];
      const level = missing.has(key) ? 'bad' : (value === null || value === undefined ? 'unknown' : 'ok');
      const input = el('input', { name: key, 'aria-label': label });
      input.value = value ?? '';
      return el('label', { class: `review-row level-${level}`, 'data-field': key }, [
        el('span', { class: 'review-label' }, [el('strong', { text: label }), el('small', { class: 'review-sure', text: missing.has(key) ? 'missing' : (value === null || value === undefined ? 'unknown' : 'found') })]),
        el('span', { class: 'review-input' }, input)
      ]);
    });
    const form = el('form', { class: 'doc-review-form' }, rows);
    const useDraft = el('button', { class: 'btn btn-primary small', type: 'submit' }, 'Open as a new load');
    form.append(el('div', { class: 'tracking-form-footer' }, [el('small', { class: 'muted', text: 'Opens the New Shipment form with these values. Nothing is created until you press Create there.' }), useDraft]));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = {};
      for (const element of form.elements) if (element.name && element.value.trim()) values[element.name] = element.value.trim();
      closeModal();
      window.openShipmentModal?.(values, { missing: Object.keys(FLOW_LABELS).filter((key) => ['customer', 'origin', 'destination', 'pickup', 'delivery', 'weight', 'equipment'].includes(key) && !values[key]), emailText: result.sourceText || '' });
    });
    const notes = [...(result.notes || []).map((note) => el('li', { class: 'warn-line', text: note })), ...(result.questions || []).map((question) => el('li', { text: `Ask the customer: ${question}` }))];
    body.replaceChildren(
      el('div', { class: 'review-summary', 'data-state': 'success' }, [
        el('small', { class: 'muted', text: `Confidence: ${result.confidence === null || result.confidence === undefined ? 'unknown' : `${Math.round(result.confidence * 100)}%`}. Red: needed for a load but not in the text.${reused ? ' Same text as before: no new AI call.' : ''}` }),
        notes.length ? el('ul', {}, notes) : null
      ]),
      el('div', { class: 'doc-review' }, [el('pre', { class: 'doc-source-text', text: result.sourceText || '' }), form])
    );
  }

  /* ---------- 2. Delay & risk ---------- */
  const SEVERITY = { high: 'Urgent', medium: 'Soon', low: 'Note' };
  async function delayRisk(shipmentId) {
    const body = openModal('Delay & risk', 'SENTINEL\'s checks for this load, with its last GPS position. Nothing on the load is changed.');
    state.loading(body, 'Checking…');
    let data;
    try {
      data = await api('GET', `/api/shipments/${encodeURIComponent(shipmentId)}/risk`);
    } catch (error) {
      return state.error(body, error.message);
    }
    const parts = [];
    const gps = data.gps;
    parts.push(el('div', { class: 'card risk-gps', 'data-gps': gps.status }, gps.status === 'no_data'
      ? [el('strong', { text: 'GPS: no data' }), el('p', { class: 'muted', text: gps.text }), data.lastReported ? el('p', { class: 'muted', text: `Last position reported by a person: ${data.lastReported}` }) : null]
      : [el('strong', { text: `GPS: ${gps.status === 'fresh' ? 'live' : 'old'} position` }), el('p', { class: 'muted', text: `${gps.lat.toFixed(4)}, ${gps.lng.toFixed(4)} · ${gps.ageHours === null ? 'time unknown' : `${gps.ageHours} h ago`}` })]));
    parts.push(el('p', { class: 'muted', 'data-route': data.route.status, text: data.route.status === 'checked'
      ? `Off-route check: about ${data.route.offRouteKm} km from the road (warning above ${data.route.limitKm} km).`
      : `Off-route check: no data. ${data.route.text}` }));
    if (data.legs.length) {
      parts.push(el('ul', { class: 'risk-list' }, data.legs.map((leg) => el('li', { class: leg.issues.length ? 'risk-medium' : '' }, [
        el('strong', { text: `Leg ${leg.sequence} · ${leg.mode.toLowerCase().replace('_', ' ')} · ${leg.status}` }),
        el('small', { class: 'muted', text: leg.issues.length ? leg.issues.map((issue) => issue.text).join('; ') : `On plan${leg.lastLocation ? ` · last at ${leg.lastLocation}` : ' · no position yet'}` })
      ]))));
    }
    if (!data.risks.length && !data.legs.some((leg) => leg.issues.length)) parts.push(el('p', { class: 'ok-line', 'data-state': 'empty', text: 'No risk found for this load right now.' }));
    for (const risk of data.risks) {
      const follow = hasPermission('shipments:status') ? el('button', { class: 'btn btn-ghost small', type: 'button' }, 'Create follow-up task') : null;
      follow?.addEventListener('click', async () => {
        follow.disabled = true;
        try {
          const done = await api('POST', `/api/shipments/${encodeURIComponent(shipmentId)}/risk/task`, { type: risk.type });
          notify(done.created ? 'Task created in Inbox & tasks.' : 'This task already exists.', 'ok');
        } catch (error) {
          notify(error.message, 'error');
          follow.disabled = false;
        }
      });
      parts.push(el('div', { class: `risk-item risk-${risk.severity}`, 'data-risk': risk.type }, [
        el('span', { class: 'risk-level', text: SEVERITY[risk.severity] || risk.severity }), el('strong', { text: risk.title }), el('p', { class: 'muted', text: risk.advice }), follow
      ]));
    }
    body.replaceChildren(...parts);
  }

  /* ---------- 3. Prepare message ---------- */
  async function prepareMessage(shipmentId) {
    const body = openModal('Prepare message', 'RELAY drafts it from the load. You check the preview; nothing is sent until you confirm.');
    const recipient = el('select', { name: 'recipient' }, [el('option', { value: 'customer' }, 'Customer'), el('option', { value: 'carrier' }, 'Carrier')]);
    const purpose = el('select', { name: 'purpose' });
    const channel = el('select', { name: 'channel' });
    const text = el('textarea', { name: 'body', rows: '5', maxlength: '1000' });
    const message = el('p', { class: 'shipment-form-message', role: 'status' });
    const send = el('button', { class: 'btn btn-primary small', type: 'submit' }, 'Send…');
    const copy = el('button', { class: 'btn btn-ghost small', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(text.value); notify('Copied. Send it from your own phone.', 'ok'); } catch (_) { notify('Copy failed: select the text and copy it.', 'error'); } } }, 'Copy text');
    const fillPurposes = () => purpose.replaceChildren(...RELAY_PURPOSES[recipient.value].map(([value, label]) => el('option', { value }, label)));
    let channels = [];
    const draft = async () => {
      message.textContent = 'RELAY is drafting…';
      try {
        const answer = (await api('POST', `/api/shipments/${encodeURIComponent(shipmentId)}/messages/draft`, { recipient: recipient.value, purpose: purpose.value })).draft;
        text.value = answer.body;
        channels = answer.channels || [];
        channel.replaceChildren(...(channels.length ? channels : ['none']).map((value) => el('option', { value, disabled: value === 'none' }, value === 'none' ? 'Not connected — copy the text instead' : (value === 'whatsapp' ? 'WhatsApp' : 'SMS'))));
        send.disabled = !channels.length;
        message.textContent = channels.length ? '' : 'Messaging (Twilio) is not connected: copy the text and send it yourself.';
      } catch (error) {
        message.textContent = error.message;
      }
    };
    recipient.addEventListener('change', () => { fillPurposes(); draft(); });
    purpose.addEventListener('change', draft);
    fillPurposes();
    const form = el('form', { class: 'tracking-form message-form' }, [
      el('label', {}, ['To', recipient]), el('label', {}, ['About', purpose]), el('label', {}, ['Send by', channel]),
      el('label', { class: 'span-2' }, ['Message (you can edit it)', text]),
      el('div', { class: 'tracking-form-footer span-2' }, [message, el('span', { class: 'message-actions' }, [copy, send])])
    ]);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!text.value.trim() || !channels.includes(channel.value)) return;
      // The final preview: who, how and what. Only a person's "OK" sends it.
      if (!window.confirm(`Send to the ${recipient.value} by ${channel.value === 'whatsapp' ? 'WhatsApp' : 'SMS'}?\n\n${text.value.trim()}`)) return;
      send.disabled = true;
      try {
        await api('POST', `/api/shipments/${encodeURIComponent(shipmentId)}/messages`, { recipient: recipient.value, channel: channel.value, body: text.value.trim() });
        notify('Message sent.', 'ok');
        closeModal();
        if (typeof renderMessageList === 'function') renderMessageList(shipmentId);
      } catch (error) {
        message.textContent = error.message;
        send.disabled = false;
      }
    });
    body.replaceChildren(form);
    draft();
  }

  /* ---------- where the buttons are ---------- */
  function applyBar() {
    const aiOk = window.VeyraConfig?.ai?.enabled && window.VeyraAi?.allowed?.() && window.VeyraModules?.isOn?.('vault_ai') !== false;
    document.getElementById('actAnalyse')?.classList.toggle('hidden', !(aiOk && hasPermission('shipments:document')));
    document.getElementById('actRisk')?.classList.toggle('hidden', !hasPermission('shipments:read'));
    document.getElementById('actMessage')?.classList.toggle('hidden', !hasPermission('shipments:message'));
    const flowOk = window.VeyraConfig?.ai?.enabled && window.VeyraAi?.allowed?.();
    document.getElementById('actAnalyseOrder')?.classList.toggle('hidden', !(flowOk && hasPermission('shipments:create')));
  }
  function bind() {
    const current = () => (typeof detailsShipmentId !== 'undefined' ? detailsShipmentId : null);
    document.getElementById('actAnalyse')?.addEventListener('click', () => current() && analyseForShipment(current()));
    document.getElementById('actRisk')?.addEventListener('click', () => current() && delayRisk(current()));
    document.getElementById('actMessage')?.addEventListener('click', () => current() && prepareMessage(current()));
    document.getElementById('actAnalyseOrder')?.addEventListener('click', () => analyseOrderText());
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  window.VeyraActions = { analyseDocument, analyseForShipment, analyseOrderText, delayRisk, prepareMessage, applyBar, closeModal, READABLE };
})();
