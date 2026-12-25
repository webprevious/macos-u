param(
  [int]$DiskIndex = -1,
  [Parameter(Mandatory = $true)][long]$ExpectedBytes,
  [Parameter(Mandatory = $true)][long]$MaxDiskBytes,
  [string]$DriveLetters = '',
  [string]$TestOutputFile = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# Pure C# 2.0/3.0 compatible Win32 raw disk writer (works on Windows 7 SP1 / 8 / 10 / 11)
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
    private const uint FSCTL_UNLOCK_VOLUME = 0x0009001C;
    private const uint FSCTL_DISMOUNT_VOLUME = 0x00090020;
    private const uint FSCTL_ALLOW_EXTENDED_DASD_IO = 0x00090083;
    private const uint IOCTL_DISK_DELETE_DRIVE_LAYOUT = 0x0007C100;
    private const uint IOCTL_DISK_UPDATE_PROPERTIES = 0x00070140;

    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(
        IntPtr hDevice,
        uint dwIoControlCode,
        IntPtr lpInBuffer,
        uint nInBufferSize,
        IntPtr lpOutBuffer,
        uint nOutBufferSize,
        out uint lpBytesReturned,
        IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFilePointerEx(
        IntPtr hFile,
        long liDistanceToMove,
        out long lpNewFilePointer,
        uint dwMoveMethod
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteFile(
        IntPtr hFile,
        IntPtr lpBuffer,
        uint nNumberOfBytesToWrite,
        out uint lpNumberOfBytesWritten,
        IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadFile(
        IntPtr hFile,
        IntPtr lpBuffer,
        uint nNumberOfBytesToRead,
        out uint lpNumberOfBytesRead,
        IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FlushFileBuffers(IntPtr hFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr VirtualAlloc(
        IntPtr lpAddress,
        UIntPtr dwSize,
        uint flAllocationType,
        uint flProtect
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool VirtualFree(
        IntPtr lpAddress,
        UIntPtr dwSize,
        uint dwFreeType
    );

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

    private static void WriteAlignedWithRetry(IntPtr hDisk, long diskOffset, byte[] data, int length, IntPtr alignedBuf)
    {
        // Try writing full chunk first; on transient USB controller hiccup, retry and step down to 64 KiB blocks.
        int blockSize = length;
        int maxAttempts = 5;
        int lastErr = 0;

        for (int attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                int pos = 0;
                while (pos < length)
                {
                    int step = Math.Min(blockSize, length - pos);
                    long newPos;
                    if (!SetFilePointerEx(hDisk, diskOffset + pos, out newPos, 0))
                    {
                        lastErr = Marshal.GetLastWin32Error();
                        throw new Exception("SEEK:" + lastErr);
                    }
                    Marshal.Copy(data, pos, alignedBuf, step);
                    uint written;
                    if (!WriteFile(hDisk, alignedBuf, (uint)step, out written, IntPtr.Zero) || written != (uint)step)
                    {
                        lastErr = Marshal.GetLastWin32Error();
                        throw new Exception("WRITE:" + lastErr);
                    }
                    pos += step;
                }
                return;
            }
            catch (Exception)
            {
                if (attempt >= maxAttempts)
                {
                    throw new Exception(DescribeWin32Error(lastErr) + "（写入位置 " + (diskOffset / (1024 * 1024)) + " MB）");
                }
                // Step down transfer size to 64 KiB (safe for all USB 2.0 / SMI controllers & Windows 7)
                blockSize = 65536;
                Thread.Sleep(400 * attempt);
            }
        }
    }

    public static int Run(int diskIndex, long expectedBytes, long maxDiskBytes, string driveLettersCsv, string testOutputFile)
    {
        List<IntPtr> lockedVolumes = new List<IntPtr>();
        IntPtr hDisk = INVALID_HANDLE_VALUE;
        IntPtr alignedBuf = IntPtr.Zero;
        const int CHUNK_SIZE = 512 * 1024; // 512 KiB: fast & safe for SMI / USB 2.0 / Win7 usbstor.sys
        const int HEAD_SIZE = 1024 * 1024; // Defer first 1 MiB (MBR + GPT) until end so Windows NEVER auto-mounts mid-write!
        const int ALIGN = 4096;
        bool isTestMode = !string.IsNullOrEmpty(testOutputFile);

        try
        {
            // 1. Lock and dismount all mounted volumes on this disk so Explorer/Defender release them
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

            // 2. Open PhysicalDrive (or test file) with unbuffered + write-through flags
            string diskPath = isTestMode ? testOutputFile : ("\\\\.\\PhysicalDrive" + diskIndex);
            uint createDisp = isTestMode ? 2u : OPEN_EXISTING; // CREATE_ALWAYS=2 for test file, OPEN_EXISTING=3 for physical drive
            hDisk = CreateFileW(
                diskPath,
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                IntPtr.Zero,
                createDisp,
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
                // Delete existing partition table at kernel level before writing
                DeviceIoControl(hDisk, IOCTL_DISK_DELETE_DRIVE_LAYOUT, IntPtr.Zero, 0, IntPtr.Zero, 0, out bytesRet, IntPtr.Zero);
            }

            // Release old locked volume handles after drive layout is deleted
            for (int i = 0; i < lockedVolumes.Count; i++)
            {
                CloseHandle(lockedVolumes[i]);
            }
            lockedVolumes.Clear();

            // Allocate kernel page-aligned buffer (required by FILE_FLAG_NO_BUFFERING)
            alignedBuf = VirtualAlloc(IntPtr.Zero, (UIntPtr)CHUNK_SIZE, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
            if (alignedBuf == IntPtr.Zero)
            {
                throw new Exception("内存分配失败");
            }

            Stream stdin = Console.OpenStandardInput();
            byte[] readBuf = new byte[CHUNK_SIZE];
            byte[] deferredHead = new byte[HEAD_SIZE];
            byte[] zeroHeadChunk = new byte[CHUNK_SIZE];
            int deferredHeadLen = 0;

            long diskOffset = 0;
            long totalWritten = 0;
            DateTime startTime = DateTime.UtcNow;
            DateTime lastReport = DateTime.MinValue;

            while (true)
            {
                int n = ReadExact(stdin, readBuf, CHUNK_SIZE);
                if (n <= 0) break;

                // Pad final partial block to 4096-byte sector alignment
                int writeLen = n;
                if (writeLen % ALIGN != 0)
                {
                    int padded = ((writeLen + ALIGN - 1) / ALIGN) * ALIGN;
                    Array.Clear(readBuf, writeLen, padded - writeLen);
                    writeLen = padded;
                }

                if (maxDiskBytes > 0 && diskOffset + writeLen > maxDiskBytes)
                {
                    // Clamp to target disk boundary if padded slightly past end
                    long rem = maxDiskBytes - diskOffset;
                    if (rem <= 0) break;
                    writeLen = (int)((rem / 512) * 512);
                    if (writeLen <= 0) break;
                }

                if (diskOffset < HEAD_SIZE)
                {
                    // Save first 1 MiB (MBR + GPT) in RAM and write zeros to disk for now,
                    // so Windows CANNOT detect or auto-mount any partition mid-write!
                    int copyLen = (int)Math.Min(writeLen, HEAD_SIZE - diskOffset);
                    Buffer.BlockCopy(readBuf, 0, deferredHead, (int)diskOffset, copyLen);
                    if (diskOffset + copyLen > deferredHeadLen)
                    {
                        deferredHeadLen = (int)(diskOffset + copyLen);
                    }
                    WriteAlignedWithRetry(hDisk, diskOffset, zeroHeadChunk, writeLen, alignedBuf);
                }
                else
                {
                    WriteAlignedWithRetry(hDisk, diskOffset, readBuf, writeLen, alignedBuf);
                }

                diskOffset += writeLen;
                totalWritten += n;

                DateTime now = DateTime.UtcNow;
                if ((now - lastReport).TotalMilliseconds >= 300)
                {
                    lastReport = now;
                    double elapsed = Math.Max((now - startTime).TotalSeconds, 0.001);
                    double speed = totalWritten / elapsed;
                    Console.WriteLine("PROG|" + totalWritten + "|" + expectedBytes + "|" + ((long)speed));
                    Console.Out.Flush();
                }
            }

            // 3. Now write the saved first 1 MiB (MBR + Primary GPT) atomically at offset 0!
            if (deferredHeadLen > 0)
            {
                int headAligned = ((deferredHeadLen + ALIGN - 1) / ALIGN) * ALIGN;
                int pos = 0;
                while (pos < headAligned)
                {
                    int step = Math.Min(CHUNK_SIZE, headAligned - pos);
                    byte[] slice = new byte[step];
                    Buffer.BlockCopy(deferredHead, pos, slice, 0, step);
                    WriteAlignedWithRetry(hDisk, pos, slice, step, alignedBuf);
                    pos += step;
                }
            }

            FlushFileBuffers(hDisk);

            // 4. Read back first 4096 bytes to verify GPT / MBR / APM signature landed on disk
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
            Console.WriteLine("DONE|" + totalWritten + "|" + verifyType + "|" + verifyDetail);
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
            for (int i = 0; i < lockedVolumes.Count; i++)
            {
                CloseHandle(lockedVolumes[i]);
            }
        }
    }
}
'@

Add-Type -TypeDefinition $csharp -Language CSharp
$exitCode = [XiaoGuoWinRawWriter]::Run($DiskIndex, $ExpectedBytes, $MaxDiskBytes, $DriveLetters, $TestOutputFile)
exit $exitCode
