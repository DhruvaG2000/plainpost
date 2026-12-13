import { mountComposer } from './editor.js';

export function mountPatchSeries({ api, styledBody, escape, viewDemoSent, openFolders, connectTransport }) {
  const $ = selector => document.querySelector(selector);
  const dialog = $('#patch-series-dialog'), previewDialog = $('#series-preview-dialog');
  const editForm = $('#series-edit'), loadForm = $('#series-load');
  const selector = $('#series-message'), send = $('#confirm-series');
  const editStatus = $('#series-edit-status'), sendStatus = $('#series-send-status');
  const draftFields = ['to', 'cc', 'subject'];
  let demo = false, git = false, ready = false, hostFiles = false;
  const transport = () => git ? 'git send-email' : 'b4 relay';
  let draft = null, preview = null, selected = 0, busy = false, attempted = false;
  const editor = mountComposer($('#series-body'), {
    change: () => { if (draft) draft.messages[selected].body = editor.getValue(); },
    review: () => editForm.requestSubmit(),
    highlight: $('#series-highlight'),
    vim: $('#series-vim'),
    vimStatus: $('#series-vim-status')
  });

  function status(element, text, error = false) {
    element.textContent = text;
    element.classList.toggle('error', error);
  }

  function setBusy(value) {
    busy = value;
    for (const element of document.querySelectorAll('#series-load input, #series-load button, #load-demo-series, #series-edit input, #series-edit select, #series-edit button, #patch-series-dialog .dialog-heading button, #series-preview-dialog button')) {
      element.disabled = value;
    }
    editor.setOption('readOnly', busy);
    send.disabled = value || attempted;
    $('#review-series').disabled = value || attempted || !ready;
  }

  async function run(element, label, action) {
    if (busy) return;
    setBusy(true);
    status(element, label);
    try { await action(); }
    catch (error) { status(element, error.message, true); }
    finally { setBusy(false); }
  }

  function showMessage(index) {
    selected = index;
    const message = draft.messages[index];
    for (const field of draftFields) $(`#series-message-${field}`).value = message[field];
    $('#series-source').textContent = message.filename;
    editor.setValue(message.body);
    editor.clearHistory();
    editor.refresh();
  }

  function applyRecipients(local, common) {
    return [local.trim(), common.trim()].filter(Boolean).join(', ');
  }

  function renderPreview({ messages, commonRecipients }) {
    $('#series-preview-title').textContent = `Review ${messages.length} ${messages.length === 1 ? 'message' : 'messages'} for ${demo ? 'the demo mailbox' : transport()}`;
    $('#series-common-recipients').textContent = ['to', 'cc'].filter(field => commonRecipients[field].length)
      .map(field => `${field === 'to' ? 'To' : 'Cc'}: ${commonRecipients[field].join(', ')}`).join('\n') || 'None';
    $('#series-preview').innerHTML = messages.map((message, i) => {
      const boundary = message.raw.indexOf('\n\n');
      const headers = message.raw.slice(0, boundary);
      const body = message.raw.slice(boundary + 2);
      const addresses = headers.match(/^(?:From|To|Cc|In-Reply-To):.*(?:\n[ \t].*)*/gm) || [];
      return `<details class="series-message-preview"${i === 0 ? ' open' : ''}>
        <summary>${escape(message.subject)} <span class="muted">${escape(message.filename)}</span></summary>
        <div class="series-addresses">${addresses.map(line => `<div>${escape(line.replace(/\n[ \t]+/g, ' '))}</div>`).join('')}</div>
        <pre class="mail-body">${styledBody(body)}</pre>
        <details><summary>Full message headers</summary><pre class="series-headers">${escape(headers)}</pre></details>
      </details>`;
    }).join('');
  }

  async function loadDraft(path) {
    const endpoint = hostFiles && !demo ? 'import' : 'load';
    draft = await api('/api/patch-series/' + endpoint, {
      method: 'POST', body: JSON.stringify({ path })
    });
    preview = null;
    attempted = false;
    $('#series-path').value = path || '';
    const cover = !demo && draft.messages[0].sequence?.number === 0 ? draft.messages[0] : null;
    for (const field of ['to', 'cc']) {
      $(`#series-${field}`).value = cover?.[field] || '';
      if (cover) cover[field] = '';
    }
    const signoffs = $('#series-signoffs');
    signoffs.replaceChildren(...draft.signoffs.map(email => new Option(email)));
    $('#series-signoff-tools').hidden = !draft.signoffs.length;
    selector.replaceChildren(...draft.messages.map(({ subject }, i) => new Option(subject, i)));
    editForm.hidden = false;
    showMessage(0);
    const missing = !$('#series-to').value.trim() && draft.messages.some(message => !message.to.trim());
    status(editStatus, missing ? 'Add a To address to any message without one, or enter a shared To address above.' : '');
    setBusy(busy);
  }

  loadForm.addEventListener('submit', event => {
    event.preventDefault();
    run(editStatus, 'Reading local patches…', () => loadDraft($('#series-path').value.trim()));
  });
  $('#browse-series').addEventListener('click', () => openFolders('Import this folder', loadDraft, $('#series-path').value.trim()));
  $('#load-demo-series').addEventListener('click', () => run(editStatus, 'Loading sample patches…', () => loadDraft()));
  $('#series-connect').addEventListener('click', connectTransport);
  for (const field of ['to', 'cc']) {
    $(`#series-signoff-${field}`).addEventListener('click', () => {
      const common = $(`#series-${field}`);
      common.value = applyRecipients(common.value, $('#series-signoffs').value);
      common.focus();
    });
  }

  selector.addEventListener('change', () => showMessage(Number(selector.value)));
  for (const field of draftFields) {
    $(`#series-message-${field}`).addEventListener('input', event => {
      draft.messages[selected][field] = event.target.value;
      if (field === 'subject') selector.options[selected].textContent = event.target.value;
    });
  }

  editForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!draft || attempted || !ready) return;
    run(editStatus, 'Preparing the outgoing messages…', async () => {
      const allTo = $('#series-to').value, allCc = $('#series-cc').value;
      const messages = draft.messages.map(({ to, cc, subject, body }) => ({
        to: applyRecipients(to, allTo), cc: applyRecipients(cc, allCc), subject, body
      }));
      preview = await api('/api/patch-series/preview', {
        method: 'POST', body: JSON.stringify({ id: draft.id, messages })
      });
      renderPreview(preview);
      send.textContent = demo ? 'Send series in demo' : `Send ${preview.messages.length === 1 ? 'message' : 'series'} through ${transport()}`;
      status(editStatus, '');
      status(sendStatus, '');
      $('#back-to-patches').textContent = 'Keep editing';
      previewDialog.showModal();
    }).then(() => { if (previewDialog.open) $('#back-to-patches').focus(); });
  });

  send.addEventListener('click', () => {
    if (!preview || attempted) return;
    run(sendStatus, demo ? 'Sending to the demo mailbox…' : 'Sending the reviewed messages through ' + transport() + '…', async () => {
      attempted = true;
      const result = await api('/api/patch-series/send', {
        method: 'POST', body: JSON.stringify({ id: preview.id })
      });
      if (demo) {
        const view = document.createElement('button');
        view.type = 'button';
        view.textContent = 'View in Sent';
        view.addEventListener('click', () => {
          previewDialog.close();
          dialog.close();
          viewDemoSent();
        });
        status(sendStatus, `Saved ${result.count} messages to Demo Sent. `);
        sendStatus.append(view);
        status(editStatus, 'Series sent in the demo. Load the sample series to start a new draft.');
      } else {
        const root = preview.messages[0].messageId.slice(1, -1);
        const link = document.createElement('a');
        link.href = `https://lore.kernel.org/r/${encodeURIComponent(root)}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Find on lore';
        status(sendStatus, `${transport()} accepted ${result.count} ${result.count === 1 ? 'message' : 'messages'}. `);
        sendStatus.append(link);
        status(editStatus, 'Submission accepted. Load a patch file or directory to start a new draft.');
      }
      $('#back-to-patches').textContent = 'Done';
    }).then(() => {
      if (sendStatus.classList.contains('error')) {
        status(editStatus, sendStatus.textContent, true);
        $('#back-to-patches').textContent = 'Back to patches';
      }
    });
  });

  for (const element of [dialog, previewDialog]) {
    element.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  }
  $('#close-patch-series').addEventListener('click', () => dialog.close());
  for (const button of [$('#close-series-preview'), $('#back-to-patches')]) {
    button.addEventListener('click', () => previewDialog.close());
  }
  return {
    update(provider, allowHostFiles) {
      const wasDemo = demo;
      demo = provider === 'demo';
      git = provider === 'git';
      ready = demo || git || provider === 'b4';
      hostFiles = allowHostFiles;
      if (wasDemo !== demo) {
        draft = null;
        preview = null;
        attempted = false;
        editForm.hidden = true;
        $('#series-path').value = '';
        status(editStatus, '');
      }
      loadForm.hidden = demo;
      $('#browse-series').hidden = !hostFiles;
      $('#series-demo-load').hidden = !demo;
      $('#series-load .muted').hidden = git;
      $('#series-connect').hidden = ready;
      $('#review-series').hidden = !ready;
      $('#patch-series-title').textContent = demo ? 'Draft patches in the demo' : 'Draft patches';
      $('#series-preview-note').textContent = demo
        ? 'These messages will be saved together in Demo Sent.'
        : git ? 'Git sends these reviewed messages using host-side SMTP authentication. A failed series may have been partially delivered; check before retrying.'
          : 'Plainpost signs these messages after confirmation. The relay may rewrite the From header for delivery.';
      setBusy(busy);
    },
    open() {
      if (!dialog.open) dialog.showModal();
      editor.refresh();
    }
  };
}
