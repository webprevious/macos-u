const { execFile } = require('child_process');
const os = require('os');

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { windowsHide: true, maxBuffer: 10 * 1024 * 1024, timeout: 15000, ...options },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        } else {
          resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        }
      }
    );
  });
}

function formatSizeGb(bytes) {
  if (!bytes || bytes <= 0) return '0 GB';
  const gb = bytes / (1000 ** 3);
  if (gb >= 1000) return `${(gb / 1000).toFixed(2)} TB`;
  if (gb >= 100) return `${Math.round(gb)} GB`;
  return `${gb.toFixed(1)} GB`;
}

/**
 * Windows 7 / 8 / 10 / 11 external USB disk detector.
 * Uses WMI (works natively on Windows 7 PowerShell 2.0+ through Windows 11)
 * and augments with MSFT_Disk (Get-Disk) when available on Win 8/10/11 to catch
 * modern UASP / NVMe-over-USB external SSD enclosures accurately.
 * STRICTLY EXCLUDES system/boot/internal disks.
 */
async function listWindowsDisks() {
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$sysDrive = ($env:SystemDrive).TrimEnd('\\')
$diskExtra = @{}
if (Get-Command Get-Disk -ErrorAction SilentlyContinue) {
  Get-Disk | ForEach-Object {
    $diskExtra[[int]$_.Number] = @{
      BusType = [string]$_.BusType
      IsSystem = [bool]$_.IsSystem
      IsBoot = [bool]$_.IsBoot
      FriendlyName = [string]$_.FriendlyName
      IsReadOnly = [bool]$_.IsReadOnly
    }
  }
}

$results = @()
$drives = Get-WmiObject Win32_DiskDrive
foreach ($d in $drives) {
  $idx = [int]$d.Index
  $extra = $diskExtra[$idx]
  $busType = if ($extra) { $extra.BusType } else { '' }
  $isSys = if ($extra) { ($extra.IsSystem -or $extra.IsBoot) } else { $false }
  $media = [string]$d.MediaType
  $iface = [string]$d.InterfaceType
  $pnp = [string]$d.PNPDeviceID

  # Gather mounted drive letters & labels on this physical disk
  $letters = @()
  $volumes = @()
  $parts = Get-WmiObject -Query ("ASSOCIATORS OF {Win32_DiskDrive.DeviceID='" + $d.DeviceID.Replace('\\','\\\\') + "'} WHERE AssocClass = Win32_DiskDriveToDiskPartition")
  foreach ($p in $parts) {
    $lds = Get-WmiObject -Query ("ASSOCIATORS OF {Win32_DiskPartition.DeviceID='" + $p.DeviceID + "'} WHERE AssocClass = Win32_LogicalDiskToPartition")
    foreach ($ld in $lds) {
      $id = [string]$ld.DeviceID
      if ($id -ieq $sysDrive) { $isSys = $true }
      $letters += $id
      $lbl = [string]$ld.VolumeName
      if ($lbl) { $volumes += ($id + ' (' + $lbl + ')') } else { $volumes += $id }
    }
  }

  # Determine whether this is an external USB flash drive or external USB hard drive / SSD
  $isUsbBus = ($iface -ieq 'USB') -or ($busType -ieq 'USB') -or ($pnp -match '^USBSTOR\\\\') -or ($pnp -match '^USB\\\\')
  $isRemovable = ($media -match 'Removable')
  $isExternalMedia = ($media -match 'External')
  $isInternalBus = ($busType -in @('NVMe','SATA','SAS','RAID','ATAPI','ATA','Spaces','Virtual','File Backed Virtual','iSCSI','Fibre Channel'))

  if ($isSys) { continue }
  if (-not ($isUsbBus -or $isRemovable -or $isExternalMedia)) { continue }
  if ($isInternalBus -and (-not $isUsbBus)) { continue }
  $sizeBytes = [int64]$d.Size
  if ($sizeBytes -le 0) { continue }

  # Classify U盘 (usb-flash) vs 移动硬盘 (usb-hdd)
  $kind = 'usb-flash'
  if ((-not $isRemovable) -or $isExternalMedia -or ($sizeBytes -ge 300000000000)) {
    $kind = 'usb-hdd'
  }

  $modelName = if ($extra -and $extra.FriendlyName) { $extra.FriendlyName } else { [string]$d.Model }
  $results += New-Object PSObject -Property @{
    index = $idx
    devicePath = [string]$d.DeviceID
    model = $modelName.Trim()
    sizeBytes = $sizeBytes
    kind = $kind
    busType = if ($busType) { $busType } else { $iface }
    mediaType = $media
    driveLetters = $letters
    volumeLabels = $volumes
    isReadOnly = if ($extra) { [bool]$extra.IsReadOnly } else { $false }
    isSystem = $false
  }
}

if ($results.Count -eq 0) {
  Write-Output '[]'
} elseif ($results.Count -eq 1) {
  Write-Output ('[' + ($results[0] | ConvertTo-Json -Compress -Depth 4) + ']')
} else {
  Write-Output ($results | ConvertTo-Json -Compress -Depth 4)
}
`;

  // Note: PowerShell 2.0 on pristine Win7 doesn't have ConvertTo-Json, so handle fallback cleanly!
  const psScriptWin7Safe = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$sysDrive = ($env:SystemDrive).TrimEnd('\\')
$diskExtra = @{}
if (Get-Command Get-Disk -ErrorAction SilentlyContinue) {
  Get-Disk | ForEach-Object {
    $diskExtra[[int]$_.Number] = @{
      BusType = [string]$_.BusType
      IsSystem = [bool]$_.IsSystem
      IsBoot = [bool]$_.IsBoot
      FriendlyName = [string]$_.FriendlyName
      IsReadOnly = [bool]$_.IsReadOnly
    }
  }
}
$lines = @()
$drives = Get-WmiObject Win32_DiskDrive
foreach ($d in $drives) {
  $idx = [int]$d.Index
  $extra = $diskExtra[$idx]
  $busType = if ($extra) { $extra.BusType } else { '' }
  $isSys = if ($extra) { ($extra.IsSystem -or $extra.IsBoot) } else { $false }
  $media = [string]$d.MediaType
  $iface = [string]$d.InterfaceType
  $pnp = [string]$d.PNPDeviceID
  $letters = @()
  $volumes = @()
  $parts = Get-WmiObject -Query ("ASSOCIATORS OF {Win32_DiskDrive.DeviceID='" + $d.DeviceID.Replace('\\','\\\\') + "'} WHERE AssocClass = Win32_DiskDriveToDiskPartition")
  foreach ($p in $parts) {
    $lds = Get-WmiObject -Query ("ASSOCIATORS OF {Win32_DiskPartition.DeviceID='" + $p.DeviceID + "'} WHERE AssocClass = Win32_LogicalDiskToPartition")
    foreach ($ld in $lds) {
      $id = [string]$ld.DeviceID
      if ($id -ieq $sysDrive) { $isSys = $true }
      $letters += $id
      $lbl = ([string]$ld.VolumeName).Replace('|',' ').Replace(';', ' ')
      if ($lbl) { $volumes += ($id + ' (' + $lbl + ')') } else { $volumes += $id }
    }
  }
  $isUsbBus = ($iface -ieq 'USB') -or ($busType -ieq 'USB') -or ($pnp -match '^USBSTOR\\\\') -or ($pnp -match '^USB\\\\')
  $isRemovable = ($media -match 'Removable')
  $isExternalMedia = ($media -match 'External')
  $isInternalBus = ($busType -in @('NVMe','SATA','SAS','RAID','ATAPI','ATA','Spaces','Virtual','File Backed Virtual','iSCSI','Fibre Channel'))
  if ($isSys) { continue }
  if (-not ($isUsbBus -or $isRemovable -or $isExternalMedia)) { continue }
  if ($isInternalBus -and (-not $isUsbBus)) { continue }
  $sizeBytes = [int64]$d.Size
  if ($sizeBytes -le 0) { continue }
  $kind = 'usb-flash'
  if ((-not $isRemovable) -or $isExternalMedia -or ($sizeBytes -ge 300000000000)) {
    $kind = 'usb-hdd'
  }
  $modelName = if ($extra -and $extra.FriendlyName) { $extra.FriendlyName } else { [string]$d.Model }
  $modelClean = $modelName.Trim().Replace('|',' ')
  $busOut = if ($busType) { $busType } else { $iface }
  $roOut = if ($extra -and $extra.IsReadOnly) { '1' } else { '0' }
  $lines += ("DISK|" + $idx + "|" + $d.DeviceID + "|" + $modelClean + "|" + $sizeBytes + "|" + $kind + "|" + $busOut + "|" + ($letters -join ',') + "|" + ($volumes -join ';') + "|" + $roOut)
}
$lines -join "\`n"
`;

  const encoded = Buffer.from(psScriptWin7Safe, 'utf16le').toString('base64');
  // Use system powershell.exe (present on ALL Windows 7/8/10/11 machines!)
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    encoded
  ]);

  const disks = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('DISK|')) continue;
    const parts = line.split('|');
    if (parts.length < 10) continue;
    const index = parseInt(parts[1], 10);
    const devicePath = parts[2];
    const model = parts[3] || `USB 设备 #${index}`;
    const sizeBytes = Number(parts[4]) || 0;
    const kind = parts[5] === 'usb-hdd' ? 'usb-hdd' : 'usb-flash';
    const busType = parts[6] || 'USB';
    const driveLetters = parts[7] ? parts[7].split(',').filter(Boolean) : [];
    const volumeLabels = parts[8] ? parts[8].split(';').filter(Boolean) : [];
    const isReadOnly = parts[9] === '1';

    disks.push({
      id: devicePath,
      index,
      devicePath,
      rawDevicePath: devicePath,
      model,
      sizeBytes,
      sizeText: formatSizeGb(sizeBytes),
      kind,
      kindLabel: kind === 'usb-hdd' ? '移动硬盘' : 'U盘',
      busType,
      driveLetters,
      volumeLabels,
      isReadOnly,
      isExternal: true,
      platform: 'win32'
    });
  }
  return disks;
}

/**
 * Simple plist value extractor for macOS `diskutil list -plist` and `diskutil info -plist`.
 */
function parseSimplePlistDict(xml) {
  const result = {};
  const pairRe = /<key>([^<]+)<\/key>\s*(?:<string>([^<]*)<\/string>|<integer>(-?\d+)<\/integer>|<(true|false)\/>)/g;
  let m;
  while ((m = pairRe.exec(xml)) !== null) {
    const key = m[1];
    if (m[2] !== undefined) result[key] = m[2];
    else if (m[3] !== undefined) result[key] = Number(m[3]);
    else if (m[4] !== undefined) result[key] = m[4] === 'true';
  }
  return result;
}

async function listMacDisks() {
  const { stdout } = await execFileAsync('diskutil', ['list', '-plist', 'external', 'physical']);
  const wholeMatch = /<key>WholeDisks<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(stdout);
  if (!wholeMatch) return [];
  const diskIds = [];
  const strRe = /<string>(disk\d+)<\/string>/g;
  let m;
  while ((m = strRe.exec(wholeMatch[1])) !== null) {
    diskIds.push(m[1]);
  }

  const disks = [];
  for (const diskId of diskIds) {
    try {
      const { stdout: infoXml } = await execFileAsync('diskutil', ['info', '-plist', `/dev/${diskId}`]);
      const info = parseSimplePlistDict(infoXml);
      if (info.Internal === true) continue;
      if (info.VirtualOrPhysical && info.VirtualOrPhysical !== 'Physical') continue;
      const sizeBytes = Number(info.TotalSize || info.Size || 0);
      if (sizeBytes <= 0) continue;

      // Get child mounted volume names for user clarity
      const volumeLabels = [];
      try {
        const { stdout: listTxt } = await execFileAsync('diskutil', ['list', `/dev/${diskId}`]);
        const volRe = /^\s*\d+:\s+\S+\s+(.+?)\s+[\d.]+\s+[KMGT]B\s+(disk\d+s\d+)/gm;
        let vm;
        while ((vm = volRe.exec(listTxt)) !== null) {
          const vname = vm[1].trim();
          if (vname && vname !== 'EFI' && !vname.startsWith('Apple_')) {
            volumeLabels.push(`${vname} (${vm[2]})`);
          }
        }
      } catch (_) {
        // optional
      }

      const isRemovable = Boolean(info.RemovableMedia || info.Removable);
      const kind = !isRemovable || sizeBytes >= 300000000000 ? 'usb-hdd' : 'usb-flash';
      const model = (info.MediaName || info.IORegistryEntryName || `外置磁盘 ${diskId}`).trim();

      disks.push({
        id: `/dev/${diskId}`,
        diskId,
        devicePath: `/dev/${diskId}`,
        rawDevicePath: `/dev/r${diskId}`,
        model,
        sizeBytes,
        sizeText: formatSizeGb(sizeBytes),
        kind,
        kindLabel: kind === 'usb-hdd' ? '移动硬盘' : 'U盘',
        busType: info.BusProtocol || 'USB',
        driveLetters: [diskId],
        volumeLabels,
        isReadOnly: Boolean(info.WritableMedia === false),
        isExternal: true,
        platform: 'darwin'
      });
    } catch (_) {
      // skip transient/unreadable device
    }
  }
  return disks;
}

async function listExternalDisks() {
  if (process.platform === 'win32') {
    return listWindowsDisks();
  }
  if (process.platform === 'darwin') {
    return listMacDisks();
  }
  return [];
}

/**
 * Hard safety check right before formatting/writing.
 * Ensures the target disk is currently connected, is genuinely an external USB flash drive or USB HDD/SSD,
 * is NOT the OS system disk, and matches the exact device the user confirmed.
 */
async function assertSafeTargetDisk(expectedDeviceId, expectedSizeBytes) {
  const disks = await listExternalDisks();
  const matched = disks.find((d) => d.id === expectedDeviceId);
  if (!matched) {
    throw new Error('未检测到所选的 U 盘或移动硬盘（可能已拔出或不符合安全外置设备条件），已中止写入以保护数据安全');
  }
  if (!matched.isExternal) {
    throw new Error('安全拦截：禁止向非外置系统磁盘写入数据！');
  }
  if (matched.isReadOnly) {
    throw new Error('目标 U 盘或移动硬盘处于写保护/只读状态，请检查物理写保护开关后重试');
  }
  if (expectedSizeBytes && Math.abs(matched.sizeBytes - expectedSizeBytes) > 1024 * 1024 * 1024) {
    throw new Error('安全拦截：检测到设备容量与确认时不一致（可能拔插换盘），请重新选择并确认！');
  }
  return matched;
}

async function checkIsAdmin() {
  if (process.platform === 'win32') {
    try {
      await execFileAsync('net', ['session']);
      return true;
    } catch (_) {
      return false;
    }
  }
  if (process.platform === 'darwin') {
    return typeof process.getuid === 'function' ? process.getuid() === 0 : false;
  }
  return false;
}

async function getFreeDiskSpace(targetDir) {
  try {
    if (process.platform === 'win32') {
      const root = (targetDir || 'C:\\').slice(0, 2);
      const { stdout } = await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-WmiObject Win32_LogicalDisk -Filter "DeviceID='${root}'").FreeSpace`
      ]);
      const n = Number(stdout.trim());
      return Number.isFinite(n) ? n : 0;
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('df', ['-k', targetDir]);
      const lines = stdout.trim().split(/\r?\n/);
      if (lines.length >= 2) {
        const cols = lines[1].trim().split(/\s+/);
        const availKb = Number(cols[3]);
        return Number.isFinite(availKb) ? availKb * 1024 : 0;
      }
    }
  } catch (_) {
    // ignore
  }
  return 0;
}

/**
 * On Windows, picks a local fixed drive prioritizing D:, E:, F:, G: (avoiding C: drive)
 * for storing large macOS DMG packages. Prefers the first D/E/F/G drive with >= 25GB free,
 * or otherwise the D/E/F/G fixed drive with the largest free space.
 */
async function pickPreferredWindowsDataDrive(preferredLetters = ['D:', 'E:', 'F:', 'G:']) {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-WmiObject Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { \"$($_.DeviceID)|$($_.FreeSpace)\" }"
    ]);
    const map = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      const parts = line.trim().split('|');
      if (parts.length === 2) {
        const letter = parts[0].toUpperCase();
        const free = Number(parts[1]) || 0;
        map.set(letter, free);
      }
    }
    const candidates = preferredLetters
      .map((l) => l.toUpperCase())
      .filter((l) => map.has(l))
      .map((l) => ({ letter: l, freeBytes: map.get(l) }));

    if (candidates.length === 0) return null;

    // Prefer the first drive in D -> E -> F -> G order that has at least 25 GB free
    const enough = candidates.find((c) => c.freeBytes >= 25 * 1000 ** 3);
    if (enough) return enough;

    // Otherwise pick whichever of D/E/F/G has the most free space
    candidates.sort((a, b) => b.freeBytes - a.freeBytes);
    return candidates[0];
  } catch (_) {
    return null;
  }
}

module.exports = {
  listExternalDisks,
  assertSafeTargetDisk,
  checkIsAdmin,
  getFreeDiskSpace,
  pickPreferredWindowsDataDrive,
  formatSizeGb,
  parseSimplePlistDict
};
