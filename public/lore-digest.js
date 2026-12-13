import { loreListSlug } from './lists.js';

export function mountLoreDigest({ api, lists, importLore, escape, on }) {
  const $ = selector => document.querySelector(selector);
  const dialog = $('#digest-dialog'), choices = $('#digest-lists'), status = $('#digest-status');
  const refresh = $('#digest-refresh'), copy = $('#digest-copy'), copyText = $('#digest-text');
  const coverage = $('#digest-coverage'), results = $('#digest-results');
  const subject = $('#digest-subject'), patches = $('#digest-patches');
  const selected = new Set();
  const date = value => new Date(value).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  let feeds = [], threads = [], visible = [], loaded = false, fetching = false;

  function coverageLines() {
    return feeds.map(({ list, error, count, oldest, newest }) =>
      `${list}: ${error || (count ? `${count} messages · ${date(oldest)} to ${date(newest)}` : 'No recent messages.')}`);
  }

  function render() {
    const query = subject.value.trim().toLowerCase();
    visible = threads.filter(thread => (!patches.checked || thread.patch) && thread.subject.toLowerCase().includes(query));
    results.innerHTML = visible.map((thread, index) => `<li><button type="button" data-digest-thread="${index}">${escape(thread.subject)}</button><br><span class="muted">${escape(thread.author || 'Unknown author')} · ${date(thread.date)} · ${escape(thread.lists.join(', '))} · ${thread.count} in feed</span></li>`).join('');
    $('#digest-empty').hidden = !loaded || visible.length > 0;
    copy.disabled = !loaded;
    copyText.hidden = true;
  }

  on('#lore-digest-button', 'click', () => {
    const available = new Map();
    for (const list of lists) {
      const slug = loreListSlug(list.url);
      if (slug && !available.has(slug)) available.set(slug, list.name);
    }
    choices.innerHTML = [...available].map(([slug, name]) => `<label><input type="checkbox" value="${escape(slug)}" ${selected.has(slug) ? 'checked' : ''}> ${escape(name)}</label>`).join('');
    $('#digest-no-lists').hidden = !!available.size;
    refresh.disabled = !available.size || fetching;
    dialog.showModal();
  });
  on(choices, 'change', event => {
    const input = event.target;
    if (input.checked) selected.add(input.value);
    else selected.delete(input.value);
  });
  on('#digest-form', 'submit', async event => {
    event.preventDefault();
    if (refresh.disabled) return;
    const lists = [...choices.querySelectorAll('input:checked')].map(input => input.value);
    if (!lists.length || lists.length > 8) {
      status.textContent = 'Choose between one and eight mailing lists.';
      return;
    }
    refresh.disabled = true;
    fetching = true;
    status.textContent = 'Fetching recent messages from lore…';
    try {
      ({ coverage: feeds, threads } = await api('/api/lore/digest', { method: 'POST', body: JSON.stringify({ lists }) }));
      coverage.replaceChildren(...coverageLines().map(text => {
        const item = document.createElement('li');
        item.textContent = text;
        return item;
      }));
      loaded = true;
      render();
      status.textContent = `${threads.length} threads found across the available feeds.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      fetching = false;
      refresh.disabled = !choices.querySelector('input');
    }
  });
  on(subject, 'input', render);
  on(patches, 'change', render);
  on(copy, 'click', async () => {
    const text = ['Lore Digest (recent feed activity)', ...coverageLines(), '', ...visible.map(thread =>
      `${thread.subject}\n${thread.author || 'Unknown author'} · ${date(thread.date)} · ${thread.lists.join(', ')}\n${thread.url}\n`
    )].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = 'Digest copied.';
    } catch {
      copyText.value = text;
      copyText.hidden = false;
      copyText.select();
      status.textContent = 'Copy the selected text.';
    }
  });
  on(results, 'click', async event => {
    const button = event.target.closest('[data-digest-thread]');
    if (!button) return;
    button.disabled = true;
    status.textContent = 'Opening full thread from lore…';
    try {
      await importLore(visible[Number(button.dataset.digestThread)].url);
      status.textContent = '';
      dialog.close();
    } catch (error) {
      status.textContent = error.message;
    } finally { button.disabled = false; }
  });
}
