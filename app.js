const STORAGE_KEY = 'jdl-inventory-items';
const installButton = document.getElementById('installButton');
const inventoryBody = document.getElementById('inventoryBody');
const lowStockTotal = document.getElementById('lowStockTotal');
const totalItems = document.getElementById('totalItems');
const onlineStatus = document.getElementById('onlineStatus');
const lowStockFilter = document.getElementById('lowStockFilter');
const searchInput = document.getElementById('searchInput');
const form = document.getElementById('addItemForm');
const toast = document.getElementById('toast');
const storeName = document.getElementById('storeName');
const syncStatus = document.getElementById('syncStatus');
const authBtn = document.getElementById('authBtn');
let deferredPrompt;
let items = [];

// Remote sync state
let remoteEnabled = false;
let remoteDocRef = null;
let isApplyingRemote = false;
let remoteDebounceTimer = null;
let needsPush = false;
let swRegistration = null;
let remoteUnsub = null;
let lastRemoteUpdatedAt = 0;
const remoteBadge = document.getElementById('remoteBadge');
let isAdmin = false;
let viewerMode = false; // when true, no edits allowed
const ADMIN_USER = 'Jdl2026';
const ADMIN_PASSWORD = 'JDL@2026';
const ADMIN_KEY = 'jdl-admin';
const VIEWER_KEY = 'jdl-viewer-mode';
const adminLoginBtn = document.getElementById('adminLoginBtn');
const viewToggleBtn = document.getElementById('viewToggleBtn');

const createId = () => (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
  ? globalThis.crypto.randomUUID()
  : `item-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const defaultItems = [
  { id: createId(), name: 'Blue Denim Jeans', sku: 'APP-001', category: 'Apparel', quantity: 4, threshold: 5 },
  { id: createId(), name: 'Cotton T-Shirts', sku: 'APP-002', category: 'Apparel', quantity: 18, threshold: 10 },
  { id: createId(), name: 'Leather Belts', sku: 'ACC-001', category: 'Accessories', quantity: 2, threshold: 5 },
  { id: createId(), name: 'Sneaker Stock', sku: 'FTW-001', category: 'Footwear', quantity: 22, threshold: 15 }
];
const configWarning = document.getElementById('configWarning');

function updateAuthButtonVisibility() {
  const loggedIn = !!localStorage.getItem('jdl-user') || localStorage.getItem('jdl-admin') === 'true';
  if (authBtn) authBtn.style.display = loggedIn ? 'none' : 'inline-flex';
}

const formatCount = (value) => value.toLocaleString();
const formatDate = (ts) => {
  if (!ts) return '';
  try { return new Date(ts).toLocaleString(); } catch (e) { return ''; }
};

const saveItems = () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  // mark that we have local changes to push
  needsPush = true;
};

const pushRemoteDebounced = () => {
  if (!remoteEnabled || !remoteDocRef || isApplyingRemote) return;
  if (remoteDebounceTimer) clearTimeout(remoteDebounceTimer);
  remoteDebounceTimer = setTimeout(async () => {
    try {
      await remoteDocRef.set({ items, updatedAt: Date.now() });
      console.log('Pushed inventory to remote');
      needsPush = false;
    } catch (err) {
      console.warn('Failed pushing to remote', err);
      showToast('Cloud sync failed');
      needsPush = true;
    }
  }, 700);
};

async function attemptFlushRemote() {
  if (!remoteEnabled || !remoteDocRef) return;
  if (!navigator.onLine) return;
  if (!needsPush) return;
  try {
    await remoteDocRef.set({ items, updatedAt: Date.now() });
    needsPush = false;
    console.log('Flushed local changes to remote');
  } catch (err) {
    console.warn('Flush failed', err);
    needsPush = true;
  }
}

function showRemoteBadge() {
  if (!remoteBadge) return;
  remoteBadge.style.display = 'inline-block';
}

function clearRemoteBadge() {
  if (!remoteBadge) return;
  remoteBadge.style.display = 'none';
}

function initAuth(db) {
  const authBtn = document.getElementById('authBtn');
  const userDisplay = document.getElementById('userDisplay');

  const startListening = (user) => {
    if (!user) {
      // signed out
      userDisplay.textContent = '';
      syncStatus.textContent = 'Sync: local';
      remoteEnabled = false;
      if (remoteUnsub) { remoteUnsub(); remoteUnsub = null; }
      remoteDocRef = null;
      return;
    }
    userDisplay.textContent = user.email || user.uid;
    syncStatus.textContent = 'Sync: cloud';
    // store signed-in state locally so device remembers the login
    try {
      localStorage.setItem('jdl-user', JSON.stringify({ type: 'google', email: user.email || user.uid }));
      localStorage.setItem('jdl-uid', user.uid);
    } catch (e) {}
    // use per-user document path
    const uid = user.uid;
    remoteDocRef = db.collection('inventories').doc(uid);
    remoteEnabled = true;

    // detach old listener
    if (remoteUnsub) { remoteUnsub(); remoteUnsub = null; }

    // Subscribe to remote document changes
    remoteUnsub = remoteDocRef.onSnapshot((snap) => {
      if (!snap.exists) {
        // create initial doc from local
        remoteDocRef.set({ items, updatedAt: Date.now() }).catch(() => {});
        return;
      }
      const data = snap.data() || {};
      const remoteItems = data.items || [];
      const remoteUpdated = data.updatedAt || 0;
      // If remote is newer than last seen and not caused by our push, show badge
      if (remoteUpdated && remoteUpdated > lastRemoteUpdatedAt) {
        // detect whether remote changes will modify local
        const localMap = new Map(items.map(i => [i.id, i]));
        const remoteMap = new Map(remoteItems.map(i => [i.id, i]));
        let willChange = false;
        const ids = new Set([...localMap.keys(), ...remoteMap.keys()]);
        for (const id of ids) {
          const l = localMap.get(id);
          const r = remoteMap.get(id);
          if (!l && r) { willChange = true; break; }
          if (l && !r) { willChange = true; break; }
          if (l && r) {
            const lts = l.updatedAt || 0;
            const rts = r.updatedAt || 0;
            if (rts > lts) { willChange = true; break; }
          }
        }
        if (willChange) showRemoteBadge();
      }
      lastRemoteUpdatedAt = remoteUpdated;

      // Merge remote and local (last-writer-wins)
      isApplyingRemote = true;
      const localMap = new Map(items.map(i => [i.id, i]));
      const remoteMap = new Map(remoteItems.map(i => [i.id, i]));
      const mergedMap = new Map();
      const ids = new Set([...localMap.keys(), ...remoteMap.keys()]);
      for (const id of ids) {
        const local = localMap.get(id);
        const remote = remoteMap.get(id);
        if (local && remote) {
          const lts = local.updatedAt || 0;
          const rts = remote.updatedAt || 0;
          if (rts > lts) mergedMap.set(id, remote);
          else { mergedMap.set(id, local); needsPush = true; }
        } else if (remote && !local) mergedMap.set(id, remote);
        else if (local && !remote) { mergedMap.set(id, local); needsPush = true; }
      }
      items = Array.from(mergedMap.values());
      saveItems();
      renderInventory();
      isApplyingRemote = false;
      // attempt to flush local changes
      attemptFlushRemote();
    }, (err) => {
      console.warn('Remote listener error', err);
      showToast('Cloud sync listener failed');
    });
  };

  // Wire auth button: sign out only from the main page
  authBtn.addEventListener('click', async () => {
    const user = firebase.auth().currentUser;
    if (!user) {
      window.location.href = 'login.html';
      return;
    }
    await firebase.auth().signOut();
    localStorage.removeItem('jdl-user');
    localStorage.removeItem('jdl-uid');
    clearRemoteBadge();
    userDisplay.textContent = '';
    updateAuthButtonVisibility();
    window.location.href = 'login.html';
  });

  // listen for auth state changes
  firebase.auth().onAuthStateChanged((user) => {
    startListening(user);
    authBtn.textContent = 'Sign out';
    updateAuthButtonVisibility();
  });
}

function subscribeRemoteDoc(docRef, label) {
  if (!docRef) return;
  if (remoteUnsub) { remoteUnsub(); remoteUnsub = null; }
  remoteUnsub = docRef.onSnapshot((snap) => {
    if (!snap.exists) {
      docRef.set({ items, updatedAt: Date.now() }).catch(() => {});
      return;
    }
    const data = snap.data() || {};
    const remoteItems = data.items || [];
    const remoteUpdated = data.updatedAt || 0;
    if (remoteUpdated && remoteUpdated > lastRemoteUpdatedAt) {
      const localMap = new Map(items.map(i => [i.id, i]));
      const remoteMap = new Map(remoteItems.map(i => [i.id, i]));
      let willChange = false;
      const ids = new Set([...localMap.keys(), ...remoteMap.keys()]);
      for (const id of ids) {
        const l = localMap.get(id);
        const r = remoteMap.get(id);
        if (!l && r) { willChange = true; break; }
        if (l && !r) { willChange = true; break; }
        if (l && r) {
          const lts = l.updatedAt || 0;
          const rts = r.updatedAt || 0;
          if (rts > lts) { willChange = true; break; }
        }
      }
      if (willChange) showRemoteBadge();
    }
    lastRemoteUpdatedAt = remoteUpdated;

    isApplyingRemote = true;
    const localMap = new Map(items.map(i => [i.id, i]));
    const remoteMap = new Map(remoteItems.map(i => [i.id, i]));
    const mergedMap = new Map();
    const ids = new Set([...localMap.keys(), ...remoteMap.keys()]);
    for (const id of ids) {
      const local = localMap.get(id);
      const remote = remoteMap.get(id);
      if (local && remote) {
        const lts = local.updatedAt || 0;
        const rts = remote.updatedAt || 0;
        if (rts > lts) mergedMap.set(id, remote);
        else { mergedMap.set(id, local); needsPush = true; }
      } else if (remote && !local) mergedMap.set(id, remote);
      else if (local && !remote) { mergedMap.set(id, local); needsPush = true; }
    }
    items = Array.from(mergedMap.values());
    saveItems();
    renderInventory();
    isApplyingRemote = false;
    attemptFlushRemote();
  }, (err) => {
    console.warn('Remote listener error', err);
    showToast('Cloud sync listener failed');
  });
}

function loadAdminState() {
  try {
    isAdmin = localStorage.getItem(ADMIN_KEY) === 'true';
    viewerMode = localStorage.getItem(VIEWER_KEY) === 'true';
  } catch (e) { isAdmin = false; viewerMode = false; }
  // reflect UI
  if (isAdmin) {
    adminLoginBtn.textContent = 'Admin sign out';
    viewToggleBtn.style.display = 'inline-flex';
    viewToggleBtn.textContent = viewerMode ? 'View only: On' : 'View only: Off';
  } else {
    adminLoginBtn.textContent = 'Admin login';
    viewToggleBtn.style.display = 'none';
  }
  applyViewMode();
}

function saveAdminState() {
  try {
    localStorage.setItem(ADMIN_KEY, isAdmin ? 'true' : 'false');
    localStorage.setItem(VIEWER_KEY, viewerMode ? 'true' : 'false');
  } catch (e) {}
}

function setAdminSignedIn(signedIn) {
  isAdmin = !!signedIn;
  if (isAdmin) {
    adminLoginBtn.textContent = 'Admin sign out';
    viewToggleBtn.style.display = 'inline-flex';
  } else {
    adminLoginBtn.textContent = 'Admin login';
    viewToggleBtn.style.display = 'none';
    viewerMode = false;
  }
  saveAdminState();
  applyViewMode();
}

function applyViewMode() {
  // disable the add form and buttons when viewerMode true
  const inputs = form.querySelectorAll('input,button');
  for (const el of inputs) {
    // keep the export/import/search buttons enabled
    if (el.id === 'exportCsv' || el.id === 'importBtn' || el.id === 'searchInput') continue;
    if (el === adminLoginBtn || el === viewToggleBtn || el === document.getElementById('authBtn')) continue;
    el.disabled = !!viewerMode;
  }
  // re-render inventory so action buttons hide
  renderInventory();
}

// Admin login button handling (local fallback admin)
if (adminLoginBtn) {
  adminLoginBtn.addEventListener('click', async () => {
    if (!isAdmin) {
      const user = prompt('Admin username:');
      if (user === null) return;
      const pass = prompt('Admin password:');
      if (pass === null) return;
      if (String(user).trim() === ADMIN_USER && String(pass) === ADMIN_PASSWORD) {
        setAdminSignedIn(true);
        const userDisplay = document.getElementById('userDisplay');
        if (userDisplay) userDisplay.textContent = 'Admin(' + ADMIN_USER + ')';
        showToast('Admin signed in');
      } else {
        showToast('Invalid admin credentials');
      }
    } else {
      setAdminSignedIn(false);
      const userDisplay = document.getElementById('userDisplay');
      if (userDisplay) userDisplay.textContent = '';
      showToast('Admin signed out');
    }
  });
}

if (viewToggleBtn) {
  viewToggleBtn.addEventListener('click', () => {
    // only admin may toggle view mode
    if (!isAdmin) { showToast('Admin required to change view mode'); return; }
    viewerMode = !viewerMode;
    viewToggleBtn.textContent = viewerMode ? 'View only: On' : 'View only: Off';
    saveAdminState();
    applyViewMode();
    showToast('View mode ' + (viewerMode ? 'enabled' : 'disabled'));
  });
}

const loadItems = () => {
  const data = localStorage.getItem(STORAGE_KEY);
  if (data) {
    try {
      items = JSON.parse(data);
      return;
    } catch (error) {
      console.warn('Inventory load failed, resetting inventory.', error);
    }
  }
  items = [...defaultItems];
  saveItems();
};

// A SKU is low when quantity reaches or falls below its configured reorder point.
const isLowStock = (item) => Number(item.quantity) <= Number(item.threshold ?? 0);

const escapeHtml = (value) => String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":"&#39;", '"':'&quot;' })[char]);

const renderInventory = () => {
  const searchText = searchInput.value.trim().toLowerCase();
  const showOnlyLowStock = lowStockFilter.checked;
  const sortSelect = document.getElementById('sortSelect');
  const sortBy = sortSelect ? sortSelect.value : 'name';
  const filteredItems = items.filter((item) => {
    if (item.deleted) return false;
    const matchesSearch = [item.name, item.sku, item.category]
      .some((value) => String(value || '').toLowerCase().includes(searchText));
    return matchesSearch && (!showOnlyLowStock || isLowStock(item));
  });

  filteredItems.sort((a, b) => {
    if (sortBy === 'quantity') return Number(a.quantity) - Number(b.quantity);
    if (sortBy === 'updated') return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    return String(a.name || '').localeCompare(String(b.name || ''));
  });

  inventoryBody.innerHTML = filteredItems.length ? filteredItems.map((item) => {
    const low = isLowStock(item);
    return `
      <tr>
        <td><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.sku || 'No SKU')} · ${escapeHtml(item.category || 'Uncategorized')}</small></td>
        <td><strong>${formatCount(Number(item.quantity) || 0)}</strong><small>units available</small></td>
        <td>${formatCount(Number(item.threshold) || 0)}</td>
        <td><span class="status-badge ${low ? 'low' : 'ok'}">${low ? 'Reorder' : 'In stock'}</span></td>
        <td><small>${formatDate(item.updatedAt) || 'Not recorded'}</small></td>
        <td class="actions-col">
          ${viewerMode ? '<span style="color:#8b93a3;font-size:.78rem;">View only</span>' : `
          <div class="action-group">
            <button type="button" data-action="decrease" data-id="${escapeHtml(item.id)}" title="Decrease stock" aria-label="Decrease ${escapeHtml(item.name)} stock">−</button>
            <button type="button" data-action="increase" data-id="${escapeHtml(item.id)}" title="Increase stock" aria-label="Increase ${escapeHtml(item.name)} stock">＋</button>
            <button type="button" class="edit-action" data-action="edit" data-id="${escapeHtml(item.id)}">Edit</button>
            <button type="button" data-action="remove" data-id="${escapeHtml(item.id)}" title="Remove item" aria-label="Remove ${escapeHtml(item.name)}">×</button>
          </div>`}
        </td>
      </tr>
    `;
  }).join('') : '<tr><td colspan="6" style="text-align:center;color:#929aad;height:120px">No inventory matches this view.</td></tr>';

  const activeItems = items.filter(i => !i.deleted);
  totalItems.textContent = formatCount(activeItems.length);
  lowStockTotal.textContent = formatCount(activeItems.filter(isLowStock).length);
};

const showToast = (message) => {
  toast.textContent = message;
  toast.classList.add('show');
  window.setTimeout(() => toast.classList.remove('show'), 2400);
};

const updateItem = (id, modifier) => {
  items = items.map((item) => {
    if (item.id !== id) return item;
    const quantity = Math.max(0, item.quantity + modifier);
    const updated = { ...item, quantity, updatedAt: Date.now() };
    logChange(modifier > 0 ? 'increase' : 'decrease', updated);
    return updated;
  });
  saveItems();
  renderInventory();
  pushRemoteDebounced();
};

const removeItem = (id) => {
  // mark as deleted (tombstone) so removal can be propagated to other devices
  const idx = items.findIndex(i => i.id === id);
  if (idx === -1) return;
  const removed = { ...items[idx], deleted: true, updatedAt: Date.now() };
  items[idx] = removed;
  saveItems();
  renderInventory();
  showToast('Inventory item removed');
  logChange('remove', removed);
  pushRemoteDebounced();
};

inventoryBody.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  const action = button.dataset.action;
  const id = button.dataset.id;
  if (action === 'increase') updateItem(id, 1);
  if (action === 'decrease') updateItem(id, -1);
  if (action === 'remove') removeItem(id);
  if (action === 'edit') editItem(id);
});

// Edit item through an accessible modal-like prompt sequence with SKU/category support.
function editItem(id) {
  const item = items.find(i => i.id === id);
  if (!item) return;
  const name = prompt('Item name:', item.name);
  if (name === null) return;
  const sku = prompt('SKU:', item.sku || '');
  if (sku === null) return;
  const category = prompt('Category:', item.category || '');
  if (category === null) return;
  const quantityStr = prompt('Quantity:', String(item.quantity));
  if (quantityStr === null) return;
  const thresholdStr = prompt('Reorder point:', String(item.threshold));
  if (thresholdStr === null) return;
  const notes = prompt('Notes (optional):', item.notes || '');
  if (notes === null) return;
  const quantity = Math.max(0, Number(quantityStr) || 0);
  const threshold = Math.max(0, Number(thresholdStr) || 0);
  items = items.map(i => i.id === id ? { ...i, name: name.trim(), sku: sku.trim(), category: category.trim(), quantity, threshold, notes, updatedAt: Date.now() } : i);
  saveItems();
  renderInventory();
  pushRemoteDebounced();
  logChange('edit', items.find(i => i.id === id));
  showToast('Item updated');
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const name = form.itemName.value.trim();
  const sku = form.itemSku.value.trim();
  const category = form.itemCategory.value.trim();
  const quantity = Number(form.itemQuantity.value);
  const threshold = Number(form.itemThreshold.value);

  if (!name || quantity < 0 || threshold < 0) {
    showToast('Provide a valid item name, quantity, and reorder point.');
    return;
  }

  items.unshift({
    id: createId(),
    name,
    sku,
    category,
    quantity,
    threshold,
    notes: '',
    updatedAt: Date.now()
  });

  saveItems();
  form.reset();
  form.itemQuantity.value = '0';
  form.itemThreshold.value = '5';
  renderInventory();
  showToast('Item added to inventory');
  pushRemoteDebounced();
  logChange('add', items[0]);
});

lowStockFilter.addEventListener('change', renderInventory);
searchInput.addEventListener('input', renderInventory);
const sortSelect = document.getElementById('sortSelect');
if (sortSelect) sortSelect.addEventListener('change', renderInventory);

function renderChangeLog() {
  const container = document.getElementById('changeLog');
  if (!container) return;
  const log = loadLog();
  container.innerHTML = log.slice(0,50).map(entry => `
    <div class="log-entry">
      <span class="log-dot"></span>
      <div><strong>${escapeHtml(entry.action)}</strong> — ${escapeHtml(entry.name)} <span style="color:#929aad">(${formatCount(Number(entry.qty) || 0)})</span></div>
      <time>${new Date(entry.ts).toLocaleString()}</time>
    </div>
  `).join('') || '<div style="color:#929aad;padding:20px 0;text-align:center">No recent changes</div>';
}

const LOG_KEY = 'jdl-inventory-log';
const loadLog = () => {
  try { return JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); } catch { return []; }
};
const saveLog = (log) => localStorage.setItem(LOG_KEY, JSON.stringify(log));

function logChange(action, item) {
  if (!item) return;
  try {
    const log = loadLog();
    log.unshift({ ts: Date.now(), action, id: item.id, name: item.name, qty: item.quantity });
    saveLog(log.slice(0,200));
    renderChangeLog();
  } catch {}
}

function exportCsv() {
  const rows = [['name','sku','category','quantity','threshold','notes','updatedAt']];
  for (const it of items) {
    if (it.deleted) continue;
    rows.push([it.name, it.sku || '', it.category || '', it.quantity, it.threshold, it.notes || '', it.updatedAt || '']);
  }
  const csv = rows.map(r => r.map(v => '"' + String(v).replace(/"/g,'""') + '"').join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'inventory.csv'; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}

function parseAndImportCsv(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return;
  const headers = lines[0].split(/,|\t/).map(h => h.replace(/"/g,'').trim().toLowerCase());
  const idx = (name) => headers.indexOf(name.toLowerCase());
  const newItems = [];
  for (let i=1;i<lines.length;i++){
    const cols = lines[i].split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(c=>c.trim().replace(/^"|"$/g,''));
    if (!cols.length) continue;
    const name = cols[idx('name')] || cols[0];
    const quantity = Number(cols[idx('quantity')]||cols[3]||0);
    const threshold = Number(cols[idx('threshold')]||cols[4]||0);
    const sku = cols[idx('sku')] || '';
    const category = cols[idx('category')] || '';
    const notes = cols[idx('notes')] || '';
    newItems.push({ id: createId(), name: name.trim(), sku: sku.trim(), category: category.trim(), quantity, threshold, notes, updatedAt: Date.now() });
  }
  if (newItems.length) {
    items = newItems.concat(items);
    saveItems(); renderInventory(); pushRemoteDebounced();
    for (const it of newItems) logChange('import', it);
    showToast('Imported ' + newItems.length + ' items');
  }
}

function bindCsvHandlers() {
  const exportBtn = document.getElementById('exportCsv');
  const importBtn = document.getElementById('importBtn');
  const importFile = document.getElementById('importFile');
  if (exportBtn) exportBtn.addEventListener('click', exportCsv);
  if (importBtn && importFile) importBtn.addEventListener('click', () => importFile.click());
  if (importFile) importFile.addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    parseAndImportCsv(await file.text());
    event.target.value = '';
  });
}

async function init() {
  if (storeName) storeName.textContent = 'Retail Store Inventory';
  if (onlineStatus) {
    onlineStatus.textContent = navigator.onLine ? 'Online' : 'Offline';
    onlineStatus.classList.add(navigator.onLine ? 'online' : 'offline');
  }
  loadItems();
  loadAdminState();
  updateAuthButtonVisibility();
  renderInventory();
  renderChangeLog();
  bindCsvHandlers();
}

window.addEventListener('online', () => {
  if (onlineStatus) {
    onlineStatus.textContent = 'Online';
    onlineStatus.classList.remove('offline');
    onlineStatus.classList.add('online');
  }
  showToast('Back online');
});

window.addEventListener('offline', () => {
  if (onlineStatus) {
    onlineStatus.textContent = 'Offline';
    onlineStatus.classList.remove('online');
    onlineStatus.classList.add('offline');
  }
  showToast('App is now offline');
});

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredPrompt = event;
  if (installButton) installButton.hidden = false;
});

if (installButton) installButton.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  installButton.hidden = true;
});

init();
