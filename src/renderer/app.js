const api = window.macUsbApi;

const state = {
  appInfo: null,
  catalog: null,
  step: 1,
  sourceMode: 'online', // 'online' | 'local'
  selectedYearId: 'all',
  selectedVersion: null,
  localImage: null, // { filePath, fileName, fileSize, uncompressedBytes, format }
  disks: [],
  selectedDisk: null,
  diskPollTimer: null,
  jobMode: 'full', // 'full' | 'download-only'
  jobRunning: false,
  dlPaused: false,
  dlActive: false,
  dlStartedAt: 0,
  dlStartBytes: null,
  dlLastBytes: 0,
  dlLastMirrorLabel: '',
  beginnerTipShownOnBoot: false,
  currentImagePath: null,
  selectedMirrorId: 'auto', // 'auto' or specific mirror.id
  mirrorBenchCache: {}, // versionId -> benchmark results
  updateState: null,
  countdownTimer: null,
  countdownLeft: 0
};

const $ = (id) => document.getElementById(id);

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes >= 1000 ** 3) return `${(bytes / 1000 ** 3).toFixed(2)} GB`;
  if (bytes >= 1000 ** 2) return `${(bytes / 1000 ** 2).toFixed(1)} MB`;
  if (bytes >= 1000) return `${(bytes / 1000).toFixed(0)} KB`;
  return `${bytes} B`;
}

function fmtSpeed(bps) {
  if (!bps || bps <= 0) return '--';
  if (bps >= 1024 ** 2) return `${(bps / 1024 ** 2).toFixed(2)} MB/s`;
  if (bps >= 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

function fmtEta(sec) {
  if (!sec || sec <= 0 || !Number.isFinite(sec)) return '--';
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m} 分 ${s} 秒`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h} 小时 ${rm} 分`;
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(el._t);
  el._t = setTimeout(() => {
    el.style.display = 'none';
  }, 2800);
}

function beginDownloadTracking() {
  state.dlActive = true;
  state.dlStartedAt = Date.now();
  state.dlStartBytes = null;
  state.dlLastBytes = 0;
  state.dlLastMirrorLabel = '';
}

function applyDownloadCompletedUI(totalBytes, stateLabel) {
  state.dlActive = false;
  const elapsedSec = state.dlStartedAt > 0 ? Math.max(0, (Date.now() - state.dlStartedAt) / 1000) : 0;
  const finalBytes = Math.max(state.dlLastBytes, Number(totalBytes) || 0);
  const sessionBytes =
    state.dlStartBytes !== null && finalBytes > state.dlStartBytes
      ? finalBytes - state.dlStartBytes
      : 0;

  $('dlStageBadge').className = 'stage-badge done';
  $('dlStateText').textContent = stateLabel;
  $('dlProgressBar').style.width = '100%';
  $('dlPercentText').textContent = '100%';
  $('btnPauseResumeDl').style.display = 'none';

  if (totalBytes > 0) {
    $('dlSizeText').textContent = `已下载：${fmtBytes(totalBytes)} / ${fmtBytes(totalBytes)}`;
  }
  if (elapsedSec >= 1 && sessionBytes > 0) {
    $('dlSpeedText').textContent = `平均速度：${fmtSpeed(sessionBytes / elapsedSec)}`;
  } else {
    $('dlSpeedText').textContent = '传输状态：已完成';
  }
  if (elapsedSec >= 1) {
    $('dlEtaText').textContent = `总耗时：${fmtEta(Math.round(elapsedSec))}`;
  } else {
    $('dlEtaText').textContent = '耗时：< 1 秒';
  }
  if (state.dlLastMirrorLabel) {
    $('dlMirrorText').textContent = `✅ 已完成下载（线路：${state.dlLastMirrorLabel}）`;
  } else {
    const curMirror = $('dlMirrorText').textContent || '';
    if (curMirror.includes('当前使用线路：')) {
      $('dlMirrorText').textContent = `${curMirror.replace(/^⚡?\s*当前使用线路：/, '✅ 已完成下载（线路：')}）`;
    }
  }
}

function getRequiredUsbBytes() {
  if (state.sourceMode === 'local' && state.localImage) {
    return state.localImage.uncompressedBytes || state.localImage.fileSize || 0;
  }
  if (state.selectedVersion) {
    return state.selectedVersion.uncompressedBytes || state.selectedVersion.sizeBytes || 0;
  }
  return 0;
}

function getRequiredUsbGbLabel() {
  if (state.sourceMode === 'local' && state.localImage) {
    const gb = Math.ceil((state.localImage.uncompressedBytes || state.localImage.fileSize) / 1000 ** 3);
    if (gb <= 7) return 8;
    if (gb <= 14) return 16;
    return 32;
  }
  return state.selectedVersion ? state.selectedVersion.minUsbGb : 16;
}

function getSelectedImageTitle() {
  if (state.sourceMode === 'local' && state.localImage) {
    return `本地镜像：${state.localImage.fileName}`;
  }
  return state.selectedVersion ? state.selectedVersion.displayName : '未选择';
}

// ==================== Guide HTML ====================
function renderGuideHtml(type) {
  if (type === 'apple') {
    return `
      <div class="guide-steps">
        <div class="guide-step-card">
          <strong>第 1 步：插上启动盘并完全关机</strong>
          将刚做好的 U 盘或移动硬盘插到你的 M 芯片 Mac 上（需要转接头请插牢），先点击左上角苹果图标 →「关机」。
        </div>
        <div class="guide-step-card">
          <strong>第 2 步：一直按住【电源键】别松手</strong>
          按住键盘右上角的 <span class="kbd">电源键 / Touch ID</span> 不要松开，直到屏幕出现 <strong>「正在载入启动选项」</strong> 再松手。
        </div>
        <div class="guide-step-card">
          <strong>第 3 步：点击「安装 macOS」图标</strong>
          在屏幕里点选带有橙色/黄色 U 盘图标的 <strong>「Install macOS ...」</strong>，然后点下方「继续」。
        </div>
        <div class="guide-step-card">
          <strong>第 4 步：开始安装系统</strong>
          如需全新重装，可先点「磁盘工具」抹掉 Macintosh HD；否则直接点「安装 macOS」，一路点同意等待重启完成即可！
        </div>
      </div>`;
  }
  return `
    <div class="guide-steps">
      <div class="guide-step-card">
        <strong>第 1 步：插上启动盘并关机</strong>
        把刚做好的 U 盘或移动硬盘插到 Intel 芯片 Mac 的 USB 接口上，然后彻底关机。
      </div>
      <div class="guide-step-card">
        <strong>第 2 步：按开机键并立刻长按 Option 键</strong>
        按一下开机键后，立刻用手指<strong>一直按住</strong>键盘左下角的 <span class="kbd">Option (⌥)</span>（Windows键盘为 <span class="kbd">Alt</span>）不要松手，直到屏幕出现多个磁盘图标。
      </div>
      <div class="guide-step-card">
        <strong>第 3 步：选中橙色「Install macOS」回车</strong>
        用方向键或鼠标选中橙色图标的 <strong>「Install macOS ...」</strong>，按回车进入安装界面。
      </div>
      <div class="guide-step-card">
        <strong>第 4 步：抹盘（可选）并安装</strong>
        进入实用工具后，想彻底重装可先点「磁盘工具」抹掉内置硬盘（格式选 APFS 或 Mac OS 扩展日志式），退出后点「安装 macOS」按提示点下一步即可！
      </div>
    </div>`;
}

// ==================== Navigation ====================
function goToStep(step) {
  if (state.jobRunning && step !== 3) {
    showToast('当前正在制作中，请先等待完成或点击取消');
    return;
  }
  state.step = step;

  [1, 2, 3].forEach((n) => {
    const panel = $(`panelStep${n}`);
    const nav = $(`stepNav${n}`);
    const footer = $(`footerStep${n}`);
    panel.classList.toggle('active', n === step);
    nav.classList.toggle('active', n === step);
    nav.classList.toggle('done', n < step);
    if (footer) footer.classList.toggle('active', n === step);
  });
  $('fixedFooter').style.display = 'block';

  if (step === 2) {
    startDiskPolling();
    refreshDisks();
    $('step2Title').textContent = `请插入你的 U 盘或移动硬盘（至少需要 ${getRequiredUsbGbLabel()} GB）`;
    $('step2Subtitle').textContent = `当前已选系统：${getSelectedImageTitle()} · 列表每 3 秒自动刷新`;
  } else {
    stopDiskPolling();
  }
}

// ==================== Step 1 Rendering ====================
function shortYearLabel(label) {
  return String(label || '')
    .replace('（老款 Mac）', '')
    .replace('（Intel / M1）', '')
    .replace('（M1 / M2 / M3 / M4）', '')
    .replace(/\s*～\s*/g, '-')
    .replace(/\s*年及以前/g, '年前')
    .replace(/\s*年及以后/g, '年后')
    .replace(/\s+年/g, '年');
}

function renderYearChips() {
  const container = $('yearChips');
  container.innerHTML = '';

  const allBtn = document.createElement('button');
  allBtn.className = `year-chip ${state.selectedYearId === 'all' ? 'active' : ''}`;
  allBtn.textContent = `全部(${(state.catalog.versions || []).length})`;
  allBtn.onclick = () => {
    state.selectedYearId = 'all';
    renderYearChips();
    renderVersionGrid();
  };
  container.appendChild(allBtn);

  for (const yr of state.catalog.yearRanges || []) {
    const btn = document.createElement('button');
    btn.className = `year-chip ${state.selectedYearId === yr.id ? 'active' : ''}`;
    btn.textContent = shortYearLabel(yr.label);
    btn.title = yr.label;
    btn.onclick = () => {
      state.selectedYearId = yr.id;
      renderYearChips();
      renderVersionGrid();
      // Auto-select the top recommended version for beginners!
      if (yr.recommendedIds && yr.recommendedIds[0]) {
        const rec = state.catalog.versions.find((v) => v.id === yr.recommendedIds[0]);
        if (rec) {
          state.selectedVersion = rec;
          renderVersionGrid();
          updateStep1Button();
        }
      }
    };
    container.appendChild(btn);
  }
}

function compareMacVersionId(aId, bId) {
  const pa = String(aId || '')
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  const pb = String(bId || '')
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function getWechatTier(v) {
  if (v && v.wechatLevel) return v.wechatLevel;
  if (compareMacVersionId(v && v.id, '12.0.0') >= 0) return 'latest';
  if (compareMacVersionId(v && v.id, '10.13.0') >= 0) return 'legacy';
  return 'none';
}

function sortVersionsForDisplay(versions, selectedVersion) {
  const asc = [...(versions || [])].sort((a, b) => compareMacVersionId(a.id, b.id));
  if (!selectedVersion) return asc;
  const selIdx = asc.findIndex((v) => v.id === selectedVersion.id);
  if (selIdx < 0) return asc;
  // #1 is the selected version, followed by higher versions in ascending order (e.g. 10.13 -> 10.14 -> 10.15 -> 11 -> 12...),
  // and older versions (< selected) in ascending order at the end.
  return [asc[selIdx], ...asc.slice(selIdx + 1), ...asc.slice(0, selIdx)];
}

function renderVersionGrid() {
  const grid = $('versionGrid');
  grid.innerHTML = '';

  let recSet = new Set();
  if (state.selectedYearId !== 'all') {
    const yr = (state.catalog.yearRanges || []).find((y) => y.id === state.selectedYearId);
    if (yr) recSet = new Set(yr.recommendedIds || []);
  }

  const list = sortVersionsForDisplay(state.catalog.versions || [], state.selectedVersion);

  for (const v of list) {
    const isSelected = state.selectedVersion && state.selectedVersion.id === v.id;
    const isRec = recSet.has(v.id);

    const card = document.createElement('div');
    card.className = `version-card ${isSelected ? 'selected' : ''}`;
    card.onclick = () => {
      state.selectedVersion = v;
      renderVersionGrid();
      updateStep1Button();
    };

    const tags = [];
    if (isRec) tags.push('<span class="tag tag-rec">★ 推荐</span>');
    if (v.hasAppleOfficial) tags.push('<span class="tag tag-apple">🍎 苹果官方</span>');

    const wxTier = getWechatTier(v);
    if (wxTier === 'latest') {
      tags.push('<span class="tag tag-wx">新版微信</span>');
    } else if (wxTier === 'legacy') {
      tags.push('<span class="tag tag-wx-legacy">老版微信</span>');
    } else {
      tags.push('<span class="tag tag-nowx">不支持微信</span>');
    }

    if (v.localStatus === 'complete') {
      tags.push('<span class="tag tag-cached">已下载</span>');
    } else if (v.localStatus === 'partial') {
      tags.push('<span class="tag tag-partial">可续传</span>');
    }

    if (v.mirrors && v.mirrors.length > 1) tags.push(`<span class="tag tag-multi">${v.mirrors.length}线路</span>`);

    const compactYear = String(v.yearHint || '')
      .replace('的电脑', '')
      .replace(/\s*～\s*/g, '-');

    card.innerHTML = `
      <div class="vc-top">
        <div class="vc-title" title="${v.displayName}">${v.displayName}</div>
        ${isSelected ? '<span class="vc-selected-badge">✓ 已选</span>' : ''}
      </div>
      <div class="vc-tags">${tags.join('')}</div>
      <div class="vc-meta">
        <span>💻 ${compactYear}</span>
        <span>📦 ${fmtBytes(v.sizeBytes)}</span>
        <span>🔌 ≥${v.minUsbGb}GB</span>
      </div>
      <div class="vc-note" title="${v.notes || ''}">${v.notes || ''}</div>
    `;
    grid.appendChild(card);
  }
}

function updateStep1Button() {
  const ready =
    (state.sourceMode === 'online' && Boolean(state.selectedVersion)) ||
    (state.sourceMode === 'local' && Boolean(state.localImage));
  $('btnToStep2').disabled = !ready;
  const pill = $('step1SelectedPill');
  const sub = $('btnToStep2Sub');
  if (pill) {
    pill.textContent = ready ? `✓ 已选：${getSelectedImageTitle()}` : '请先选择系统';
  }
  if (sub) {
    sub.textContent = ready ? `需 ≥${getRequiredUsbGbLabel()}GB U盘/移动硬盘` : '请先选择一个系统';
  }
  const dlBtn = $('btnDownloadOnly');
  if (dlBtn) {
    if (state.sourceMode === 'online' && state.selectedVersion) {
      dlBtn.style.display = 'inline-flex';
      dlBtn.disabled = false;
      if (state.selectedVersion.localStatus === 'complete') {
        dlBtn.textContent = '📂 已下载，打开文件';
      } else if (state.selectedVersion.localStatus === 'partial') {
        dlBtn.textContent = '⬇ 继续断点下载';
      } else {
        dlBtn.textContent = '⬇ 仅下载系统包';
      }
    } else {
      dlBtn.style.display = 'none';
      dlBtn.disabled = true;
    }
  }
}

// ==================== Step 2 Disks ====================
function startDiskPolling() {
  stopDiskPolling();
  state.diskPollTimer = setInterval(refreshDisks, 3000);
}

function stopDiskPolling() {
  if (state.diskPollTimer) {
    clearInterval(state.diskPollTimer);
    state.diskPollTimer = null;
  }
}

async function refreshDisks() {
  try {
    const disks = await api.listDisks();
    state.disks = disks || [];
    if (state.selectedDisk) {
      const stillThere = state.disks.find((d) => d.id === state.selectedDisk.id);
      state.selectedDisk = stillThere || null;
    }
    renderDiskList();
  } catch (err) {
    console.error('listDisks failed:', err);
  }
}

function renderDiskList() {
  const listEl = $('diskList');
  const reqBytes = getRequiredUsbBytes();
  const reqGb = getRequiredUsbGbLabel();

  if (!state.disks || state.disks.length === 0) {
    listEl.innerHTML = `
      <div class="disk-empty">
        <div class="big-ico">🔌</div>
        <h3>暂未检测到 U 盘或移动硬盘</h3>
        <p style="margin-top:6px;">请把至少 <strong>${reqGb} GB</strong> 的 U 盘或移动硬盘插到电脑 USB 接口，插好后会自动出现在这里。</p>
      </div>`;
    $('hddExtraWarning').style.display = 'none';
    $('btnStartConfirm').disabled = true;
    $('step2Summary').textContent = '请先插入 U 盘或移动硬盘';
    return;
  }

  listEl.innerHTML = '';
  for (const d of state.disks) {
    const tooSmall = reqBytes > 0 && d.sizeBytes < reqBytes;
    const disabled = tooSmall || d.isReadOnly;
    const isSelected = !disabled && state.selectedDisk && state.selectedDisk.id === d.id;

    const card = document.createElement('div');
    card.className = `disk-card ${isSelected ? 'selected' : ''} ${disabled ? 'disabled' : ''}`;
    if (!disabled) {
      card.onclick = () => {
        state.selectedDisk = d;
        renderDiskList();
      };
    }

    const isHdd = d.kind === 'usb-hdd';
    const volsText =
      d.volumeLabels && d.volumeLabels.length > 0 ? `当前盘符：${d.volumeLabels.join('、')}` : '当前无可见盘符（未分区或苹果格式）';

    let statusHtml = `<div class="disk-check-ok">✅ 容量充足，可用于制作</div>`;
    if (d.isReadOnly) {
      statusHtml = `<div class="disk-check-bad">❌ 设备已写保护/只读</div>`;
    } else if (tooSmall) {
      statusHtml = `<div class="disk-check-bad">❌ 容量不足（至少需要 ${reqGb} GB）</div>`;
    }

    card.innerHTML = `
      <div class="disk-left">
        <div class="disk-ico ${isHdd ? 'hdd' : 'flash'}">${isHdd ? '💾' : '🔌'}</div>
        <div>
          <div class="disk-title-row">
            <span class="disk-name">${d.model}</span>
            <span class="kind-badge ${isHdd ? 'hdd' : 'flash'}">${d.kindLabel}</span>
          </div>
          <div class="disk-sub">${volsText} · 接口：${d.busType}</div>
        </div>
      </div>
      <div class="disk-right">
        <div class="disk-size">${d.sizeText}</div>
        ${statusHtml}
      </div>
    `;
    listEl.appendChild(card);
  }

  if (state.selectedDisk) {
    const d = state.selectedDisk;
    $('hddExtraWarning').style.display = d.kind === 'usb-hdd' ? 'block' : 'none';
    $('step2Summary').textContent = `已选：${d.model}（${d.kindLabel} · ${d.sizeText}）`;
    $('btnStartConfirm').disabled = false;
  } else {
    $('hddExtraWarning').style.display = 'none';
    $('step2Summary').textContent = '请点击选中上方一个容量足够的设备';
    $('btnStartConfirm').disabled = true;
  }
}

// ==================== Triple-Lock Wipe Modal ====================
function openWipeConfirmModal() {
  const d = state.selectedDisk;
  if (!d) return;

  const vols = d.volumeLabels && d.volumeLabels.length > 0 ? d.volumeLabels.join('、') : '（无盘符 / 整盘清空）';
  $('wipeConfirmInfo').innerHTML = `
    <div class="k">要写入的系统</div><div class="v">${getSelectedImageTitle()}</div>
    <div class="k">目标设备名称</div><div class="v">${d.model}</div>
    <div class="k">设备类型</div><div class="v" style="color:${d.kind === 'usb-hdd' ? '#b54708' : '#0058bd'}">${d.kindLabel}</div>
    <div class="k">设备总容量</div><div class="v">${d.sizeText}</div>
    <div class="k">当前盘符/卷标</div><div class="v">${vols}</div>
  `;
  $('chkConfirmWipeLabel').textContent = `我已仔细核对，知晓写入会彻底清空【${d.model}（${d.kindLabel} · ${d.sizeText}）】上的全部数据，且重要资料已备份。`;
  $('chkConfirmWipe').checked = false;

  clearInterval(state.countdownTimer);
  // Extra 3-second safety cooldown for external hard drives (移动硬盘) to prevent accidental clicks!
  state.countdownLeft = d.kind === 'usb-hdd' ? 3 : 0;
  updateConfirmWipeBtn();

  if (state.countdownLeft > 0) {
    state.countdownTimer = setInterval(() => {
      state.countdownLeft -= 1;
      if (state.countdownLeft <= 0) {
        clearInterval(state.countdownTimer);
        state.countdownLeft = 0;
      }
      updateConfirmWipeBtn();
    }, 1000);
  }

  $('wipeModal').style.display = 'flex';
}

function closeWipeConfirmModal() {
  clearInterval(state.countdownTimer);
  $('wipeModal').style.display = 'none';
}

function updateConfirmWipeBtn() {
  const checked = $('chkConfirmWipe').checked;
  const btn = $('btnConfirmWipe');
  if (state.countdownLeft > 0) {
    btn.disabled = true;
    btn.textContent = `请先核对设备 (${state.countdownLeft}秒)`;
  } else {
    btn.disabled = !checked;
    btn.textContent = '确认清空并立即开始制作';
  }
}

// ==================== Step 3: Download-Only Mode (No USB Required) ====================
async function runDownloadOnlyJob() {
  const v = state.selectedVersion;
  if (!v) return;

  // Refresh latest local file status first
  state.catalog = await api.getCatalog();
  const latestV = state.catalog.versions.find((x) => x.id === v.id) || v;
  state.selectedVersion = latestV;
  renderVersionGrid();
  updateStep1Button();

  if (latestV.localStatus === 'complete') {
    await api.openFolder(latestV.localPath);
    showToast('该系统镜像已下载完整，已为你打开文件所在位置！');
    return;
  }

  state.jobMode = 'download-only';
  goToStep(3);

  state.jobRunning = true;
  state.dlPaused = false;
  state.currentImagePath = latestV.localPath;

  $('jobErrorCard').style.display = 'none';
  $('jobSuccessCard').style.display = 'none';
  $('downloadOnlySuccessCard').style.display = 'none';
  $('writeCard').style.display = 'none';
  $('doNotUnplugBanner').style.display = 'none';
  $('fixedFooter').style.display = 'block';
  $('step3Hint').textContent = '仅下载模式：不会读取或清空任何 U 盘 / 移动硬盘，支持随时暂停断点续传';

  $('jobSummaryCard').innerHTML = `
    <div><strong>任务模式：</strong>仅高速下载系统镜像（不写盘）</div>
    <div><strong>系统版本：</strong>${latestV.displayName}</div>
    <div><strong>保存目录：</strong>${state.appInfo.settings.downloadDir}</div>
  `;

  $('dlStageBadge').className = 'stage-badge';
  $('dlStageBadge').textContent = '仅下载模式';
  $('dlMirrorText').textContent =
    state.selectedMirrorId === 'auto'
      ? `线路：自动测速择优（共 ${(latestV.mirrors || []).length} 条可用线路）`
      : `线路：已手动指定`;
  $('dlProgressBar').style.width = '0%';
  $('dlPercentText').textContent = '0%';
  $('dlSpeedText').textContent = '速度：--';
  $('dlSizeText').textContent = `已下载：-- / ${fmtBytes(latestV.sizeBytes)}`;
  $('dlEtaText').textContent = '剩余时间：--';
  $('dlStateText').textContent = '正在准备高速下载...';
  $('btnPauseResumeDl').style.display = 'inline-block';
  $('btnPauseResumeDl').textContent = '⏸ 暂停（支持断点续传）';
  $('btnCopyDlUrl').style.display = 'inline-block';
  $('btnOpenImgFolder').style.display = 'inline-block';

  try {
    beginDownloadTracking();
    const dlResult = await api.startDownload({
      url: latestV.url,
      fileName: latestV.fileName,
      expectedBytes: latestV.sizeBytes,
      mirrors: latestV.mirrors || [],
      preferredMirrorId: state.selectedMirrorId || 'auto'
    });

    if (dlResult.status === 'paused') {
      state.dlActive = false;
      state.dlPaused = true;
      state.jobRunning = false;
      $('dlStateText').textContent = '已暂停（进度已保存，随时可继续）';
      $('dlSpeedText').textContent = '速度：已暂停';
      $('dlEtaText').textContent = '剩余时间：已暂停';
      $('btnPauseResumeDl').textContent = '▶ 继续断点下载';
      return;
    }
    if (dlResult.status === 'cancelled') {
      state.dlActive = false;
      state.jobRunning = false;
      $('dlStateText').textContent = '已取消下载';
      $('dlSpeedText').textContent = '速度：--';
      $('dlEtaText').textContent = '剩余时间：--';
      return;
    }

    state.currentImagePath = dlResult.filePath;
    state.jobRunning = false;
    applyDownloadCompletedUI(dlResult.sizeBytes || latestV.sizeBytes, '✅ 系统镜像下载完成');
    $('fixedFooter').style.display = 'none';

    // Refresh catalog so Step 1 immediately displays "已下载好"
    state.catalog = await api.getCatalog();
    state.selectedVersion = state.catalog.versions.find((x) => x.id === latestV.id) || latestV;
    renderVersionGrid();
    updateStep1Button();

    $('dlOnlySuccessPath').textContent = `已保存至：${dlResult.filePath}（大小 ${fmtBytes(dlResult.sizeBytes || latestV.sizeBytes)}），未对任何 U 盘或移动硬盘进行写入。`;
    $('downloadOnlySuccessCard').style.display = 'flex';
  } catch (err) {
    state.dlActive = false;
    state.jobRunning = false;
    $('jobErrorText').textContent = err && err.message ? err.message : String(err);
    $('jobErrorCard').style.display = 'block';
  }
}

// ==================== Step 3: Run Download -> Write Pipeline ====================
async function runFullJob() {
  closeWipeConfirmModal();
  state.jobMode = 'full';
  goToStep(3);

  const d = state.selectedDisk;
  const v = state.selectedVersion;
  state.jobRunning = true;
  state.dlPaused = false;

  // Reset UI cards
  $('jobErrorCard').style.display = 'none';
  $('jobSuccessCard').style.display = 'none';
  $('downloadOnlySuccessCard').style.display = 'none';
  $('writeCard').style.display = 'block';
  $('fixedFooter').style.display = 'block';
  $('step3Hint').textContent = '全程自动运行，完成后会有装机图文教程';
  $('doNotUnplugBanner').style.display = 'none';

  $('jobSummaryCard').innerHTML = `
    <div><strong>系统镜像：</strong>${getSelectedImageTitle()}</div>
    <div><strong>目标设备：</strong>${d.model}（${d.kindLabel} · ${d.sizeText}）</div>
  `;

  $('dlStageBadge').className = 'stage-badge';
  $('dlStageBadge').textContent = '阶段 1 / 2';
  $('wrStageBadge').className = 'stage-badge';
  $('dlProgressBar').style.width = '0%';
  $('wrProgressBar').style.width = '0%';
  $('wrPercentText').textContent = '0%';
  $('wrSpeedText').textContent = '写入速度：--';
  $('wrSizeText').textContent = '进度：-- / --';
  $('wrEtaText').textContent = '剩余时间：--';
  $('wrStateText').textContent = '等待镜像就绪';
  $('wrMessageText').textContent = '镜像准备完毕后将自动开始写入...';

  try {
    let imagePath = null;

    if (state.sourceMode === 'local' && state.localImage) {
      // Skip download
      imagePath = state.localImage.filePath;
      $('dlStageBadge').className = 'stage-badge done';
      $('dlStateText').textContent = '✅ 使用本地镜像，跳过下载';
      $('dlProgressBar').style.width = '100%';
      $('dlPercentText').textContent = '100%';
      $('dlSpeedText').textContent = '本地直读';
      $('dlSizeText').textContent = fmtBytes(state.localImage.fileSize);
      $('dlEtaText').textContent = '已完成';
      $('btnPauseResumeDl').style.display = 'none';
      $('btnCopyDlUrl').style.display = 'none';
      $('btnOpenImgFolder').style.display = 'inline-block';
    } else {
      // Refresh catalog status first to see if already completely downloaded
      state.catalog = await api.getCatalog();
      const latestV = state.catalog.versions.find((x) => x.id === v.id) || v;
      state.selectedVersion = latestV;

      $('btnCopyDlUrl').style.display = 'inline-block';
      $('btnOpenImgFolder').style.display = 'inline-block';

      if (latestV.localStatus === 'complete') {
        imagePath = latestV.localPath;
        state.dlActive = false;
        $('dlStageBadge').className = 'stage-badge done';
        $('dlStateText').textContent = '✅ 电脑里已下载完整，直接写盘';
        $('dlProgressBar').style.width = '100%';
        $('dlPercentText').textContent = '100%';
        $('dlSpeedText').textContent = '本地已缓存';
        $('dlSizeText').textContent = fmtBytes(latestV.localSize);
        $('dlEtaText').textContent = '已完成';
        $('btnPauseResumeDl').style.display = 'none';
      } else {
        // High-speed multi-thread download with auto speed-test & failover!
        $('dlStateText').textContent = '正在准备高速多线程下载...';
        $('dlMirrorText').textContent =
          state.selectedMirrorId === 'auto'
            ? `线路：自动测速择优（共 ${(latestV.mirrors || []).length} 条可用线路）`
            : `线路：已手动指定`;
        $('btnPauseResumeDl').style.display = 'inline-block';
        $('btnPauseResumeDl').textContent = '⏸ 暂停（支持断点续传）';

        beginDownloadTracking();
        const dlResult = await api.startDownload({
          url: latestV.url,
          fileName: latestV.fileName,
          expectedBytes: latestV.sizeBytes,
          mirrors: latestV.mirrors || [],
          preferredMirrorId: state.selectedMirrorId || 'auto'
        });

        if (dlResult.status === 'paused') {
          state.dlActive = false;
          state.dlPaused = true;
          state.jobRunning = false;
          $('dlStateText').textContent = '已暂停（进度已保存，随时可继续）';
          $('dlSpeedText').textContent = '速度：已暂停';
          $('dlEtaText').textContent = '剩余时间：已暂停';
          $('btnPauseResumeDl').textContent = '▶ 继续断点下载';
          return;
        }
        if (dlResult.status === 'cancelled') {
          state.dlActive = false;
          state.jobRunning = false;
          $('dlStateText').textContent = '已取消下载';
          $('dlSpeedText').textContent = '速度：--';
          $('dlEtaText').textContent = '剩余时间：--';
          return;
        }

        imagePath = dlResult.filePath;
        applyDownloadCompletedUI(dlResult.sizeBytes || latestV.sizeBytes, '✅ 镜像下载完成');
      }
    }

    state.currentImagePath = imagePath;

    // Stage 2: Write to USB / External HDD
    $('doNotUnplugBanner').style.display = 'block';
    $('wrStateText').textContent = '准备写盘...';

    const wrResult = await api.startWrite({
      imagePath,
      targetDeviceId: d.id,
      expectedSizeBytes: d.sizeBytes
    });

    $('doNotUnplugBanner').style.display = 'none';
    $('wrStageBadge').className = 'stage-badge done';
    $('wrStateText').textContent = '✅ 写入与校验完成';
    $('wrProgressBar').style.width = '100%';
    $('wrPercentText').textContent = '100%';
    $('wrMessageText').textContent = (wrResult.verification && wrResult.verification.detail) || '写入完成';

    // Show Success Guide
    $('fixedFooter').style.display = 'none';
    $('successVerifyDetail').textContent =
      (wrResult.verification && wrResult.verification.detail) || '启动引导分区已校验通过，现在可以安全拔出使用了。';
    $('winFormatPopupTip').style.display = state.appInfo && state.appInfo.platform === 'win32' ? 'block' : 'none';
    $('guideContent').innerHTML = renderGuideHtml('intel');
    $('jobSuccessCard').style.display = 'flex';
    state.jobRunning = false;
  } catch (err) {
    state.dlActive = false;
    state.jobRunning = false;
    $('doNotUnplugBanner').style.display = 'none';
    $('jobErrorText').textContent = err && err.message ? err.message : String(err);
    $('jobErrorCard').style.display = 'block';
  }
}

// ==================== Settings & Init ====================
async function refreshAppInfoAndCatalog() {
  state.appInfo = await api.getAppInfo();
  state.catalog = await api.getCatalog();

  $('appVersion').textContent = `v${state.appInfo.version}`;

  if (state.appInfo.platform === 'win32') {
    if (state.appInfo.isAdmin) {
      $('adminWarningBanner').style.display = 'none';
    } else {
      $('adminWarningBanner').style.display = 'block';
    }
  }

  updateDownloadDirDisplay(state.appInfo.settings.downloadDir, state.appInfo.freeBytes);

  // Pre-select macOS 10.13.6 or 15.6 if nothing selected yet? Let user pick or pre-select 10.13.6
  if (!state.selectedVersion && state.catalog.versions.length > 0) {
    state.selectedVersion = state.catalog.versions.find((v) => v.id === '10.13.6') || state.catalog.versions[0];
  }

  renderYearChips();
  renderVersionGrid();
  applyLocalImageFeatureToggle(Boolean(state.appInfo.settings && state.appInfo.settings.enableLocalImage));
  updateStep1Button();

  try {
    const up = await api.getUpdateState();
    applyUpdateState(up);
  } catch (_) {
    // ignore
  }
}

function applyLocalImageFeatureToggle(enabled) {
  const show = Boolean(enabled);
  const topBtn = $('btnTopImportLocal');
  const switchRow = $('modeSwitchRow');
  if (topBtn) topBtn.style.display = show ? 'inline-flex' : 'none';
  if (switchRow) switchRow.style.display = show ? 'flex' : 'none';

  // If disabled while user was on local image tab, return cleanly to online mode
  if (!show && state.sourceMode === 'local') {
    state.sourceMode = 'online';
    state.localImage = null;
    $('modeOnlineBtn').classList.add('active');
    $('modeLocalBtn').classList.remove('active');
    $('onlineCatalogView').style.display = 'block';
    $('localImageView').style.display = 'none';
    const box = $('localSelectedBox');
    if (box) box.style.display = 'none';
    updateStep1Button();
  }
}

function applyUpdateState(up) {
  if (!up) return;
  state.updateState = up;
  const topBtn = $('btnUpgradeReady');
  const setBtn = $('btnSettingsInstallUpdate');
  const hint = $('appUpdateStatusHint');

  const curVer = up.currentVersion || (state.appInfo && state.appInfo.version) || '';
  const latestVer = up.latestVersion || curVer;
  const isMac = state.appInfo && state.appInfo.platform === 'darwin';

  if (up.status === 'ready') {
    if (topBtn) {
      topBtn.style.display = 'inline-flex';
      topBtn.textContent = `🚀 升级到 v${latestVer}`;
    }
    if (setBtn) {
      setBtn.style.display = 'inline-flex';
      setBtn.textContent = `🚀 立即升级 v${latestVer}`;
    }
    if (hint) {
      hint.textContent = `✅ 新版本 v${latestVer} 已下载完成（${fmtBytes(up.sizeBytes)}），请立即安装升级！`;
    }
  } else {
    if (topBtn) topBtn.style.display = 'none';
    if (setBtn) setBtn.style.display = 'none';
    if (hint) {
      if (up.status === 'downloading') {
        hint.textContent = `⏳ 正在通过 ${up.sourceLabel || 'CNB 高速源'} 下载新版本 v${latestVer}（${up.percent || 0}%）...`;
      } else if (up.status === 'checking') {
        hint.textContent = '正在从 CNB 国内源 / GitHub 检测最新版本...';
      } else if (up.status === 'up-to-date') {
        hint.textContent = `✅ 当前已是最新版本 v${curVer}`;
      } else if (up.status === 'error') {
        hint.textContent = up.message || '检查更新失败，请重试';
      } else {
        hint.textContent = `当前版本 v${curVer}（每次启动自动检测最新版本）`;
      }
    }
  }

  // ==================== Mandatory Startup Update Lock Gate ====================
  const overlay = $('mandatoryUpdateOverlay');
  if (!overlay) return;

  if (up.status === 'up-to-date') {
    overlay.style.display = 'none';
    if (!state.beginnerTipShownOnBoot) {
      state.beginnerTipShownOnBoot = true;
      const tipModal = $('beginnerTipModal');
      if (tipModal) tipModal.style.display = 'flex';
    }
    return;
  }

  overlay.style.display = 'flex';
  const iconEl = $('mandUpdateIcon');
  const titleEl = $('mandUpdateTitle');
  const curEl = $('mandCurrentVer');
  const arrowEl = $('mandVerArrow');
  const latestEl = $('mandLatestVer');
  const descEl = $('mandUpdateDesc');
  const checkingBar = $('mandCheckingBar');
  const progressBox = $('mandProgressBox');
  const errorBox = $('mandErrorBox');
  const errorText = $('mandErrorText');
  const notesEl = $('mandReleaseNotes');
  const actionsRow = $('mandActionsRow');
  const btnInstall = $('btnMandInstall');
  const btnRetry = $('btnMandRetry');
  const btnOpenFolder = $('btnMandOpenFolder');
  const btnManual = $('btnMandManualDownload');
  const btnQuit = $('btnMandQuit');

  curEl.textContent = curVer ? `当前 v${curVer}` : '检测当前版本';
  const showNewVer = Boolean(up.updateRequired && latestVer && latestVer !== curVer);
  arrowEl.style.display = showNewVer ? 'inline' : 'none';
  latestEl.style.display = showNewVer ? 'inline-block' : 'none';
  if (showNewVer) latestEl.textContent = `最新 v${latestVer}`;

  // Reset sections
  checkingBar.style.display = 'none';
  progressBox.style.display = 'none';
  errorBox.style.display = 'none';
  notesEl.style.display = 'none';
  actionsRow.style.display = 'none';
  btnInstall.style.display = 'none';
  btnRetry.style.display = 'none';
  btnOpenFolder.style.display = 'none';
  btnManual.style.display = 'none';
  btnQuit.style.display = 'none';

  if (up.releaseNotes && up.updateRequired) {
    notesEl.textContent = up.releaseNotes;
    notesEl.style.display = 'block';
  }

  if (up.status === 'checking' || up.status === 'idle') {
    iconEl.textContent = '🔍';
    titleEl.textContent = '正在检测软件最新版本...';
    descEl.textContent = '每次启动都会自动核验最新版本（优先 CNB 国内高速源），请稍候 1～2 秒...';
    checkingBar.style.display = 'block';
  } else if (up.status === 'downloading') {
    iconEl.textContent = '⚡';
    titleEl.textContent = `发现新版本 v${latestVer}，需更新后才能使用`;
    descEl.textContent = '已自动为您启动高速更新下载，下载完成后点击一键安装即可继续使用：';
    progressBox.style.display = 'block';
    const pct = Math.min(100, Math.max(0, Number(up.percent) || 0));
    $('mandProgressBar').style.width = `${pct}%`;
    $('mandPercentText').textContent = `${pct}%`;
    $('mandSpeedText').textContent = `速度：${fmtSpeed(up.speedBytesPerSec)}`;
    $('mandSizeText').textContent =
      up.totalBytes > 0
        ? `已下载：${fmtBytes(up.downloadedBytes)} / ${fmtBytes(up.totalBytes)}`
        : up.downloadedBytes > 0
          ? `已下载：${fmtBytes(up.downloadedBytes)}`
          : '正在连接高速更新源...';
    $('mandEtaText').textContent = `剩余时间：${fmtEta(up.etaSeconds)}`;
    $('mandSourceText').textContent = `⚡ 当前更新源：${up.sourceLabel || 'CNB 国内高速源（自动择优）'}`;

    actionsRow.style.display = 'flex';
    if (up.releaseUrl) btnManual.style.display = 'inline-flex';
    btnQuit.style.display = 'inline-flex';
  } else if (up.status === 'ready') {
    iconEl.textContent = '🚀';
    titleEl.textContent = `新版本 v${latestVer} 已下载完成！`;
    descEl.textContent = isMac
      ? `安装包 ${up.assetName}（${fmtBytes(up.sizeBytes)}）已就绪。点击下方按钮将打开新版 .dmg，请将「小果Mac启动盘」拖入「应用程序」替换旧版后重新打开即可使用。`
      : `安装包 ${up.assetName}（${fmtBytes(up.sizeBytes)}）已就绪。点击下方按钮将自动启动安装向导并退出当前旧版，一路点“下一步”覆盖安装即可继续使用！`;
    progressBox.style.display = 'block';
    $('mandProgressBar').style.width = '100%';
    $('mandPercentText').textContent = '100%';
    $('mandSpeedText').textContent = '下载完成';
    $('mandSizeText').textContent = `安装包大小：${fmtBytes(up.sizeBytes)}`;
    $('mandEtaText').textContent = '就绪';
    $('mandSourceText').textContent = `✅ 已通过 ${up.sourceLabel || 'CNB 国内高速源'} 下载校验完成`;

    actionsRow.style.display = 'flex';
    btnInstall.style.display = 'inline-flex';
    btnInstall.disabled = false;
    btnInstall.textContent = isMac ? `🚀 打开 v${latestVer} 安装镜像` : `🚀 立即安装 v${latestVer} 并重启`;
    if (up.filePath) btnOpenFolder.style.display = 'inline-flex';
    if (up.releaseUrl) btnManual.style.display = 'inline-flex';
    btnQuit.style.display = 'inline-flex';
  } else if (up.status === 'error') {
    iconEl.textContent = '⚠️';
    titleEl.textContent = up.updateRequired
      ? `新版本 v${latestVer} 更新下载失败`
      : '无法检测软件最新版本';
    descEl.textContent = up.updateRequired
      ? '必须更新到最新版本后才能使用。请检查网络后点击重试（已下载部分支持断点续传），或用浏览器手动下载覆盖安装：'
      : '每次打开软件需先联网检测最新版本，请检查网络连接或防火墙后重试：';
    errorBox.style.display = 'block';
    errorText.textContent = up.message || '连接更新服务器失败，请稍后重试';

    actionsRow.style.display = 'flex';
    btnRetry.style.display = 'inline-flex';
    btnRetry.disabled = false;
    btnRetry.textContent = up.updateRequired ? '🔄 重新高速下载更新' : '🔄 重新检测版本';
    if (up.releaseUrl) btnManual.style.display = 'inline-flex';
    btnQuit.style.display = 'inline-flex';
  }
}

function updateDownloadDirDisplay(dir, freeBytes) {
  $('downloadDirText').textContent = dir || '未设置';
  $('freeSpaceText').textContent = freeBytes > 0 ? `剩余可用 ${fmtBytes(freeBytes)}` : '';
  const mini = $('footerFreeMini');
  if (mini) {
    if (freeBytes > 0 && dir) {
      const driveMatch = String(dir).match(/^([A-Za-z]:\\)/);
      const shortDrive = driveMatch ? `${driveMatch[1]} ` : '';
      mini.textContent = `(${shortDrive}剩 ${fmtBytes(freeBytes)})`;
    } else {
      mini.textContent = '';
    }
  }
}

function bindEvents() {
  // Stepper clicks
  $('stepNav1').onclick = () => goToStep(1);
  $('stepNav2').onclick = () => {
    if (!$('btnToStep2').disabled) goToStep(2);
  };

  // Source mode toggle
  $('modeOnlineBtn').onclick = () => {
    state.sourceMode = 'online';
    $('modeOnlineBtn').classList.add('active');
    $('modeLocalBtn').classList.remove('active');
    $('onlineCatalogView').style.display = 'block';
    $('localImageView').style.display = 'none';
    updateStep1Button();
  };
  $('modeLocalBtn').onclick = () => {
    state.sourceMode = 'local';
    $('modeLocalBtn').classList.add('active');
    $('modeOnlineBtn').classList.remove('active');
    $('onlineCatalogView').style.display = 'none';
    $('localImageView').style.display = 'block';
    updateStep1Button();
  };

  const applySelectedLocalImage = (info, autoGoStep2 = false) => {
    if (!info) return;
    state.sourceMode = 'local';
    state.localImage = info;
    $('modeLocalBtn').classList.add('active');
    $('modeOnlineBtn').classList.remove('active');
    $('onlineCatalogView').style.display = 'none';
    $('localImageView').style.display = 'block';

    const formatLabel =
      info.format === 'udif'
        ? 'Apple UDIF 压缩镜像（将自动边解压边写入，不占额外硬盘空间）'
        : info.format === 'apple-pkg'
          ? '苹果官方 InstallAssistant.pkg（将调用原生 createinstallmedia 制作）'
          : '原始磁盘镜像（.iso / .img / .raw）';

    const box = $('localSelectedBox');
    box.style.display = 'block';
    box.innerHTML = `
      <strong>✅ 已成功识别本地镜像：${info.fileName}</strong><br/>
      文件路径：${info.filePath}<br/>
      格式类型：${formatLabel}<br/>
      文件大小：${fmtBytes(info.fileSize)} · 写入所需 U 盘/移动硬盘容量：≥ ${getRequiredUsbGbLabel()} GB（实际解压约 ${fmtBytes(info.uncompressedBytes)}）
    `;
    updateStep1Button();
    if (autoGoStep2 && !state.jobRunning) {
      goToStep(2);
      showToast(`已导入本地镜像「${info.fileName}」，请插入并选择 U 盘 / 移动硬盘`);
    } else {
      showToast('已导入本地镜像，请点右下角「下一步」选择 U 盘 / 移动硬盘');
    }
  };

  // Pick local image (both Step 1 drop card button AND prominent Topbar quick button)
  const triggerPickLocalImage = async (autoGoStep2 = false) => {
    if (state.jobRunning) {
      showToast('当前正在执行任务，请先等待完成或取消后再导入本地镜像');
      return;
    }
    try {
      const info = await api.chooseLocalImage();
      if (!info) return;
      applySelectedLocalImage(info, autoGoStep2);
    } catch (err) {
      showToast(`读取镜像失败：${err.message || err}`);
    }
  };

  $('btnPickLocalImage').onclick = () => triggerPickLocalImage(false);
  $('btnTopImportLocal').onclick = () => triggerPickLocalImage(true);

  // Drag-and-drop support anywhere on the drop zone or Step 1 window
  const dropZone = $('localDropZone');
  const handleDropFile = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (dropZone) dropZone.classList.remove('dragover');
    if (state.jobRunning) return;
    if (!(state.appInfo && state.appInfo.settings && state.appInfo.settings.enableLocalImage)) return;
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f || !f.path) return;
    try {
      const info = await api.inspectImage(f.path);
      applySelectedLocalImage(info, false);
    } catch (err) {
      showToast(`无法识别拖入的文件：${err.message || err}`);
    }
  };
  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (
      dropZone &&
      state.sourceMode === 'local' &&
      state.appInfo &&
      state.appInfo.settings &&
      state.appInfo.settings.enableLocalImage
    ) {
      dropZone.classList.add('dragover');
    }
  });
  document.addEventListener('dragleave', () => {
    if (dropZone) dropZone.classList.remove('dragover');
  });
  document.addEventListener('drop', handleDropFile);

  // Download dir picker
  const pickDir = async () => {
    const res = await api.chooseDownloadDir();
    if (!res) return;
    state.appInfo.settings.downloadDir = res.downloadDir;
    state.appInfo.freeBytes = res.freeBytes;
    updateDownloadDirDisplay(res.downloadDir, res.freeBytes);
    $('setDownloadDir').value = res.downloadDir;
    $('setFreeSpaceHint').textContent = res.freeBytes > 0 ? `该盘剩余可用空间：${fmtBytes(res.freeBytes)}` : '';
    state.catalog = await api.getCatalog();
    renderVersionGrid();
    showToast(`已切换镜像存放位置到：${res.downloadDir}`);
  };
  $('btnChangeDir').onclick = pickDir;
  $('btnSetChangeDir').onclick = pickDir;
  $('btnOpenDownloadDir').onclick = () => api.openFolder(state.appInfo.settings.downloadDir);

  // Step transitions
  $('btnDownloadOnly').onclick = runDownloadOnlyJob;
  $('btnToStep2').onclick = () => goToStep(2);
  $('btnBackToStep1').onclick = () => goToStep(1);
  $('btnRefreshDisks').onclick = async () => {
    await refreshDisks();
    showToast(`已刷新：检测到 ${state.disks.length} 个外置存储设备`);
  };

  // Wipe confirmation modal
  $('btnStartConfirm').onclick = openWipeConfirmModal;
  $('btnCancelWipe').onclick = closeWipeConfirmModal;
  $('chkConfirmWipe').onchange = updateConfirmWipeBtn;
  $('btnConfirmWipe').onclick = runFullJob;

  // Step 3 actions
  $('btnPauseResumeDl').onclick = async () => {
    if (!state.dlPaused) {
      await api.pauseDownload();
    } else if (state.jobMode === 'download-only') {
      runDownloadOnlyJob();
    } else {
      runFullJob();
    }
  };
  $('btnCopyDlUrl').onclick = async () => {
    if (state.selectedVersion && state.selectedVersion.url) {
      await api.copyText(state.selectedVersion.url);
      showToast('已复制镜像高速下载链接');
    }
  };
  $('btnOpenImgFolder').onclick = () => {
    const p = state.currentImagePath || (state.appInfo && state.appInfo.settings.downloadDir);
    api.openFolder(p);
  };
  $('btnCancelJob').onclick = async () => {
    const backStep = state.jobMode === 'download-only' ? 1 : 2;
    if (!state.jobRunning) {
      goToStep(backStep);
      return;
    }
    state.dlActive = false;
    await api.cancelDownload();
    await api.cancelWrite();
    state.jobRunning = false;
    showToast('正在中止当前任务...');
    goToStep(backStep);
  };
  $('btnRetryJob').onclick = () => {
    if (state.jobMode === 'download-only') runDownloadOnlyJob();
    else runFullJob();
  };
  $('btnBackAfterError').onclick = () => goToStep(state.jobMode === 'download-only' ? 1 : 2);
  $('btnDlOnlyOpenFile').onclick = () => {
    const p = state.currentImagePath || (state.appInfo && state.appInfo.settings.downloadDir);
    api.openFolder(p);
  };
  $('btnDlOnlyGoFlash').onclick = () => goToStep(2);
  $('btnDlOnlyBackStep1').onclick = async () => {
    await refreshAppInfoAndCatalog();
    goToStep(1);
  };
  $('btnMakeAnother').onclick = async () => {
    state.selectedDisk = null;
    await refreshAppInfoAndCatalog();
    goToStep(1);
  };

  // Guide tabs (in success card & modal)
  document.querySelectorAll('[data-guide]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('[data-guide]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      $('guideContent').innerHTML = renderGuideHtml(btn.dataset.guide);
    };
  });
  document.querySelectorAll('[data-modal-guide]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('[data-modal-guide]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      $('modalGuideContent').innerHTML = renderGuideHtml(btn.dataset.modalGuide);
    };
  });

  // Tutorial modal
  // Beginner tips modal
  const tipModal = $('beginnerTipModal');
  if ($('btnBeginnerTip') && tipModal) {
    $('btnBeginnerTip').onclick = () => {
      tipModal.style.display = 'flex';
    };
    $('btnCloseBeginnerTip').onclick = () => {
      tipModal.style.display = 'none';
    };
    $('btnOkBeginnerTip').onclick = () => {
      tipModal.style.display = 'none';
    };
    tipModal.onclick = (e) => {
      if (e.target === tipModal) tipModal.style.display = 'none';
    };
  }

  // Footer storage & mirror popover
  const footerMoreBtn = $('btnFooterMore');
  const footerPopover = $('footerMorePopover');
  const closeFooterPopover = () => {
    if (footerPopover) footerPopover.style.display = 'none';
  };
  if (footerMoreBtn && footerPopover) {
    footerMoreBtn.onclick = (e) => {
      e.stopPropagation();
      const isOpen = footerPopover.style.display === 'block';
      footerPopover.style.display = isOpen ? 'none' : 'block';
    };
    footerPopover.onclick = (e) => e.stopPropagation();
    document.addEventListener('click', closeFooterPopover);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeFooterPopover();
        if (tipModal && tipModal.style.display === 'flex') tipModal.style.display = 'none';
      }
    });
    ['btnChangeDir', 'btnOpenDownloadDir', 'btnMirrorSpeedTest'].forEach((id) => {
      const el = $(id);
      if (el) el.addEventListener('click', closeFooterPopover, true);
    });
  }

  $('btnTutorial').onclick = () => {
    $('modalGuideContent').innerHTML = renderGuideHtml('intel');
    document.querySelectorAll('[data-modal-guide]').forEach((b) => {
      b.classList.toggle('active', b.dataset.modalGuide === 'intel');
    });
    $('tutorialModal').style.display = 'flex';
  };
  $('btnCloseTutorial').onclick = () => ($('tutorialModal').style.display = 'none');
  $('btnOkTutorial').onclick = () => ($('tutorialModal').style.display = 'none');

  // Mirror benchmark / selector modal
  const renderMirrorModalList = (version, benchResults = null) => {
    const listEl = $('mirrorList');
    listEl.innerHTML = '';
    const mirrors = version.mirrors || [];
    const benchMap = new Map((benchResults || []).map((r) => [r.id, r]));

    // Auto option row
    const autoRow = document.createElement('div');
    autoRow.className = `mirror-row ${state.selectedMirrorId === 'auto' ? 'selected' : ''}`;
    autoRow.onclick = () => {
      state.selectedMirrorId = 'auto';
      renderMirrorModalList(version, benchResults);
    };
    autoRow.innerHTML = `
      <div class="mirror-row-left">
        <strong>⚡ 自动测速选择最快线路（推荐）</strong>
        <small>每次下载前自动并发测速，优先使用最快线路，遇断线自动切备用源</small>
      </div>
      <span class="mirror-speed-badge fast">智能择优</span>
    `;
    listEl.appendChild(autoRow);

    for (const m of mirrors) {
      const b = benchMap.get(m.id);
      let badgeText = '待测速';
      let badgeCls = '';
      if (b === 'testing') {
        badgeText = '测速中...';
      } else if (b) {
        if (b.ok) {
          badgeText = `${fmtSpeed(b.speedBytesPerSec)} · ${b.latencyMs}ms`;
          badgeCls = 'fast';
        } else {
          badgeText = `不可用 (${b.error || '超时'})`;
          badgeCls = 'bad';
        }
      }
      const row = document.createElement('div');
      row.className = `mirror-row ${state.selectedMirrorId === m.id ? 'selected' : ''}`;
      row.onclick = () => {
        state.selectedMirrorId = m.id;
        renderMirrorModalList(version, benchResults);
      };
      row.innerHTML = `
        <div class="mirror-row-left">
          <strong>${m.label}</strong>
          <small>${m.url}</small>
        </div>
        <span class="mirror-speed-badge ${badgeCls}">${badgeText}</span>
      `;
      listEl.appendChild(row);
    }
  };

  const runMirrorBench = async () => {
    const v = state.selectedVersion;
    if (!v || !v.mirrors || v.mirrors.length === 0) return;
    $('btnRunMirrorBench').disabled = true;
    $('btnRunMirrorBench').textContent = '测速中...';
    const testingPlaceholder = v.mirrors.map((m) => ({ id: m.id, ok: false, error: '测速中...' }));
    renderMirrorModalList(v, null);
    document.querySelectorAll('#mirrorList .mirror-speed-badge:not(.fast)').forEach((el) => {
      if (el.textContent === '待测速') el.textContent = '测速中...';
    });
    try {
      const results = await api.benchmarkMirrors(v.mirrors);
      state.mirrorBenchCache[v.id] = results;
      renderMirrorModalList(v, results);
    } catch (err) {
      showToast(`测速失败：${err.message || err}`);
    } finally {
      $('btnRunMirrorBench').disabled = false;
      $('btnRunMirrorBench').textContent = '⚡ 重新测速';
    }
  };

  $('btnMirrorSpeedTest').onclick = async () => {
    if (!state.selectedVersion) {
      showToast('请先选择一个系统版本再测速');
      return;
    }
    $('mirrorModalTitle').textContent = `📶 下载线路测速与切换 - ${state.selectedVersion.displayName}`;
    $('mirrorModal').style.display = 'flex';
    const cached = state.mirrorBenchCache[state.selectedVersion.id];
    renderMirrorModalList(state.selectedVersion, cached || null);
    if (!cached) {
      runMirrorBench();
    }
  };
  $('btnRunMirrorBench').onclick = runMirrorBench;
  $('btnCloseMirror').onclick = () => ($('mirrorModal').style.display = 'none');
  $('btnOkMirror').onclick = () => {
    $('mirrorModal').style.display = 'none';
    showToast(state.selectedMirrorId === 'auto' ? '已设为自动测速择优' : '已切换指定下载线路');
  };

  // Upgrade modal & manual check
  const openUpgradeModal = () => {
    const up = state.updateState;
    if (!up || up.status !== 'ready') return;
    $('upgradeModalTitle').textContent = `🚀 新版本 v${up.latestVersion} 已就绪`;
    const isMac = state.appInfo && state.appInfo.platform === 'darwin';
    $('upgradeModalSummary').textContent = isMac
      ? `安装包 ${up.assetName}（${fmtBytes(up.sizeBytes)}）已在后台静默下载完成。点击下方按钮将直接打开 .dmg 安装镜像，将图标拖进「应用程序」替换即可完成升级。`
      : `安装包 ${up.assetName}（${fmtBytes(up.sizeBytes)}）已在后台静默下载完成。点击下方按钮将自动启动新版安装向导并关闭当前软件，一路下一步即可覆盖升级。`;
    $('upgradeModalNotes').textContent = up.releaseNotes || `已准备好升级至 v${up.latestVersion}。`;
    $('btnConfirmInstallUpdate').textContent = isMac ? '🚀 立即打开新版安装包' : '🚀 立即安装并重启升级';
    $('btnOpenReleasePage').style.display = up.releaseUrl ? 'inline-block' : 'none';
    $('upgradeModal').style.display = 'flex';
  };

  $('btnUpgradeReady').onclick = openUpgradeModal;
  $('btnSettingsInstallUpdate').onclick = () => {
    $('settingsModal').style.display = 'none';
    openUpgradeModal();
  };
  $('btnCloseUpgrade').onclick = () => ($('upgradeModal').style.display = 'none');
  $('btnLaterUpgrade').onclick = () => ($('upgradeModal').style.display = 'none');
  $('btnOpenReleasePage').onclick = () => {
    if (state.updateState && state.updateState.releaseUrl) {
      api.openExternalUrl(state.updateState.releaseUrl);
    }
  };
  $('btnConfirmInstallUpdate').onclick = async () => {
    if (state.jobRunning) {
      showToast('当前正在下载或写入启动盘，请等任务结束后再点击升级');
      return;
    }
    try {
      $('btnConfirmInstallUpdate').disabled = true;
      $('btnConfirmInstallUpdate').textContent = '正在启动新版安装包...';
      await api.installDownloadedUpdate();
      $('upgradeModal').style.display = 'none';
    } catch (err) {
      showToast(`启动更新失败：${err.message || err}`);
      $('btnConfirmInstallUpdate').disabled = false;
    }
  };
  $('btnCheckAppUpdate').onclick = async () => {
    $('btnCheckAppUpdate').disabled = true;
    try {
      const up = await api.checkUpdateNow();
      applyUpdateState(up);
      if (up && up.status === 'ready') {
        showToast(`新版本 v${up.latestVersion} 已下载就绪，请立即升级！`);
      } else if (up && up.status === 'up-to-date') {
        showToast(`当前已是最新版本 v${up.currentVersion}`);
      }
    } finally {
      $('btnCheckAppUpdate').disabled = false;
    }
  };

  // Mandatory Update Gate button handlers
  $('btnMandInstall').onclick = async () => {
    const btn = $('btnMandInstall');
    const isMac = state.appInfo && state.appInfo.platform === 'darwin';
    try {
      btn.disabled = true;
      btn.textContent = isMac ? '正在打开新版 .dmg 镜像...' : '正在启动新版安装程序...';
      await api.installDownloadedUpdate();
      if (isMac) {
        $('mandUpdateDesc').textContent =
          '✅ 已为您打开新版 .dmg 安装镜像！请将里面的「小果Mac启动盘」拖进「应用程序」文件夹替换旧版，然后点击下方「退出软件」并重新打开新版即可。';
        btn.disabled = false;
        btn.textContent = '🔄 再次打开新版 .dmg';
      }
    } catch (err) {
      showToast(`启动安装包失败：${err.message || err}`);
      btn.disabled = false;
      btn.textContent = isMac ? '🚀 打开新版安装镜像' : '🚀 立即安装新版本并重启';
    }
  };
  $('btnMandRetry').onclick = async () => {
    $('btnMandRetry').disabled = true;
    try {
      const up = await api.checkUpdateNow();
      applyUpdateState(up);
    } finally {
      $('btnMandRetry').disabled = false;
    }
  };
  $('btnMandOpenFolder').onclick = () => {
    if (state.updateState && state.updateState.filePath) {
      api.openFolder(state.updateState.filePath);
    }
  };
  $('btnMandManualDownload').onclick = () => {
    const url =
      (state.updateState && state.updateState.releaseUrl) ||
      'https://cnb.cool/xiaoguo2015/macos-usb-download/-/releases/latest';
    api.openExternalUrl(url);
  };
  $('btnMandQuit').onclick = () => {
    api.quitApp();
  };

  // Block ESC / keyboard shortcuts from closing the mandatory update overlay
  document.addEventListener('keydown', (e) => {
    const ov = $('mandatoryUpdateOverlay');
    if (ov && ov.style.display !== 'none' && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
    }
  });

  // Settings modal
  $('btnSettings').onclick = () => {
    $('setDownloadDir').value = state.appInfo.settings.downloadDir || '';
    $('setFreeSpaceHint').textContent =
      state.appInfo.freeBytes > 0 ? `该盘剩余可用空间：${fmtBytes(state.appInfo.freeBytes)}` : '';
    $('setConnections').value = String(state.appInfo.settings.connections || 512);
    if (!$('setConnections').value) $('setConnections').value = '512';
    $('setAutoSpeedTest').checked = state.appInfo.settings.autoSpeedTest !== false;
    $('setEnableLocalImage').checked = Boolean(state.appInfo.settings.enableLocalImage);
    $('setRemoteCatalogUrl').value = state.appInfo.settings.remoteCatalogUrl || '';
    $('appleOfficialSettingsRow').style.display = state.appInfo.platform === 'darwin' ? 'flex' : 'none';
    $('catalogStatusHint').textContent = `当前清单版本：${state.catalog.catalogVersion || '内置'}（共 ${state.catalog.versions.length} 个系统）`;
    applyUpdateState(state.updateState || { status: 'idle', currentVersion: state.appInfo.version });
    $('settingsModal').style.display = 'flex';
  };
  $('btnCloseSettings').onclick = () => ($('settingsModal').style.display = 'none');
  $('btnSaveSettings').onclick = async () => {
    const connections = Number($('setConnections').value) || 512;
    const autoSpeedTest = $('setAutoSpeedTest').checked;
    const enableLocalImage = $('setEnableLocalImage').checked;
    const remoteCatalogUrl = $('setRemoteCatalogUrl').value.trim();
    state.appInfo.settings = await api.saveSettings({
      connections,
      connectionsMigratedV124: true,
      autoSpeedTest,
      enableLocalImage,
      remoteCatalogUrl
    });
    applyLocalImageFeatureToggle(enableLocalImage);
    $('settingsModal').style.display = 'none';
    showToast(enableLocalImage ? '设置已保存（已开启本地镜像导入功能）' : '设置已保存');
  };
  $('btnRefreshAppleOfficial').onclick = async () => {
    try {
      $('appleOfficialHint').textContent = '正在连接苹果官方服务器同步最新高速直链...';
      state.catalog = await api.refreshAppleOfficial();
      renderVersionGrid();
      $('appleOfficialHint').textContent = '✅ 已同步最新苹果官方高速 CDN 列表！';
      showToast('已同步最新苹果官方高速源');
    } catch (err) {
      $('appleOfficialHint').textContent = `同步失败：${err.message || err}`;
    }
  };
  $('btnRefreshCatalog').onclick = async () => {
    const url = $('setRemoteCatalogUrl').value.trim();
    if (!url) {
      showToast('请先输入有效的在线清单 JSON 地址');
      return;
    }
    try {
      $('catalogStatusHint').textContent = '正在拉取最新在线清单...';
      state.catalog = await api.refreshRemoteCatalog(url);
      renderYearChips();
      renderVersionGrid();
      $('catalogStatusHint').textContent = `✅ 已更新在线清单（共 ${state.catalog.versions.length} 个系统）`;
      showToast('在线系统清单更新成功！');
    } catch (err) {
      $('catalogStatusHint').textContent = `更新失败：${err.message || err}`;
      showToast(`更新失败：${err.message || err}`);
    }
  };

  // Live IPC progress subscriptions
  api.onDownloadProgress((p) => {
    if (!state.dlActive) return;
    const pct = Math.min(100, Math.max(0, Number(p.percent) || 0));
    const downloaded = Number(p.downloadedBytes) || 0;
    if (state.dlStartBytes === null) {
      state.dlStartBytes = downloaded;
    }
    if (downloaded > state.dlLastBytes) {
      state.dlLastBytes = downloaded;
    }
    $('dlProgressBar').style.width = `${pct}%`;
    $('dlPercentText').textContent = `${pct}%`;
    $('dlSpeedText').textContent = `速度：${fmtSpeed(p.speedBytesPerSec)}（${p.connections || 1} 线程）`;
    $('dlSizeText').textContent = `已下载：${fmtBytes(p.downloadedBytes)} / ${fmtBytes(p.totalBytes)}`;
    $('dlEtaText').textContent = `剩余时间：${fmtEta(p.etaSeconds)}`;
    if (p.mirrorLabel) {
      state.dlLastMirrorLabel = p.mirrorLabel;
      $('dlMirrorText').textContent = `⚡ 当前使用线路：${p.mirrorLabel}`;
    }
  });

  api.onDownloadMirror((ev) => {
    if (!ev || !state.dlActive) return;
    if (ev.message) {
      $('dlMirrorText').textContent = `⚡ ${ev.message}`;
    }
    if (ev.type === 'probing') {
      $('dlStateText').textContent = '正在自动测速择优...';
    } else if (ev.type === 'active') {
      $('dlStateText').textContent = '正在高速多线程下载...';
    } else if (ev.type === 'failover') {
      $('dlStateText').textContent = '线路波动，正在自动切换备用源...';
    }
  });

  api.onCatalogUpdated((updated) => {
    if (!updated || !updated.versions) return;
    state.catalog = updated;
    if (state.selectedVersion) {
      state.selectedVersion = updated.versions.find((x) => x.id === state.selectedVersion.id) || state.selectedVersion;
    }
    renderVersionGrid();
    updateStep1Button();
  });

  api.onUpdateState((up) => {
    applyUpdateState(up);
  });

  api.onWriteProgress((p) => {
    if (typeof p.percent === 'number') {
      const pct = Math.min(100, Math.max(0, p.percent));
      $('wrProgressBar').style.width = `${pct}%`;
      $('wrPercentText').textContent = `${pct.toFixed(1)}%`;
    }
    if (p.speedBytesPerSec) {
      $('wrSpeedText').textContent = `写入速度：${fmtSpeed(p.speedBytesPerSec)}${p.gearLabel ? `（${p.gearLabel}）` : ''}`;
    }
    if (p.totalBytes) {
      $('wrSizeText').textContent = `进度：${fmtBytes(p.writtenBytes || 0)} / ${fmtBytes(p.totalBytes)}`;
    }
    if (typeof p.etaSeconds === 'number') {
      $('wrEtaText').textContent = `剩余时间：${fmtEta(p.etaSeconds)}`;
    }
    if (p.message) {
      $('wrMessageText').textContent = p.message;
    }
    if (p.stage === 'preparing') $('wrStateText').textContent = '正在清空旧分区...';
    else if (p.stage === 'writing') $('wrStateText').textContent = '高速写入中...';
    else if (p.stage === 'verifying') $('wrStateText').textContent = '校验启动引导区...';
  });
}

(async function init() {
  bindEvents();
  await refreshAppInfoAndCatalog();
})();
