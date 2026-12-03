/* =========================================================
   VEYRA — the three AI actions (step 2)
   1. Analyse document (FLOW + VAULT): the paper and the fields read from it side by side. Fields the reader is less
      than 85% sure of are yellow, unsure or contradicting the load red. Nothing is saved until the person presses Save.
   2. Check delay impact (SENTINEL + TRACE): how a late leg moves the legs after it (ETA, warehouse days, last-mile
      windows). The person confirms the warning; that creates one follow-up task.
   3. Prepare customer message (RELAY): a draft from the load's current state, edited by the person, sent only after
      they confirm Send (WhatsApp through the company's Twilio; e-mail opens the person's own mail program).
   The agents themselves are unchanged; this file only puts them behind three clear buttons.
   Relies on helpers from script.js: getAuthHeaders, hasPermission, notify, formatTimestamp.
   ========================================================= */
(function () {
  const READABLE = ['cmr', 'pod', 'bill_of_lading', 'air_waybill', 'rail_waybill'];
  const TYPE_LABELS = { cmr: 'CMR', pod: 'Proof of delivery', bill_of_lading: 'Bill of lading', air_waybill: 'Air waybill', rail_waybill: 'Rail note', other: 'Other' };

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
      throw error;
    }
    return data;
  }

  /* ---------- a modal window of its own ---------- */
  function openModal(title, subtitle) {
    closeModal();
    const body = el('div', { class: 'ai-action-body' });
    const close = el('button', { class: 'modal-close', type: 'button', 'aria-label': 'Close', onclick: closeModal }, '×');
    const card = el('section', { class: 'modal-card ai-action-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'aiActionTitle' }, [
      close,
      el('div', { class: 'shipment-form-heading' }, [el('span', { class: 'eyebrow', text: 'AI ACTION' }), el('h2', { id: 'aiActionTitle', text: title }), subtitle ? el('p', { text: subtitle }) : null]),
      body
    ]);
    const overlay = el('div', { class: 'ai-action-modal', id: 'aiActionModal', onclick: (event) => { if (event.target === overlay) closeModal(); } }, card);
    document.addEventListener('keydown', escape);
    document.body.append(overlay);
    close.focus();
    return body;
  }
  function escape(event) { if (event.key === 'Escape') closeModal(); }
  function closeModal() {
    document.getElementById('aiActionModal')?.remove();
    document.removeEventListener('keydown', escape);
  }
  const busy = (body, text) => body.replaceChildren(el('p', { class: 'muted ai-action-busy', text }));
  const failed = (body, error) => body.replaceChildren(el('p', { class: 'warn-line', text: error.message }));

  /* ---------- 1. analyse a document ---------- */
  const fileUrl = (shipmentId, docId, inline) => `/api/shipments/${encodeURIComponent(shipmentId)}/documents/${Number(docId)}/file${inline ? '?inline=1' : ''}`;

  async function analyzeDocument(shipmentId, doc) {
    const body = openModal(`Analyse document: ${doc.filename}`, `${TYPE_LABELS[doc.type] || doc.type} · the paper on the left, what was read on the right. Nothing is saved until you press Save.`);
    busy(body, 'VAULT is reading the document…');
    let result;
    try {
      result = await api('POST', `/api/shipments/${encodeURIComponent(shipmentId)}/documents/${Number(doc.id)}/analyze`);
    } catch (error) {
      return failed(body, error);
    }
    const viewer = doc.mime === 'application/pdf'
      ? el('iframe', { class: 'doc-viewer', src: fileUrl(shipmentId, doc.id, true), title: `Original: ${doc.filename}` })
      : el('img', { class: 'doc-viewer', src: fileUrl(shipmentId, doc.id, true), alt: `Original: ${doc.filename}` });
    const form = el('form', { class: 'doc-review-form', autocomplete: 'off' });
    const counts = { ok: 0, warn: 0, bad: 0, unknown: 0 };
    for (const row of result.rows) {
      counts[row.level] += 1;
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
      const controls = [input];
      if (row.key === 'grossWeight') {
        const unit = el('select', { name: 'weightUnit', 'aria-label': 'Weight unit' }, [['', 'unit?'], ['kg', 'kg'], ['t', 't'], ['lb', 'lb']].map(([value, label]) => el('option', { value }, label)));
        unit.value = ['kg', 't', 'lb'].includes(row.unit) ? row.unit : '';
        controls.push(unit);
      }
      const sure = row.confidence === null ? 'not rated' : `${Math.round(row.confidence * 100)}% sure`;
      form.append(el('label', { class: `review-row level-${row.level}`, 'data-field': row.key }, [
        el('span', { class: 'review-label' }, [el('strong', { text: row.label }), el('small', { class: 'review-sure', text: sure })]),
        el('span', { class: 'review-input' }, controls),
        row.check?.load !== null && row.check?.load !== undefined ? el('small', { class: 'muted', text: `On the load: ${row.check.load}` }) : null,
        row.hint ? el('small', { class: 'review-hint', text: row.hint }) : null
      ]));
    }
    const message = el('p', { class: 'shipment-form-message', role: 'status' });
    const save = el('button', { class: 'btn btn-primary small', type: 'submit' }, 'Save');
    const cancel = el('button', { class: 'btn btn-ghost small', type: 'button', onclick: closeModal }, 'Cancel');
    form.append(el('div', { class: 'tracking-form-footer' }, [message, el('span', { class: 'message-actions' }, [cancel, save])]));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      save.disabled = true;
      const fields = {};
      for (const element of form.elements) if (element.name) fields[element.name] = element.value;
      try {
        const saved = await api('PUT', `/api/shipments/${encodeURIComponent(shipmentId)}/documents/${Number(doc.id)}/confirm`, { fields });
        notify(`Saved. ${saved.comparison?.mismatches ? `${saved.comparison.mismatches} difference(s) from the load.` : 'It matches the load.'}`, 'ok');
        closeModal();
        if (typeof loadDocuments === 'function') loadDocuments(shipmentId);
        window.VeyraVault?.refresh?.();
      } catch (error) {
        message.textContent = error.message;
        (error.data?.fields || []).forEach((key) => form.querySelector(`[data-field="${key}"]`)?.classList.add('level-bad'));
        save.disabled = false;
      }
    });
    const summary = el('p', { class: 'review-summary' }, [
      el('span', { class: 'chip level-ok', text: `${counts.ok} sure` }), ' ',
      el('span', { class: 'chip level-warn', text: `${counts.warn} to check` }), ' ',
      el('span', { class: 'chip level-bad', text: `${counts.bad} wrong or unsure` }),
      el('small', { class: 'muted', text: ` Yellow: less than ${Math.round((result.threshold || 0.85) * 100)}% sure. Red: below 50% or not matching the load.` })
    ]);
    body.replaceChildren(summary, el('div', { class: 'doc-review' }, [el('div', { class: 'doc-review-original' }, viewer), form]));
  }

  // From the load window: one readable document opens at once; several ask which one.
  async function analyzeForShipment(shipmentId) {
    let docs;
    try {
      docs = (await api('GET', `/api/shipments/${encodeURIComponent(shipmentId)}/documents`)).documents.filter((doc) => READABLE.includes(doc.type));
    } catch (error) {
      return notify(error.message, 'error');
    }
    if (!docs.length) return notify('Upload a CMR, proof of delivery, B/L, AWB or rail note first (Documents, below).', 'info');
    if (docs.length === 1) return analyzeDocument(shipmentId, docs[0]);
    const body = openModal('Analyse document', 'Which document?');
    body.replaceChildren(el('ul', { class: 'doc-choice' }, docs.map((doc) => el('li', {}, el('button', {
      class: 'btn btn-ghost small', type: 'button', onclick: () => analyzeDocument(shipmentId, doc)
    }, `${TYPE_LABELS[doc.type] || doc.type} · ${doc.filename}`)))));
  }

  /* ---------- 2. delay impact ---------- */
  const shortTime = (value) => (value ? String(value).replace('T', ' ').slice(0, 16) : '—');

  async function delayImpact(shipmentId) {
    const body = openModal('Check delay impact', 'How a late leg moves the legs after it. Nothing is changed on the load.');
    busy(body, 'SENTINEL and TRACE are checking the legs…');
    let impact;
    try {
      impact = await api('GET', `/api/shipments/${encodeURIComponent(shipmentId)}/delay-impact`);
    } catch (error) {
      return failed(body, error);
    }
    const parts = [];
    if (!impact.multi) parts.push(el('p', { class: 'muted', text: 'This load has one leg. Delay impact matters for loads with several legs (sea, air, rail, warehouse, last mile); add legs in the load window.' }));
    if (!impact.delayed) parts.push(el('p', { class: 'ok-line', text: 'No leg is late now. The later legs are on plan.' }));
    else parts.push(el('p', { class: 'warn-line', text: `Leg ${impact.cause.sequence} (${impact.cause.mode.toLowerCase().replace('_', ' ')}) is about ${impact.cause.hours} h late: ${impact.cause.reason}.` }));
    parts.push(el('table', { class: 'impact-table' }, [
      el('thead', {}, el('tr', {}, ['Leg', 'Status', 'Planned pickup', 'Expected start', 'Planned delivery', 'Expected arrival', 'Shift'].map((label) => el('th', { text: label })))),
      el('tbody', {}, impact.legs.map((leg) => el('tr', { class: leg.isCause ? 'impact-cause' : (leg.endShiftHours || leg.startShiftHours ? 'impact-hit' : '') }, [
        el('td', { text: `${leg.sequence} · ${leg.mode.toLowerCase().replace('_', ' ')}` }), el('td', { text: leg.status }),
        el('td', { text: shortTime(leg.plannedPickup) }), el('td', { text: shortTime(leg.expectedStart) }),
        el('td', { text: shortTime(leg.plannedDelivery) }), el('td', { text: shortTime(leg.expectedEnd) }),
        el('td', { text: leg.endShiftHours ? `+${leg.endShiftHours} h` : (leg.startShiftHours ? `+${leg.startShiftHours} h start` : '—') })
      ])))
    ]));
    impact.warnings.forEach((warning) => parts.push(el('p', { class: 'warn-line', text: warning })));
    if (impact.delayed && hasPermission('shipments:status')) {
      const confirm = el('button', { class: 'btn btn-primary small', type: 'button' }, 'Confirm warning and create a follow-up task');
      confirm.addEventListener('click', async () => {
        confirm.disabled = true;
        try {
          const result = await api('POST', `/api/shipments/${encodeURIComponent(shipmentId)}/delay-impact/confirm`);
          notify(result.taskCreated ? 'Confirmed. A follow-up task is in Inbox & tasks.' : 'Confirmed. The follow-up task already exists.', 'ok');
          closeModal();
        } catch (error) {
          notify(error.message, 'error');
          confirm.disabled = false;
        }
      });
      parts.push(el('div', { class: 'tracking-form-footer' }, [el('small', { class: 'muted', text: 'No date is changed automatically. Update the legs yourself once you have agreed new times.' }), confirm]));
    }
    body.replaceChildren(...parts);
  }

  /* ---------- 3. customer message ---------- */
  function purposeFor(status) {
    if (status === 'Delivered') return 'delivered';
    if (status === 'Dispatched') return 'booking_confirmation';
    return 'status_update';
  }

  async function customerMessage(shipmentId) {
    const body = openModal('Prepare customer message', 'RELAY drafts it from the load\'s current state. Nothing is sent until you confirm.');
    busy(body, 'RELAY is drafting…');
    let shipment;
    let draft;
    try {
      shipment = await api('GET', `/api/shipments/${encodeURIComponent(shipmentId)}`);
      draft = (await api('POST', `/api/shipments/${encodeURIComponent(shipmentId)}/messages/draft`, { recipient: 'customer', purpose: purposeFor(shipment.status) })).draft;
    } catch (error) {
      return failed(body, error);
    }
    const whatsappOn = (draft.channels || []).includes('whatsapp');
    const channel = el('select', { name: 'channel' }, [
      el('option', { value: 'whatsapp', disabled: whatsappOn ? null : true }, whatsappOn ? 'WhatsApp (Twilio)' : 'WhatsApp — connect Twilio first'),
      el('option', { value: 'email' }, 'E-mail (opens your mail program)')
    ]);
    channel.value = whatsappOn ? 'whatsapp' : 'email';
    const text = el('textarea', { name: 'body', rows: '5', maxlength: '1000' });
    text.value = draft.body;
    const to = el('p', { class: 'muted' });
    const showTo = () => {
      to.textContent = channel.value === 'whatsapp'
        ? (shipment.customerPhone ? `To: ${shipment.customer} · ${shipment.customerPhone}` : 'The load has no customer phone. Add it with Edit load first.')
        : `To: ${shipment.customer} · the address is filled in your mail program.`;
    };
    showTo();
    channel.addEventListener('change', showTo);
    const message = el('p', { class: 'shipment-form-message', role: 'status' });
    const send = el('button', { class: 'btn btn-primary small', type: 'submit' }, 'Send');
    const form = el('form', { class: 'tracking-form message-form' }, [
      el('label', {}, ['Send by', channel]),
      to,
      el('label', { class: 'span-2' }, ['Message (you can edit it)', text]),
      el('div', { class: 'tracking-form-footer span-2' }, [message, el('span', { class: 'message-actions' }, [el('button', { class: 'btn btn-ghost small', type: 'button', onclick: closeModal }, 'Cancel'), send])])
    ]);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!text.value.trim()) return;
      const how = channel.value === 'whatsapp' ? `WhatsApp to ${shipment.customerPhone || 'the customer'}` : 'your mail program';
      if (!window.confirm(`Send this message to ${shipment.customer} by ${how}?`)) return;
      if (channel.value === 'email') {
        window.location.href = `mailto:?subject=${encodeURIComponent(`Load ${shipment.id}${shipment.reference ? ` (${shipment.reference})` : ''}`)}&body=${encodeURIComponent(text.value.trim())}`;
        notify('Opened in your mail program. Send it from there.', 'ok');
        return closeModal();
      }
      send.disabled = true;
      try {
        await api('POST', `/api/shipments/${encodeURIComponent(shipmentId)}/messages`, { recipient: 'customer', channel: 'whatsapp', body: text.value.trim() });
        notify('Message sent.', 'ok');
        closeModal();
        if (typeof renderMessageList === 'function') renderMessageList(shipmentId);
      } catch (error) {
        message.textContent = error.message;
        send.disabled = false;
      }
    });
    body.replaceChildren(form);
  }

  // Which of the three buttons this person sees: a button is shown only if the person may do it.
  function applyBar() {
    const aiOk = window.VeyraConfig?.ai?.enabled && window.VeyraAi?.allowed?.();
    document.getElementById('aiActAnalyze')?.classList.toggle('hidden', !(aiOk && hasPermission('shipments:document') && window.VeyraModules?.isOn?.('vault') !== false));
    document.getElementById('aiActDelay')?.classList.toggle('hidden', !hasPermission('shipments:read'));
    document.getElementById('aiActMessage')?.classList.toggle('hidden', !hasPermission('shipments:message'));
  }

  function bind() {
    const current = () => (typeof detailsShipmentId !== 'undefined' ? detailsShipmentId : null);
    document.getElementById('aiActAnalyze')?.addEventListener('click', () => current() && analyzeForShipment(current()));
    document.getElementById('aiActDelay')?.addEventListener('click', () => current() && delayImpact(current()));
    document.getElementById('aiActMessage')?.addEventListener('click', () => current() && customerMessage(current()));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  window.VeyraAiActions = { analyzeDocument, analyzeForShipment, delayImpact, customerMessage, applyBar, closeModal, READABLE };
})();
