import { api, ApiError } from './api.js';
import {
  clearPendingSession,
  fileFingerprint,
  loadPendingSession,
  ResumableUploader,
} from './uploader.js';

const $ = (id) => document.getElementById(id);

const state = {
  user: null,
  config: {
    maxFileSizeBytes: 500 * 1024 * 1024,
    defaultChunkSizeBytes: 5 * 1024 * 1024,
    defaultShareTtlHours: 24,
  },
  activeTab: 'receive',
  authMode: 'login',
  selectedFile: null,
  pendingSession: null,
  uploader: null,
  chunkCells: new Map(),
  toastTimer: null,
  autoResumeArmed: false,
  lastShare: null,
};

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** idx;
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function formatRelativeExpiry(expiresAt) {
  const diff = expiresAt - Date.now();
  if (diff <= 0) return 'Expired';
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `In ${Math.max(1, mins)} min`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `In ${hrs}h`;
  return `In ${Math.round(hrs / 24)}d`;
}

function formatDateTime(ts) {
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatCodeInput(raw) {
  const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (clean.length > 4) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return clean;
}

function showToast(message, isError = false) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.toggle('is-error', isError);
  toast.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.add('hidden'), 3200);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label} copied to clipboard`);
  } catch {
    showToast(`Could not copy automatically: ${text}`, true);
  }
}

function statusBadgeClass(status) {
  if (status === 'active' || status === 'completed') return 'badge-ok';
  if (status === 'pending' || status === 'assembling') return 'badge-warn';
  if (status === 'revoked' || status === 'expired' || status === 'limit_reached' || status === 'aborted' || status === 'failed') {
    return 'badge-danger';
  }
  return 'badge-neutral';
}

function humanStatus(status) {
  const map = {
    active: 'Active',
    completed: 'Completed',
    pending: 'Pending',
    assembling: 'Assembling',
    revoked: 'Revoked',
    expired: 'Expired',
    limit_reached: 'Limit reached',
    aborted: 'Aborted',
    failed: 'Failed',
  };
  return map[status] || status;
}

// Theme
function initTheme() {
  const saved = localStorage.getItem('relaydrop.theme');
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.dataset.theme = saved;
  }
  $('themeToggle').addEventListener('click', () => {
    const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    const next = current === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('relaydrop.theme', next);
  });
}

// Tabs
function switchTab(tab) {
  state.activeTab = tab;
  const mapping = {
    receive: ['panelReceive', 'tabBtnReceive'],
    send: ['panelSend', 'tabBtnSend'],
    history: ['panelHistory', 'tabBtnHistory'],
  };
  for (const [key, [panelId, btnId]] of Object.entries(mapping)) {
    const active = key === tab;
    $(panelId).classList.toggle('hidden', !active);
    const btn = $(btnId);
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  if (tab === 'history' && state.user) {
    loadHistory();
  }
  if (tab === 'send' && state.user) {
    checkPendingUploadBanner();
  }
}

// Auth UI
function renderAuthState() {
  const signedIn = Boolean(state.user);
  $('openAuthBtn').classList.toggle('hidden', signedIn);
  $('userChip').classList.toggle('hidden', !signedIn);
  if (signedIn) {
    $('userDisplay').textContent = state.user.name || state.user.email;
  }

  $('sendAuthGate').classList.toggle('hidden', signedIn);
  $('sendWorkspace').classList.toggle('hidden', !signedIn);
  $('historyAuthGate').classList.toggle('hidden', signedIn);
  $('historyWorkspace').classList.toggle('hidden', !signedIn);

  if (signedIn) {
    checkPendingUploadBanner();
  }
}

function setAuthMode(mode) {
  state.authMode = mode;
  const isRegister = mode === 'register';
  $('modeLoginBtn').classList.toggle('is-active', !isRegister);
  $('modeRegisterBtn').classList.toggle('is-active', isRegister);
  $('nameField').classList.toggle('hidden', !isRegister);
  $('authTitle').textContent = isRegister ? 'Create your RelayDrop account' : 'Sign in to RelayDrop';
  $('authSubmitBtn').textContent = isRegister ? 'Create account' : 'Sign in';
  $('authPassword').setAttribute('autocomplete', isRegister ? 'new-password' : 'current-password');
  $('authError').classList.add('hidden');
}

function openAuthDialog(mode = 'login') {
  setAuthMode(mode);
  $('authDialog').showModal();
  $('authEmail').focus();
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  const errorEl = $('authError');
  errorEl.classList.add('hidden');
  const submitBtn = $('authSubmitBtn');
  submitBtn.disabled = true;

  const email = $('authEmail').value.trim();
  const password = $('authPassword').value;
  const name = $('authName').value.trim();

  try {
    const resp =
      state.authMode === 'register'
        ? await api.register({ email, password, name })
        : await api.login({ email, password });
    state.user = resp.user;
    $('authDialog').close();
    $('authPassword').value = '';
    renderAuthState();
    showToast(state.authMode === 'register' ? 'Account created!' : `Welcome back, ${resp.user.name}`);
    if (state.activeTab === 'history') {
      loadHistory();
    }
  } catch (err) {
    errorEl.textContent = err.message || 'Authentication failed.';
    errorEl.classList.remove('hidden');
  } finally {
    submitBtn.disabled = false;
  }
}

// Network status indicator + automatic resume
function updateNetworkBadge() {
  const online = navigator.onLine;
  const badge = $('networkBadge');
  badge.textContent = online ? 'Online' : 'Offline';
  badge.className = `badge ${online ? 'badge-ok' : 'badge-warn'}`;
}

function bindNetworkEvents() {
  updateNetworkBadge();
  window.addEventListener('online', () => {
    updateNetworkBadge();
    showToast('Connection restored.');
    if (state.autoResumeArmed && state.uploader && state.selectedFile) {
      state.autoResumeArmed = false;
      runUpload(state.uploader.uploadId);
    }
  });
  window.addEventListener('offline', () => {
    updateNetworkBadge();
    showToast('You went offline. Uploads will pause and can resume when back online.', true);
    if (state.uploader) {
      state.autoResumeArmed = true;
    }
  });
}

// Receive flow
async function lookupShareCode(rawCode) {
  const code = formatCodeInput(rawCode);
  const errEl = $('receiveError');
  const resultEl = $('receiveResult');
  errEl.classList.add('hidden');
  resultEl.classList.add('hidden');

  const compact = code.replace(/-/g, '');
  if (compact.length < 4) {
    errEl.textContent = 'Enter a valid sharing code (e.g. ABCD-2345).';
    errEl.classList.remove('hidden');
    return;
  }

  $('codeInput').value = code;
  $('lookupBtn').disabled = true;

  try {
    const { file } = await api.getShareMeta(compact);
    $('recvFilename').textContent = file.filename;
    $('recvMeta').textContent = `${formatBytes(file.size)} · ${file.mimeType}`;
    $('recvExpiry').textContent = `${formatRelativeExpiry(file.expiresAt)} (${formatDateTime(file.expiresAt)})`;
    $('recvDownloads').textContent =
      file.maxDownloads === null
        ? `${file.downloadCount} (unlimited)`
        : `${file.downloadCount} / ${file.maxDownloads}`;
    $('recvSha').textContent = file.sha256;
    const downloadBtn = $('recvDownloadBtn');
    downloadBtn.href = `/api/shares/${encodeURIComponent(compact)}/download`;
    downloadBtn.setAttribute('download', file.filename);
    resultEl.classList.remove('hidden');
  } catch (err) {
    errEl.textContent = err.message || 'Unable to find that sharing code.';
    errEl.classList.remove('hidden');
  } finally {
    $('lookupBtn').disabled = false;
  }
}

// Upload flow
async function checkPendingUploadBanner() {
  const pending = loadPendingSession();
  const banner = $('resumeBanner');
  if (!pending) {
    state.pendingSession = null;
    banner.classList.add('hidden');
    return;
  }

  try {
    const { upload } = await api.getUpload(pending.uploadId);
    if (upload.status === 'pending') {
      state.pendingSession = { ...pending, uploadedCount: upload.uploadedParts.length };
      $('resumeBannerText').textContent =
        `${upload.filename} (${formatBytes(upload.totalSize)}) — ${upload.uploadedParts.length}/${upload.totalParts} chunks already saved on server.`;
      banner.classList.remove('hidden');
      return;
    }
  } catch {
    // Session gone or belongs to another account
  }

  clearPendingSession();
  state.pendingSession = null;
  banner.classList.add('hidden');
}

function setSelectedFile(file) {
  $('uploadError').classList.add('hidden');
  if (!file) return;

  if (file.size <= 0) {
    $('uploadError').textContent = 'Empty (0-byte) files cannot be shared.';
    $('uploadError').classList.remove('hidden');
    return;
  }
  if (file.size > state.config.maxFileSizeBytes) {
    $('uploadError').textContent = `File exceeds the maximum allowed size of ${formatBytes(state.config.maxFileSizeBytes)}.`;
    $('uploadError').classList.remove('hidden');
    return;
  }

  state.selectedFile = file;
  const chunkCount = Math.ceil(file.size / state.config.defaultChunkSizeBytes);
  $('dropTitle').textContent = file.name;

  const isResumeMatch =
    state.pendingSession && state.pendingSession.fingerprint === fileFingerprint(file);
  $('dropSubtitle').textContent = isResumeMatch
    ? `${formatBytes(file.size)} · Ready to resume from ${state.pendingSession.uploadedCount}/${state.pendingSession.totalParts} saved chunks`
    : `${formatBytes(file.size)} · Will upload in ${chunkCount} chunk(s) of ${formatBytes(state.config.defaultChunkSizeBytes)}`;

  $('startUploadBtn').textContent = isResumeMatch ? 'Resume upload' : 'Start upload';
  $('startUploadBtn').disabled = false;
  $('shareReadyCard').classList.add('hidden');
}

function buildChunkGrid(totalParts) {
  const grid = $('chunkGrid');
  grid.textContent = '';
  state.chunkCells.clear();

  // Cap visual DOM cells at 200 if someone configures tiny chunks
  const renderCount = Math.min(totalParts, 200);
  for (let i = 1; i <= renderCount; i += 1) {
    const cell = document.createElement('span');
    cell.className = 'chunk-cell pending';
    cell.title = `Part ${i} of ${totalParts}`;
    grid.appendChild(cell);
    state.chunkCells.set(i, cell);
  }
}

function updateChunkCell(partNumber, status) {
  const cell = state.chunkCells.get(partNumber);
  if (!cell) return;
  cell.className = `chunk-cell ${status}`;
}

function setUploadButtons(mode) {
  $('startUploadBtn').classList.toggle('hidden', mode !== 'idle');
  $('pauseUploadBtn').classList.toggle('hidden', mode !== 'uploading');
  $('resumeUploadBtn').classList.toggle('hidden', mode !== 'paused' && mode !== 'error');
  $('cancelUploadBtn').classList.toggle('hidden', mode === 'idle' || mode === 'completed');
  $('dropzone').style.pointerEvents = mode === 'uploading' || mode === 'assembling' ? 'none' : 'auto';
}

function renderShareReady(upload) {
  state.lastShare = upload.share;
  $('progressCard').classList.add('hidden');
  $('resumeBanner').classList.add('hidden');
  setUploadButtons('idle');
  $('startUploadBtn').disabled = true;
  $('startUploadBtn').textContent = 'Start upload';
  $('dropTitle').textContent = 'Drop a file here, or click to browse';
  $('dropSubtitle').textContent = `Max ${formatBytes(state.config.maxFileSizeBytes)} · Splits automatically into ${formatBytes(state.config.defaultChunkSizeBytes)} resumable chunks`;

  $('readyFilename').textContent = upload.filename;
  $('readyCode').textContent = upload.share.code;
  const maxLabel = upload.share.maxDownloads === null ? 'unlimited downloads' : `max ${upload.share.maxDownloads} download(s)`;
  $('readyMeta').textContent = `${formatBytes(upload.totalSize)} · Expires ${formatRelativeExpiry(upload.share.expiresAt)} · ${maxLabel}`;
  $('readySha').textContent = `SHA-256: ${upload.fileSha256}`;
  $('shareReadyCard').classList.remove('hidden');
  state.selectedFile = null;
  state.pendingSession = null;
}

async function runUpload(existingUploadId = null) {
  if (!state.selectedFile) return;

  const file = state.selectedFile;
  const expiresInHours = Number($('expirySelect').value) || state.config.defaultShareTtlHours;
  const maxDlRaw = $('maxDownloadsInput').value.trim();
  const maxDownloads = maxDlRaw ? Number.parseInt(maxDlRaw, 10) : null;
  const concurrency = Number($('concurrencySelect').value) || 3;

  $('uploadError').classList.add('hidden');
  $('shareReadyCard').classList.add('hidden');
  $('progressCard').classList.remove('hidden');
  $('progFilename').textContent = file.name;

  const estParts = Math.ceil(file.size / state.config.defaultChunkSizeBytes);
  buildChunkGrid(estParts);
  setUploadButtons('uploading');

  const uploader = new ResumableUploader({
    file,
    chunkSize: state.config.defaultChunkSizeBytes,
    expiresInHours,
    maxDownloads,
    concurrency,
    existingUploadId,
    onState: (info) => {
      if (info.totalParts && info.totalParts !== state.chunkCells.size) {
        buildChunkGrid(info.totalParts);
      }
      if (info.message) {
        $('progStatus').textContent = info.message;
      }
      if (info.status === 'uploading' || info.status === 'initializing' || info.status === 'assembling') {
        setUploadButtons(info.status === 'assembling' ? 'assembling' : 'uploading');
      } else if (info.status === 'paused') {
        setUploadButtons('paused');
      } else if (info.status === 'error') {
        setUploadButtons('error');
        $('uploadError').textContent = info.message;
        $('uploadError').classList.remove('hidden');
        state.autoResumeArmed = !navigator.onLine;
      } else if (info.status === 'cancelled') {
        $('progressCard').classList.add('hidden');
        setUploadButtons('idle');
        state.uploader = null;
      } else if (info.status === 'completed') {
        state.uploader = null;
        renderShareReady(info.upload);
        showToast('File uploaded & verified! Sharing code ready.');
      }
    },
    onPartStatus: (partNumber, status) => updateChunkCell(partNumber, status),
    onProgress: (p) => {
      const pct = Math.min(100, p.percent);
      $('progPercent').textContent = `${pct.toFixed(pct >= 10 || pct === 0 ? 0 : 1)}%`;
      $('progBarFill').style.width = `${pct}%`;
      $('progBarTrack').setAttribute('aria-valuenow', String(Math.round(pct)));
      $('progBytes').textContent = `${formatBytes(p.bytesUploaded)} / ${formatBytes(p.totalBytes)} (${p.completedParts}/${p.totalParts} parts)`;
      $('progSpeed').textContent = p.speedBps > 0 ? `${formatBytes(p.speedBps)}/s` : '—';
      $('progEta').textContent = p.etaSeconds !== null ? `ETA ${formatDuration(p.etaSeconds)}` : 'ETA —';
    },
  });

  state.uploader = uploader;
  try {
    await uploader.start();
  } catch {
    // Error already surfaced via onState callback
  }
}

// History rendering (pure DOM APIs, zero innerHTML)
async function loadHistory() {
  if (!state.user) return;
  try {
    const { items, summary } = await api.getHistory(50);
    $('statTotal').textContent = String(summary.totalUploads);
    $('statActive').textContent = String(summary.activeShares);
    $('statDownloads').textContent = String(summary.totalDownloads);
    $('statPending').textContent = String(summary.pendingUploads);

    const list = $('historyList');
    list.textContent = '';
    $('historyEmpty').classList.toggle('hidden', items.length > 0);

    for (const item of items) {
      list.appendChild(renderHistoryItem(item));
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      state.user = null;
      renderAuthState();
      return;
    }
    showToast(err.message || 'Could not load transfer history.', true);
  }
}

function makeButton(label, className, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

function renderHistoryItem(item) {
  const card = document.createElement('article');
  card.className = 'history-item';

  const top = document.createElement('div');
  top.className = 'history-top';

  const left = document.createElement('div');
  const title = document.createElement('h3');
  title.className = 'file-title';
  title.textContent = item.filename;
  left.appendChild(title);

  const meta = document.createElement('div');
  meta.className = 'history-meta';
  const partsLabel =
    item.status === 'pending'
      ? `${item.uploadedPartCount}/${item.totalParts} parts saved`
      : `${item.totalParts} part(s)`;
  const metaParts = [
    formatBytes(item.totalSize),
    partsLabel,
    `Created ${formatDateTime(item.createdAt)}`,
  ];
  if (item.fileSha256) {
    metaParts.push(`SHA-256 ${item.fileSha256.slice(0, 12)}…`);
  }
  for (const text of metaParts) {
    const span = document.createElement('span');
    span.textContent = text;
    meta.appendChild(span);
  }
  left.appendChild(meta);

  const right = document.createElement('div');
  right.className = 'btn-row';

  const activeShare = item.activeShare;
  if (activeShare) {
    const codeSpan = document.createElement('span');
    codeSpan.className = 'history-code mono';
    codeSpan.textContent = activeShare.code;
    right.appendChild(codeSpan);
  }

  const displayStatus =
    item.status === 'completed' && activeShare ? activeShare.status : item.status;
  const badge = document.createElement('span');
  badge.className = `badge ${statusBadgeClass(displayStatus)}`;
  badge.textContent = humanStatus(displayStatus);
  right.appendChild(badge);

  top.appendChild(left);
  top.appendChild(right);
  card.appendChild(top);

  if (activeShare) {
    const shareMeta = document.createElement('div');
    shareMeta.className = 'history-meta';
    const dlText =
      activeShare.maxDownloads === null
        ? `${activeShare.downloadCount} download(s)`
        : `${activeShare.downloadCount}/${activeShare.maxDownloads} download(s)`;
    const expText =
      activeShare.status === 'revoked'
        ? `Revoked ${formatDateTime(activeShare.revokedAt)}`
        : `${formatRelativeExpiry(activeShare.expiresAt)} (${formatDateTime(activeShare.expiresAt)})`;
    shareMeta.textContent = `${dlText} · ${expText}`;
    card.appendChild(shareMeta);
  }

  const actions = document.createElement('div');
  actions.className = 'history-actions';

  if (item.status === 'completed' && activeShare) {
    if (activeShare.status === 'active') {
      actions.appendChild(
        makeButton('Copy code', 'btn btn-ghost btn-sm', () => copyText(activeShare.code, 'Code')),
      );
      actions.appendChild(
        makeButton('Copy link', 'btn btn-ghost btn-sm', () =>
          copyText(`${window.location.origin}/r/${activeShare.code}`, 'Share link'),
        ),
      );
      actions.appendChild(
        makeButton('Revoke access', 'btn btn-danger btn-sm', async () => {
          try {
            await api.revokeShare(activeShare.id);
            showToast('Share access revoked immediately.');
            loadHistory();
          } catch (err) {
            showToast(err.message, true);
          }
        }),
      );
    }

    actions.appendChild(
      makeButton('Rotate code', 'btn btn-ghost btn-sm', async () => {
        try {
          const { share } = await api.rotateCode(item.id, {});
          showToast(`New code issued: ${share.code} (previous code revoked)`);
          loadHistory();
        } catch (err) {
          showToast(err.message, true);
        }
      }),
    );

    actions.appendChild(
      makeButton('Extend +24h', 'btn btn-ghost btn-sm', async () => {
        try {
          await api.updateShare(activeShare.id, { expiresInHours: 24 });
          showToast('Share extended for 24 hours from now.');
          loadHistory();
        } catch (err) {
          showToast(err.message, true);
        }
      }),
    );
  } else if (item.status === 'pending') {
    actions.appendChild(
      makeButton('Resume on Send tab', 'btn btn-primary btn-sm', () => {
        switchTab('send');
        showToast('Select the same file to resume remaining chunks.');
      }),
    );
    actions.appendChild(
      makeButton('Abort upload', 'btn btn-danger btn-sm', async () => {
        try {
          await api.abortUpload(item.id);
          clearPendingSession();
          showToast('Incomplete upload aborted and cleaned up.');
          loadHistory();
        } catch (err) {
          showToast(err.message, true);
        }
      }),
    );
  }

  if (actions.childNodes.length > 0) {
    card.appendChild(actions);
  }

  if (item.events && item.events.length > 0) {
    const details = document.createElement('details');
    details.className = 'history-events';
    const summary = document.createElement('summary');
    summary.textContent = `Activity log (${item.events.length})`;
    details.appendChild(summary);

    const ul = document.createElement('ul');
    ul.className = 'event-list';
    for (const ev of item.events) {
      const li = document.createElement('li');
      const label = ev.eventType.replace(/_/g, ' ');
      li.textContent = `${formatDateTime(ev.createdAt)} — ${label}${ev.meta?.code ? ` (${ev.meta.code})` : ''}`;
      ul.appendChild(li);
    }
    details.appendChild(ul);
    card.appendChild(details);
  }

  return card;
}

// Wire events
function bindEvents() {
  $('brandHome').addEventListener('click', (e) => {
    e.preventDefault();
    switchTab('receive');
  });
  $('tabBtnReceive').addEventListener('click', () => switchTab('receive'));
  $('tabBtnSend').addEventListener('click', () => switchTab('send'));
  $('tabBtnHistory').addEventListener('click', () => switchTab('history'));

  $('openAuthBtn').addEventListener('click', () => openAuthDialog('login'));
  $('sendGateAuthBtn').addEventListener('click', () => openAuthDialog('login'));
  $('historyGateAuthBtn').addEventListener('click', () => openAuthDialog('login'));
  $('closeAuthBtn').addEventListener('click', () => $('authDialog').close());
  $('modeLoginBtn').addEventListener('click', () => setAuthMode('login'));
  $('modeRegisterBtn').addEventListener('click', () => setAuthMode('register'));
  $('authForm').addEventListener('submit', handleAuthSubmit);

  $('logoutBtn').addEventListener('click', async () => {
    await api.logout().catch(() => {});
    state.user = null;
    renderAuthState();
    showToast('Signed out.');
  });

  // Receive form
  $('codeInput').addEventListener('input', (e) => {
    e.target.value = formatCodeInput(e.target.value);
  });
  $('receiveForm').addEventListener('submit', (e) => {
    e.preventDefault();
    lookupShareCode($('codeInput').value);
  });
  $('recvResetBtn').addEventListener('click', () => {
    $('codeInput').value = '';
    $('receiveResult').classList.add('hidden');
    $('receiveError').classList.add('hidden');
    $('codeInput').focus();
  });

  // Dropzone & file selection
  const dropzone = $('dropzone');
  const fileInput = $('fileInput');
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
    if (e.dataTransfer?.files?.length) {
      setSelectedFile(e.dataTransfer.files[0]);
    }
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.length) {
      setSelectedFile(fileInput.files[0]);
    }
  });

  $('resumePickBtn').addEventListener('click', () => fileInput.click());
  $('resumeDiscardBtn').addEventListener('click', async () => {
    if (state.pendingSession?.uploadId) {
      await api.abortUpload(state.pendingSession.uploadId).catch(() => {});
    }
    clearPendingSession();
    state.pendingSession = null;
    $('resumeBanner').classList.add('hidden');
    showToast('Saved upload session discarded.');
  });

  $('startUploadBtn').addEventListener('click', () => {
    const resumeId =
      state.pendingSession &&
      state.selectedFile &&
      state.pendingSession.fingerprint === fileFingerprint(state.selectedFile)
        ? state.pendingSession.uploadId
        : null;
    runUpload(resumeId);
  });
  $('pauseUploadBtn').addEventListener('click', () => {
    state.autoResumeArmed = false;
    state.uploader?.pause();
  });
  $('resumeUploadBtn').addEventListener('click', () => {
    if (state.uploader) {
      runUpload(state.uploader.uploadId);
    } else if (state.selectedFile) {
      runUpload(state.pendingSession?.uploadId || null);
    }
  });
  $('cancelUploadBtn').addEventListener('click', () => {
    state.autoResumeArmed = false;
    state.uploader?.cancel();
  });

  $('copyCodeBtn').addEventListener('click', () => {
    if (state.lastShare) copyText(state.lastShare.code, 'Sharing code');
  });
  $('copyLinkBtn').addEventListener('click', () => {
    if (state.lastShare) {
      copyText(`${window.location.origin}/r/${state.lastShare.code}`, 'Share link');
    }
  });
  $('sendAnotherBtn').addEventListener('click', () => {
    $('shareReadyCard').classList.add('hidden');
    $('fileInput').value = '';
  });
  $('goHistoryBtn').addEventListener('click', () => switchTab('history'));
  $('refreshHistoryBtn').addEventListener('click', loadHistory);
}

async function bootstrap() {
  initTheme();
  bindEvents();
  bindNetworkEvents();

  try {
    const [cfg, me] = await Promise.all([api.getConfig(), api.me()]);
    state.config = cfg;
    state.user = me.user;
    $('maxSizeLabel').textContent = formatBytes(cfg.maxFileSizeBytes);
  } catch (err) {
    showToast('Failed to reach server.', true);
  }

  renderAuthState();

  // Auto-lookup if opened via share link (/r/CODE or /?code=CODE)
  const routeMatch = /^\/r\/([^/]+)$/.exec(window.location.pathname);
  const queryCode = new URLSearchParams(window.location.search).get('code');
  const initialCode = routeMatch ? decodeURIComponent(routeMatch[1]) : queryCode;
  if (initialCode) {
    switchTab('receive');
    lookupShareCode(initialCode);
  }
}

bootstrap();
