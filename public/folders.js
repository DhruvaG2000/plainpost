export function mountFolders({ api }) {
  const $ = selector => document.querySelector(selector);
  const dialog = $('#folder-dialog'), input = $('#folder-path'), status = $('#folder-status');
  const list = $('#folder-list'), select = $('#select-folder'), parent = $('#folder-parent');
  const go = $('#folder-go'), result = $('#folder-result');
  let current, choose, busy = false;

  async function run(action) {
    if (busy) return;
    busy = true;
    for (const button of dialog.querySelectorAll('button')) button.disabled = true;
    input.disabled = true;
    status.textContent = '';
    try { await action(); }
    catch (error) { status.textContent = error.message; }
    finally {
      busy = false;
      const finished = !result.hidden;
      for (const button of dialog.querySelectorAll('button')) button.disabled = false;
      for (const control of [input, go, select, parent]) control.disabled = finished;
      select.disabled ||= !current || current.path !== input.value;
      parent.disabled ||= !current || current.path === current.parent;
    }
  }

  function browse(path) {
    const focused = list.contains(document.activeElement);
    return run(async () => {
      current = await api('/api/host/directories', { method: 'POST', body: JSON.stringify({ path }) });
      input.value = current.path;
      list.replaceChildren(...current.directories.map(({ name, path }) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = name + '/';
        button.addEventListener('click', () => browse(path));
        const item = document.createElement('li');
        item.append(button);
        return item;
      }));
      status.textContent = current.limited ? 'Showing up to 1,000 folders. Enter a path to open another.' : current.directories.length ? '' : 'No subfolders.';
    }).then(() => { if (focused) input.focus(); });
  }

  $('#folder-form').addEventListener('submit', event => {
    event.preventDefault();
    browse(input.value || undefined);
  });
  input.addEventListener('input', () => { select.disabled = current?.path !== input.value; });
  parent.addEventListener('click', () => browse(current.parent));
  select.addEventListener('click', () => run(async () => {
    const saved = await choose(current.path);
    if (!saved) { dialog.close(); return; }
    $('#folder-saved').textContent = `Saved ${saved.archive} in ${saved.checkout}`;
    $('#folder-command').textContent = saved.command || '';
    $('#folder-apply').hidden = !saved.command;
    $('#folder-notes').textContent = saved.notes || '';
    $('#folder-notes').hidden = !saved.notes;
    status.textContent = saved.warning || '';
    result.hidden = false;
    list.replaceChildren();
  }));
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });

  return function openFolders(label, onSelect, start) {
    current = null;
    choose = onSelect;
    input.value = start || '';
    result.hidden = true;
    list.replaceChildren();
    select.textContent = label;
    dialog.showModal();
    browse(start || undefined);
  };
}
