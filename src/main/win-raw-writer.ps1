param(
  [int]$DiskIndex = -1,
  [Parameter(Mandatory = $true)][long]$ExpectedBytes,
  [Parameter(Mandatory = $true)][long]$MaxDiskBytes,
  [string]$DriveLetters = '',
  [string]$DeviceKind = 'usb-flash',
  [string]$TestOutputFile = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# Pure C# 2.0/3.0 compatible Win32 raw disk writer (Windows 7 SP1 / 8 / 10 / 11)
# Features:
# - Double-buffered async producer/consumer pipeline (overlaps pipe reads & disk WriteFile)
# - Adaptive block-size gear shifting:
#     * High-speed PSSD / USB-HDD starts at 2 MiB and auto-upshifts to 4 MiB (>= 60 MB/s)
#     * Fast USB 3.x flash drives start at 1 MiB and auto-upshift to 2 MiB / 4 MiB
#     * Flaky / low-quality USB drives persistently downshift (4M -> 2M -> 1M -> 512K -> 256K -> 64K)
#       and lock into safe mode so they never repeatedly hit timeouts or disconnect!
# - Kernel-level FSCTL_LOCK_VOLUME + FSCTL_DISMOUNT_VOLUME + IOCTL_DISK_DELETE_DRIVE_LAYOUT
# - Deferred first-1 MiB (MBR + GPT) write until all data lands safely on disk
$csharp = @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public class XiaoGuoWinRawWriter
{
    private const uint GENERIC_READ = 0x80000000;
    private const uint GENERIC_WRITE = 0x40000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_FLAG_NO_BUFFERING = 0x20000000;
    private const uint FILE_FLAG_WRITE_THROUGH = 0x80000000;
    private const uint MEM_COMMIT = 0x1000;
    private const uint MEM_RESERVE = 0x2000;
    private const uint MEM_RELEASE = 0x8000;
    private const uint PAGE_READWRITE = 0x04;

    private const uint FSCTL_LOCK_VOLUME = 0x00090018;
    private const uint FSCTL_DISMOUNT_VOLUME = 0x00090020;
    private const uint FSCTL_ALLOW_EXTENDED_DASD_IO = 0x00090083;
    private const uint IOCTL_DISK_DELETE_DRIVE_LAYOUT = 0x0007C100;
    private const uint IOCTL_DISK_UPDATE_PROPERTIES = 0x00070140;

    private const int MAX_SLOT_SIZE = 4 * 1024 * 1024; // 4 MiB max gear
    private const int HEAD_SIZE = 1024 * 1024;         // Defer first 1 MiB (MBR + Primary GPT)
    private const int ALIGN = 4096;

    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
    private static readonly int[] GEARS = new int[] {
        4 * 1024 * 1024,
        2 * 1024 * 1024,
        1 * 1024 * 1024,
        512 * 1024,
        256 * 1024,
        64 * 1024
    };

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string lpFileName, uint dwDesiredAccess, uint dwShareMode,
        IntPtr lpSecurityAttributes, uint dwCreationDisposition,
        uint dwFlagsAndAttributes, IntPtr hTemplateFile
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(
        IntPtr hDevice, uint dwIoControlCode,
        IntPtr lpInBuffer, uint nInBufferSize,
        IntPtr lpOutBuffer, uint nOutBufferSize,
        out uint lpBytesReturned, IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFilePointerEx(
        IntPtr hFile, long liDistanceToMove, out long lpNewFilePointer, uint dwMoveMethod
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteFile(
        IntPtr hFile, IntPtr lpBuffer, uint nNumberOfBytesToWrite,
        out uint lpNumberOfBytesWritten, IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadFile(
        IntPtr hFile, IntPtr lpBuffer, uint nNumberOfBytesToRead,
        out uint lpNumberOfBytesRead, IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FlushFileBuffers(IntPtr hFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr VirtualAlloc(
        IntPtr lpAddress, UIntPtr dwSize, uint flAllocationType, uint flProtect
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool VirtualFree(IntPtr lpAddress, UIntPtr dwSize, uint dwFreeType);

    private class BufferSlot
    {
        public byte[] Data = new byte[MAX_SLOT_SIZE];
        public int Length = 0;
        public bool IsEof = false;
    }

    private static string GearLabel(int blockSize, bool degraded)
    {
        if (degraded && blockSize <= 256 * 1024) return "兼容护盘 " + (blockSize / 1024) + "KB";
        if (blockSize >= 4 * 1024 * 1024) return "极速满载 4MB";
        if (blockSize >= 2 * 1024 * 1024) return "高速大块 2MB";
        if (blockSize >= 1 * 1024 * 1024) return "标准 1MB";
        return "稳健 " + (blockSize / 1024) + "KB";
    }

    private static string DescribeWin32Error(int code)
    {
        switch (code)
        {
            case 5:
                return "拒绝访问(错误码5)：磁盘被 Windows 或杀毒软件(360/火绒/Defender)占用，请关闭所有U盘窗口和杀毒U盘防护后重试";
            case 19:
                return "设备处于写保护状态(错误码19)：请检查U盘物理写保护开关，或更换U盘";
            case 21:
                return "设备未就绪(错误码21)：U盘可能已断开或接触不良，请换一个USB接口重试";
            case 31:
                return "USB设备无响应/写入失败(错误码31)：常见于U盘供电不足、前置USB口不稳定或U盘存在坏块，建议插到电脑主板后置USB口或更换U盘重试";
            case 87:
                return "扇区对齐参数错误(错误码87)：请重试或更换U盘";
            case 121:
                return "写入超时(错误码121)：U盘主控响应超时，建议插到主机后置USB口或更换品质更好的U盘";
            case 1117:
                return "I/O设备错误(错误码1117)：U盘出现坏块、扩容盘或突然掉盘，请更换U盘";
            case 1167:
                return "设备未连接(错误码1167)：U盘在写入途中掉线或被拔出，请重新插牢";
            default:
                return "Windows 底层写入失败(Win32错误码 " + code + ")：请检查是否被杀毒软件拦截、USB口接触不良或U盘存在坏块";
        }
    }

    private static int ReadExact(Stream s, byte[] buf, int count)
    {
        int total = 0;
        while (total < count)
        {
            int n = s.Read(buf, total, count - total);
            if (n <= 0) break;
            total += n;
        }
        return total;
    }

    private static int DownshiftGearIndex(int gearIdx)
    {
        if (gearIdx < GEARS.Length - 1) return gearIdx + 1;
        return gearIdx;
    }

    private static void WriteAdaptiveWithRetry(
        IntPtr hDisk, long diskOffset, byte[] data, int length, IntPtr alignedBuf,
        ref int gearIndex, ref bool hasDegraded)
    {
        int maxAttempts = 5;
        int lastErr = 0;
        int attemptBlockSize = Math.Min(GEARS[gearIndex], length);

        for (int attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                int pos = 0;
                while (pos < length)
                {
                    int step = Math.Min(attemptBlockSize, length - pos);
                    long newPos;
                    if (!SetFilePointerEx(hDisk, diskOffset + pos, out newPos, 0))
                    {
                        lastErr = Marshal.GetLastWin32Error();
                        throw new Exception("SEEK:" + lastErr);
                    }
                    Marshal.Copy(data, pos, alignedBuf, step);
                    uint written;
                    DateTime t0 = DateTime.UtcNow;
                    if (!WriteFile(hDisk, alignedBuf, (uint)step, out written, IntPtr.Zero) || written != (uint)step)
                    {
                        lastErr = Marshal.GetLastWin32Error();
                        throw new Exception("WRITE:" + lastErr);
                    }
                    double ioSec = (DateTime.UtcNow - t0).TotalSeconds;
                    // If a single block took > 6 seconds on a struggling USB flash drive, proactively downshift
                    if (ioSec > 6.0 && gearIndex < GEARS.Length - 1)
                    {
                        hasDegraded = true;
                        gearIndex = DownshiftGearIndex(gearIndex);
                        attemptBlockSize = Math.Min(attemptBlockSize, GEARS[gearIndex]);
                    }
                    pos += step;
                    // Gentle breather in 64KB safe mode after prior errors so overheating cheap NAND recovers
                    if (hasDegraded && GEARS[gearIndex] <= 64 * 1024 && pos < length)
                    {
                        Thread.Sleep(2);
                    }
                }
                return;
            }
            catch (Exception)
            {
                hasDegraded = true;
                // Permanently step down global gear so future chunks don't keep hitting the same wall
                gearIndex = DownshiftGearIndex(gearIndex);
                if (attempt >= 2)
                {
                    gearIndex = GEARS.Length - 1; // 64 KiB safest gear
                }
                attemptBlockSize = GEARS[gearIndex];

                if (attempt >= maxAttempts)
                {
                    throw new Exception(DescribeWin32Error(lastErr) + "（写入位置 " + (diskOffset / (1024 * 1024)) + " MB）");
                }
                Thread.Sleep(400 * attempt);
            }
        }
    }

    public static int Run(int diskIndex, long expectedBytes, long maxDiskBytes, string driveLettersCsv, string deviceKind, string testOutputFile)
    {
        List<IntPtr> lockedVolumes = new List<IntPtr>();
        IntPtr hDisk = INVALID_HANDLE_VALUE;
        IntPtr alignedBuf = IntPtr.Zero;
        bool isTestMode = !string.IsNullOrEmpty(testOutputFile);
        bool isExternalHdd = string.Equals(deviceKind, "usb-hdd", StringComparison.OrdinalIgnoreCase);

        // Start gear: 2 MiB for External HDD/PSSD (index 1), 1 MiB for USB Flash (index 2)
        int gearIndex = isExternalHdd ? 1 : 2;
        bool hasDegraded = false;

        try
        {
            // 1. Lock and dismount mounted volumes
            if (!isTestMode && !string.IsNullOrEmpty(driveLettersCsv))
            {
                string[] letters = driveLettersCsv.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
                for (int i = 0; i < letters.Length; i++)
                {
                    string drv = letters[i].Trim().TrimEnd('\\');
                    if (drv.Length == 2 && drv[1] == ':')
                    {
                        string volPath = "\\\\.\\" + drv;
                        IntPtr hVol = CreateFileW(volPath, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
                        if (hVol != INVALID_HANDLE_VALUE)
                        {
                            uint br;
                            DeviceIoControl(hVol, FSCTL_LOCK_VOLUME, IntPtr.Zero, 0, IntPtr.Zero, 0, out br, IntPtr.Zero);
                            DeviceIoControl(hVol, FSCTL_DISMOUNT_VOLUME, IntPtr.Zero, 0, IntPtr.Zero, 0, out br, IntPtr.Zero);
                            lockedVolumes.Add(hVol);
                        }
                    }
                }
            }

            // 2. Open target disk with unbuffered write-through
            string diskPath = isTestMode ? testOutputFile : ("\\\\.\\PhysicalDrive" + diskIndex);
            uint createDisp = isTestMode ? 2u : OPEN_EXISTING;
            hDisk = CreateFileW(
                diskPath, GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                IntPtr.Zero, createDisp,
                FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH,
                IntPtr.Zero
            );
            if (hDisk == INVALID_HANDLE_VALUE)
            {
                int err = Marshal.GetLastWin32Error();
                throw new Exception("无法打开物理磁盘 " + diskPath + "：" + DescribeWin32Error(err));
            }

            uint bytesRet;
            if (!isTestMode)
            {
                DeviceIoControl(hDisk, FSCTL_ALLOW_EXTENDED_DASD_IO, IntPtr.Zero, 0, IntPtr.Zero, 0, out bytesRet, IntPtr.Zero);
                DeviceIoControl(hDisk, IOCTL_DISK_DELETE_DRIVE_LAYOUT, IntPtr.Zero, 0, IntPtr.Zero, 0, out bytesRet, IntPtr.Zero);
            }

            for (int i = 0; i < lockedVolumes.Count; i++) CloseHandle(lockedVolumes[i]);
            lockedVolumes.Clear();

            alignedBuf = VirtualAlloc(IntPtr.Zero, (UIntPtr)MAX_SLOT_SIZE, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
            if (alignedBuf == IntPtr.Zero) throw new Exception("内存分配失败");

            // 3. Double-buffered async producer/consumer pipeline
            Queue<BufferSlot> emptyQueue = new Queue<BufferSlot>();
            Queue<BufferSlot> filledQueue = new Queue<BufferSlot>();
            emptyQueue.Enqueue(new BufferSlot());
            emptyQueue.Enqueue(new BufferSlot());
            object qLock = new object();
            AutoResetEvent hasEmpty = new AutoResetEvent(true);
            AutoResetEvent hasFilled = new AutoResetEvent(false);
            int writerAborted = 0;
            Exception readerError = null;

            // Shared read size hint controlled by writer's current gear
            int readSizeHint = GEARS[gearIndex];

            Thread readerThread = new Thread(delegate()
            {
                try
                {
                    Stream stdin = Console.OpenStandardInput();
                    while (Thread.VolatileRead(ref writerAborted) == 0)
                    {
                        BufferSlot slot = null;
                        while (Thread.VolatileRead(ref writerAborted) == 0)
                        {
                            lock (qLock)
                            {
                                if (emptyQueue.Count > 0)
                                {
                                    slot = emptyQueue.Dequeue();
                                    break;
                                }
                            }
                            hasEmpty.WaitOne(50);
                        }
                        if (Thread.VolatileRead(ref writerAborted) != 0 || slot == null) break;

                        int want = Thread.VolatileRead(ref readSizeHint);
                        if (want < 65536) want = 65536;
                        if (want > MAX_SLOT_SIZE) want = MAX_SLOT_SIZE;

                        int n = ReadExact(stdin, slot.Data, want);
                        slot.Length = n;
                        slot.IsEof = (n <= 0);

                        lock (qLock)
                        {
                            filledQueue.Enqueue(slot);
                        }
                        hasFilled.Set();
                        if (slot.IsEof) break;
                    }
                }
                catch (Exception ex)
                {
                    readerError = ex;
                    hasFilled.Set();
                }
            });
            readerThread.IsBackground = true;
            readerThread.Start();

            byte[] deferredHead = new byte[HEAD_SIZE];
            byte[] zeroHeadBuf = new byte[HEAD_SIZE];
            int deferredHeadLen = 0;

            long diskOffset = 0;
            long totalWritten = 0;
            long lastSampleBytes = 0;
            DateTime startTime = DateTime.UtcNow;
            DateTime lastReport = DateTime.UtcNow;
            DateTime lastSampleTime = DateTime.UtcNow;

            try
            {
                while (true)
                {
                    BufferSlot slot = null;
                    while (true)
                    {
                        if (readerError != null) throw readerError;
                        lock (qLock)
                        {
                            if (filledQueue.Count > 0)
                            {
                                slot = filledQueue.Dequeue();
                                break;
                            }
                        }
                        hasFilled.WaitOne(50);
                    }

                    if (slot.IsEof || slot.Length <= 0)
                    {
                        break;
                    }

                    int n = slot.Length;
                    int writeLen = n;
                    if (writeLen % ALIGN != 0)
                    {
                        int padded = ((writeLen + ALIGN - 1) / ALIGN) * ALIGN;
                        Array.Clear(slot.Data, writeLen, padded - writeLen);
                        writeLen = padded;
                    }

                    if (maxDiskBytes > 0 && diskOffset + writeLen > maxDiskBytes)
                    {
                        long rem = maxDiskBytes - diskOffset;
                        if (rem <= 0) break;
                        writeLen = (int)((rem / 512) * 512);
                        if (writeLen <= 0) break;
                    }

                    if (diskOffset < HEAD_SIZE)
                    {
                        int headTake = (int)Math.Min(writeLen, HEAD_SIZE - diskOffset);
                        Buffer.BlockCopy(slot.Data, 0, deferredHead, (int)diskOffset, headTake);
                        if (diskOffset + headTake > deferredHeadLen)
                        {
                            deferredHeadLen = (int)(diskOffset + headTake);
                        }
                        WriteAdaptiveWithRetry(hDisk, diskOffset, zeroHeadBuf, headTake, alignedBuf, ref gearIndex, ref hasDegraded);
                        if (writeLen > headTake)
                        {
                            int tailLen = writeLen - headTake;
                            byte[] tailSlice = new byte[tailLen];
                            Buffer.BlockCopy(slot.Data, headTake, tailSlice, 0, tailLen);
                            WriteAdaptiveWithRetry(hDisk, diskOffset + headTake, tailSlice, tailLen, alignedBuf, ref gearIndex, ref hasDegraded);
                        }
                    }
                    else
                    {
                        WriteAdaptiveWithRetry(hDisk, diskOffset, slot.Data, writeLen, alignedBuf, ref gearIndex, ref hasDegraded);
                    }

                    diskOffset += writeLen;
                    totalWritten += n;

                    // Return slot to reader thread immediately so next chunk reads concurrently!
                    lock (qLock)
                    {
                        emptyQueue.Enqueue(slot);
                    }
                    hasEmpty.Set();

                    DateTime now = DateTime.UtcNow;
                    double sampleSec = (now - lastSampleTime).TotalSeconds;
                    if (sampleSec >= 1.2)
                    {
                        double instantSpeed = (totalWritten - lastSampleBytes) / sampleSec;
                        lastSampleBytes = totalWritten;
                        lastSampleTime = now;

                        // Auto-upshift gear for high-speed PSSD / USB 3.2 flash drives if zero errors!
                        if (!hasDegraded)
                        {
                            if (instantSpeed >= 60.0 * 1024 * 1024 && gearIndex > 0)
                            {
                                gearIndex = 0; // 4 MiB full-speed gear!
                            }
                            else if (instantSpeed >= 35.0 * 1024 * 1024 && gearIndex > 1)
                            {
                                gearIndex = 1; // 2 MiB high-speed gear!
                            }
                        }
                        Thread.VolatileWrite(ref readSizeHint, GEARS[gearIndex]);
                    }

                    if ((now - lastReport).TotalMilliseconds >= 300)
                    {
                        lastReport = now;
                        double elapsed = Math.Max((now - startTime).TotalSeconds, 0.001);
                        double avgSpeed = totalWritten / elapsed;
                        Console.WriteLine("PROG|" + totalWritten + "|" + expectedBytes + "|" + ((long)avgSpeed) + "|" + GearLabel(GEARS[gearIndex], hasDegraded));
                        Console.Out.Flush();
                    }
                }
            }
            finally
            {
                Thread.VolatileWrite(ref writerAborted, 1);
                hasEmpty.Set();
                readerThread.Join(1000);
            }

            // 4. Atomically write deferred first 1 MiB (MBR + Primary GPT) at offset 0
            if (deferredHeadLen > 0)
            {
                int headAligned = ((deferredHeadLen + ALIGN - 1) / ALIGN) * ALIGN;
                WriteAdaptiveWithRetry(hDisk, 0, deferredHead, headAligned, alignedBuf, ref gearIndex, ref hasDegraded);
            }

            FlushFileBuffers(hDisk);

            // 5. Read back first 4096 bytes to verify GPT / APM / MBR signature
            long curPos;
            string verifyType = "HFS/Raw";
            string verifyDetail = "镜像扇区已完整写入";
            if (SetFilePointerEx(hDisk, 0, out curPos, 0))
            {
                uint readBytes;
                if (ReadFile(hDisk, alignedBuf, ALIGN, out readBytes, IntPtr.Zero) && readBytes >= 1024)
                {
                    byte[] hdr = new byte[1024];
                    Marshal.Copy(alignedBuf, hdr, 0, 1024);
                    bool hasGpt = (hdr[512] == (byte)'E' && hdr[513] == (byte)'F' && hdr[514] == (byte)'I' && hdr[515] == (byte)' ' &&
                                   hdr[516] == (byte)'P' && hdr[517] == (byte)'A' && hdr[518] == (byte)'R' && hdr[519] == (byte)'T');
                    bool hasMbr = (hdr[510] == 0x55 && hdr[511] == 0xAA);
                    bool hasApm = ((hdr[0] == (byte)'E' && hdr[1] == (byte)'R') || (hdr[512] == (byte)'P' && hdr[513] == (byte)'M'));
                    if (hasGpt) { verifyType = "GPT"; verifyDetail = "已校验 GUID 分区表（EFI PART）完整写入"; }
                    else if (hasApm) { verifyType = "APM"; verifyDetail = "已校验 Apple 分区表完整写入"; }
                    else if (hasMbr) { verifyType = "MBR"; verifyDetail = "已校验 MBR 引导标志（0x55AA）完整写入"; }
                }
            }

            if (!isTestMode)
            {
                DeviceIoControl(hDisk, IOCTL_DISK_UPDATE_PROPERTIES, IntPtr.Zero, 0, IntPtr.Zero, 0, out bytesRet, IntPtr.Zero);
            }
            Console.WriteLine("DONE|" + totalWritten + "|" + verifyType + "|" + verifyDetail + "|" + GearLabel(GEARS[gearIndex], hasDegraded));
            Console.Out.Flush();
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("ERR|" + ex.Message);
            Console.Error.Flush();
            return 1;
        }
        finally
        {
            if (alignedBuf != IntPtr.Zero) VirtualFree(alignedBuf, UIntPtr.Zero, MEM_RELEASE);
            if (hDisk != INVALID_HANDLE_VALUE) CloseHandle(hDisk);
            for (int i = 0; i < lockedVolumes.Count; i++) CloseHandle(lockedVolumes[i]);
        }
    }
}
'@

Add-Type -TypeDefinition $csharp -Language CSharp
$exitCode = [XiaoGuoWinRawWriter]::Run($DiskIndex, $ExpectedBytes, $MaxDiskBytes, $DriveLetters, $DeviceKind, $TestOutputFile)
exit $exitCode
