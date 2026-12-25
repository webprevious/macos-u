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
  jobRunning: false,
  dlPaused: false,
  currentImagePath: null,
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
function renderYearChips() {
  const container = $('yearChips');
  container.innerHTML = '';

  const allBtn = document.createElement('button');
  allBtn.className = `year-chip ${state.selectedYearId === 'all' ? 'active' : ''}`;
  allBtn.textContent = '显示全部 16 个版本';
  allBtn.onclick = () => {
    state.selectedYearId = 'all';
    renderYearChips();
    renderVersionGrid();
  };
  container.appendChild(allBtn);

  for (const yr of state.catalog.yearRanges || []) {
    const btn = document.createElement('button');
    btn.className = `year-chip ${state.selectedYearId === yr.id ? 'active' : ''}`;
    btn.textContent = yr.label;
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

function renderVersionGrid() {
  const grid = $('versionGrid');
  grid.innerHTML = '';

  let recSet = new Set();
  if (state.selectedYearId !== 'all') {
    const yr = (state.catalog.yearRanges || []).find((y) => y.id === state.selectedYearId);
    if (yr) recSet = new Set(yr.recommendedIds || []);
  }

  // Sort recommended to the top when a year range is picked
  const list = [...(state.catalog.versions || [])];
  if (recSet.size > 0) {
    list.sort((a, b) => {
      const ar = recSet.has(a.id) ? 0 : 1;
      const br = recSet.has(b.id) ? 0 : 1;
      return ar - br;
    });
  }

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
    if (isRec) tags.push('<span class="tag tag-rec">★ 为你的年份推荐</span>');
    if (v.badge) tags.push(`<span class="tag tag-badge">${v.badge}</span>`);
    if (v.wechatSupported) {
      tags.push('<span class="tag tag-wx">✓ 支持微信</span>');
    } else {
      tags.push('<span class="tag tag-nowx">不支持新版微信</span>');
    }
    if (v.localStatus === 'complete') {
      tags.push('<span class="tag tag-cached">✅ 已下载好</span>');
    } else if (v.localStatus === 'partial') {
      tags.push('<span class="tag tag-partial">⏸ 可断点续传</span>');
    }

    card.innerHTML = `
      <div class="vc-top">
        <div class="vc-title">${v.displayName}</div>
        ${isSelected ? '<span class="vc-selected-badge">✓ 已选中</span>' : ''}
      </div>
      <div class="vc-tags">${tags.join('')}</div>
      <div class="vc-meta">
        <span>💻 ${v.yearHint}</span>
        <span>📦 ${fmtBytes(v.sizeBytes)}</span>
        <span>🔌 需 ≥${v.minUsbGb}GB</span>
      </div>
      <div class="vc-note">${v.notes || ''}</div>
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
    pill.textContent = ready ? `✓ 当前已选：${getSelectedImageTitle()}` : '请先在上方点击选择一个苹果系统';
  }
  if (sub) {
    sub.textContent = ready ? `将制作 ${getSelectedImageTitle()}（需 ≥${getRequiredUsbGbLabel()}GB）` : '请先选择一个系统';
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

// ==================== Step 3: Run Download -> Write Pipeline ====================
async function runFullJob() {
  closeWipeConfirmModal();
  goToStep(3);

  const d = state.selectedDisk;
  const v = state.selectedVersion;
  state.jobRunning = true;
  state.dlPaused = false;

  // Reset UI cards
  $('jobErrorCard').style.display = 'none';
  $('jobSuccessCard').style.display = 'none';
  $('fixedFooter').style.display = 'block';
  $('doNotUnplugBanner').style.display = 'none';

  $('jobSummaryCard').innerHTML = `
    <div><strong>系统镜像：</strong>${getSelectedImageTitle()}</div>
    <div><strong>目标设备：</strong>${d.model}（${d.kindLabel} · ${d.sizeText}）</div>
  `;

  $('dlStageBadge').className = 'stage-badge';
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
        $('dlStageBadge').className = 'stage-badge done';
        $('dlStateText').textContent = '✅ 电脑里已下载完整，直接写盘';
        $('dlProgressBar').style.width = '100%';
        $('dlPercentText').textContent = '100%';
        $('dlSpeedText').textContent = '本地已缓存';
        $('dlSizeText').textContent = fmtBytes(latestV.localSize);
        $('dlEtaText').textContent = '0 秒';
        $('btnPauseResumeDl').style.display = 'none';
      } else {
        // High-speed multi-thread download with resume!
        $('dlStateText').textContent = '正在高速多线程下载...';
        $('btnPauseResumeDl').style.display = 'inline-block';
        $('btnPauseResumeDl').textContent = '⏸ 暂停（支持断点续传）';

        const dlResult = await api.startDownload({
          url: latestV.url,
          fileName: latestV.fileName,
          expectedBytes: latestV.sizeBytes
        });

        if (dlResult.status === 'paused') {
          state.dlPaused = true;
          state.jobRunning = false;
          $('dlStateText').textContent = '已暂停（进度已保存，随时可继续）';
          $('btnPauseResumeDl').textContent = '▶ 继续断点下载';
          return;
        }
        if (dlResult.status === 'cancelled') {
          state.jobRunning = false;
          $('dlStateText').textContent = '已取消下载';
          return;
        }

        imagePath = dlResult.filePath;
        $('dlStageBadge').className = 'stage-badge done';
        $('dlStateText').textContent = '✅ 镜像下载完成';
        $('dlProgressBar').style.width = '100%';
        $('dlPercentText').textContent = '100%';
        $('btnPauseResumeDl').style.display = 'none';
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
  $('engineBadge').textContent = `⚡ ${state.appInfo.engineInfo.engineLabel}`;

  if (state.appInfo.platform === 'win32') {
    const ab = $('adminBadge');
    ab.style.display = 'inline-block';
    if (state.appInfo.isAdmin) {
      ab.textContent = '🛡️ 管理员权限就绪';
      ab.className = 'status-pill';
      $('adminWarningBanner').style.display = 'none';
    } else {
      ab.textContent = '⚠️ 非管理员模式';
      ab.className = 'status-pill warn';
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
  updateStep1Button();
}

function updateDownloadDirDisplay(dir, freeBytes) {
  $('downloadDirText').textContent = dir || '未设置';
  $('freeSpaceText').textContent = freeBytes > 0 ? `剩余可用 ${fmtBytes(freeBytes)}` : '';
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

  // Pick local image
  $('btnPickLocalImage').onclick = async () => {
    try {
      const info = await api.chooseLocalImage();
      if (!info) return;
      state.localImage = info;
      const box = $('localSelectedBox');
      box.style.display = 'block';
      box.innerHTML = `
        <strong>✅ 已成功识别本地镜像：${info.fileName}</strong><br/>
        文件路径：${info.filePath}<br/>
        格式类型：${info.format === 'udif' ? 'Apple UDIF 压缩镜像（将自动边解压边写入）' : '原始磁盘镜像'} ·
        文件大小：${fmtBytes(info.fileSize)} ·
        写入所需容量：${fmtBytes(info.uncompressedBytes)}
      `;
      updateStep1Button();
      showToast('已导入本地镜像，请点下一步选择 U 盘 / 移动硬盘');
    } catch (err) {
      showToast(`读取镜像失败：${err.message || err}`);
    }
  };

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
    if (!state.jobRunning) {
      goToStep(2);
      return;
    }
    await api.cancelDownload();
    await api.cancelWrite();
    state.jobRunning = false;
    showToast('正在中止当前任务...');
    goToStep(2);
  };
  $('btnRetryJob').onclick = runFullJob;
  $('btnBackAfterError').onclick = () => goToStep(2);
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
  $('btnTutorial').onclick = () => {
    $('modalGuideContent').innerHTML = renderGuideHtml('intel');
    document.querySelectorAll('[data-modal-guide]').forEach((b) => {
      b.classList.toggle('active', b.dataset.modalGuide === 'intel');
    });
    $('tutorialModal').style.display = 'flex';
  };
  $('btnCloseTutorial').onclick = () => ($('tutorialModal').style.display = 'none');
  $('btnOkTutorial').onclick = () => ($('tutorialModal').style.display = 'none');

  // Settings modal
  $('btnSettings').onclick = () => {
    $('setDownloadDir').value = state.appInfo.settings.downloadDir || '';
    $('setFreeSpaceHint').textContent =
      state.appInfo.freeBytes > 0 ? `该盘剩余可用空间：${fmtBytes(state.appInfo.freeBytes)}` : '';
    $('setConnections').value = String(state.appInfo.settings.connections || 8);
    $('setRemoteCatalogUrl').value = state.appInfo.settings.remoteCatalogUrl || '';
    $('catalogStatusHint').textContent = `当前清单版本：${state.catalog.catalogVersion || '内置'}（共 ${state.catalog.versions.length} 个系统）`;
    $('settingsModal').style.display = 'flex';
  };
  $('btnCloseSettings').onclick = () => ($('settingsModal').style.display = 'none');
  $('btnSaveSettings').onclick = async () => {
    const connections = Number($('setConnections').value) || 8;
    const remoteCatalogUrl = $('setRemoteCatalogUrl').value.trim();
    state.appInfo.settings = await api.saveSettings({ connections, remoteCatalogUrl });
    $('settingsModal').style.display = 'none';
    showToast('设置已保存');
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
    const pct = Math.min(100, Math.max(0, Number(p.percent) || 0));
    $('dlProgressBar').style.width = `${pct}%`;
    $('dlPercentText').textContent = `${pct}%`;
    $('dlSpeedText').textContent = `速度：${fmtSpeed(p.speedBytesPerSec)}（${p.connections || 1} 线程）`;
    $('dlSizeText').textContent = `已下载：${fmtBytes(p.downloadedBytes)} / ${fmtBytes(p.totalBytes)}`;
    $('dlEtaText').textContent = `剩余时间：${fmtEta(p.etaSeconds)}`;
  });

  api.onWriteProgress((p) => {
    if (typeof p.percent === 'number') {
      const pct = Math.min(100, Math.max(0, p.percent));
      $('wrProgressBar').style.width = `${pct}%`;
      $('wrPercentText').textContent = `${pct.toFixed(1)}%`;
    }
    if (p.speedBytesPerSec) {
      $('wrSpeedText').textContent = `写入速度：${fmtSpeed(p.speedBytesPerSec)}`;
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
