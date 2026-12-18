param(
    [Parameter(Mandatory = $true)][string]$ExePath,
    [Parameter(Mandatory = $true)][string]$IcoPath,
    [string]$Version = "3.1.4.0",
    [string]$MetaBase64 = ""
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $ExePath)) { throw "Missing target EXE: $ExePath" }
if (-not (Test-Path -LiteralPath $IcoPath)) { throw "Missing icon ICO: $IcoPath" }

$ProductName = "VideoToolbox"
$FileDescription = "VideoToolbox"
$CompanyName = "VideoToolbox"
$InternalName = "VideoToolbox"
$OriginalFilename = "VideoToolbox.exe"
$Copyright = "VideoToolbox"
if ($MetaBase64) {
    $metaJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($MetaBase64))
    $meta = $metaJson | ConvertFrom-Json
    if ($meta.version) { $Version = [string]$meta.version }
    if ($meta.productName) { $ProductName = [string]$meta.productName }
    if ($meta.fileDescription) { $FileDescription = [string]$meta.fileDescription }
    if ($meta.companyName) { $CompanyName = [string]$meta.companyName }
    if ($meta.internalName) { $InternalName = [string]$meta.internalName }
    if ($meta.originalFilename) { $OriginalFilename = [string]$meta.originalFilename }
    if ($meta.copyright) { $Copyright = [string]$meta.copyright }
}

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class PeResourcePatcher
{
    private const uint LOAD_LIBRARY_AS_DATAFILE = 0x00000002;
    private const int RT_ICON = 3;
    private const int RT_GROUP_ICON = 14;
    private const int RT_VERSION = 16;
    private const ushort LANG_EN_US = 1033;

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr LoadLibraryEx(string lpFileName, IntPtr hFile, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FreeLibrary(IntPtr hModule);

    private delegate bool EnumResNameProc(IntPtr hModule, IntPtr lpszType, IntPtr lpszName, IntPtr lParam);
    private delegate bool EnumResLangProc(IntPtr hModule, IntPtr lpszType, IntPtr lpszName, ushort wIDLanguage, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool EnumResourceNames(IntPtr hModule, IntPtr lpszType, EnumResNameProc lpEnumFunc, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool EnumResourceLanguages(IntPtr hModule, IntPtr lpszType, IntPtr lpszName, EnumResLangProc lpEnumFunc, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr BeginUpdateResource(string pFileName, bool bDeleteExistingResources);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool UpdateResource(IntPtr hUpdate, IntPtr lpType, IntPtr lpName, ushort wLanguage, byte[] lpData, uint cbData);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool EndUpdateResource(IntPtr hUpdate, bool fDiscard);

    private class ResRef
    {
        public IntPtr Name;
        public string NameStr;
        public ushort Lang;
    }

    private static List<ResRef> CollectResources(string exePath, int typeId)
    {
        var list = new List<ResRef>();
        IntPtr hMod = LoadLibraryEx(exePath, IntPtr.Zero, LOAD_LIBRARY_AS_DATAFILE);
        if (hMod == IntPtr.Zero) return list;
        try
        {
            EnumResourceNames(hMod, (IntPtr)typeId, (mod, t, name, lp) =>
            {
                bool isInt = ((long)name) < 0x10000;
                string nameStr = isInt ? null : Marshal.PtrToStringUni(name);
                EnumResourceLanguages(mod, t, name, (m2, t2, n2, lang, lp2) =>
                {
                    list.Add(new ResRef { Name = isInt ? name : IntPtr.Zero, NameStr = nameStr, Lang = lang });
                    return true;
                }, IntPtr.Zero);
                return true;
            }, IntPtr.Zero);
        }
        finally
        {
            FreeLibrary(hMod);
        }
        return list;
    }

    private static void Pad4(MemoryStream ms)
    {
        while ((ms.Position % 4) != 0) ms.WriteByte(0);
    }

    private static byte[] BuildBlock(string key, ushort wType, ushort wValueLength, byte[] valueBytes, List<byte[]> children)
    {
        using (var ms = new MemoryStream())
        using (var bw = new BinaryWriter(ms, Encoding.Unicode, true))
        {
            bw.Write((ushort)0); // placeholder wLength
            bw.Write(wValueLength);
            bw.Write(wType);
            byte[] keyBytes = Encoding.Unicode.GetBytes(key + "\0");
            bw.Write(keyBytes);
            Pad4(ms);
            if (valueBytes != null && valueBytes.Length > 0)
            {
                bw.Write(valueBytes);
                Pad4(ms);
            }
            if (children != null)
            {
                foreach (var child in children)
                {
                    Pad4(ms);
                    bw.Write(child);
                }
            }
            ushort totalLen = checked((ushort)ms.Length);
            ms.Position = 0;
            bw.Write(totalLen);
            return ms.ToArray();
        }
    }

    private static byte[] BuildStringEntry(string key, string val)
    {
        string safeVal = val ?? "";
        byte[] valBytes = Encoding.Unicode.GetBytes(safeVal + "\0");
        // For String block, wValueLength is character count INCLUDING null terminator
        ushort charCount = checked((ushort)(safeVal.Length + 1));
        return BuildBlock(key, 1, charCount, valBytes, null);
    }

    private static byte[] BuildVersionResource(
        string versionStr,
        string companyName,
        string fileDescription,
        string internalName,
        string copyright,
        string originalFilename,
        string productName)
    {
        string[] parts = versionStr.Split('.');
        ushort v1 = parts.Length > 0 ? ushort.Parse(parts[0]) : (ushort)1;
        ushort v2 = parts.Length > 1 ? ushort.Parse(parts[1]) : (ushort)0;
        ushort v3 = parts.Length > 2 ? ushort.Parse(parts[2]) : (ushort)0;
        ushort v4 = parts.Length > 3 ? ushort.Parse(parts[3]) : (ushort)0;

        uint verMS = ((uint)v1 << 16) | v2;
        uint verLS = ((uint)v3 << 16) | v4;

        // VS_FIXEDFILEINFO (52 bytes)
        byte[] fixedInfo;
        using (var ms = new MemoryStream(52))
        using (var bw = new BinaryWriter(ms))
        {
            bw.Write((uint)0xFEEF04BD); // dwSignature
            bw.Write((uint)0x00010000); // dwStrucVersion
            bw.Write(verMS);            // dwFileVersionMS
            bw.Write(verLS);            // dwFileVersionLS
            bw.Write(verMS);            // dwProductVersionMS
            bw.Write(verLS);            // dwProductVersionLS
            bw.Write((uint)0x0000003F); // dwFileFlagsMask
            bw.Write((uint)0x00000000); // dwFileFlags
            bw.Write((uint)0x00040004); // dwFileOS = VOS_NT_WINDOWS32
            bw.Write((uint)0x00000001); // dwFileType = VFT_APP
            bw.Write((uint)0x00000000); // dwFileSubtype
            bw.Write((uint)0x00000000); // dwFileDateMS
            bw.Write((uint)0x00000000); // dwFileDateLS
            fixedInfo = ms.ToArray();
        }

        var strings = new List<byte[]>
        {
            BuildStringEntry("CompanyName", companyName),
            BuildStringEntry("FileDescription", fileDescription),
            BuildStringEntry("FileVersion", versionStr),
            BuildStringEntry("InternalName", internalName),
            BuildStringEntry("LegalCopyright", copyright),
            BuildStringEntry("OriginalFilename", originalFilename),
            BuildStringEntry("ProductName", productName),
            BuildStringEntry("ProductVersion", versionStr),
        };

        // 040904B0 = en-US + Unicode (1200) — universal Windows standard, cleanly stores UTF-16 Chinese
        byte[] stringTable = BuildBlock("040904B0", 1, 0, null, strings);
        byte[] stringFileInfo = BuildBlock("StringFileInfo", 1, 0, null, new List<byte[]> { stringTable });

        byte[] transVal = new byte[4];
        BitConverter.GetBytes((ushort)0x0409).CopyTo(transVal, 0);
        BitConverter.GetBytes((ushort)0x04B0).CopyTo(transVal, 2);
        byte[] varBlock = BuildBlock("Translation", 0, 4, transVal, null);
        byte[] varFileInfo = BuildBlock("VarFileInfo", 1, 0, null, new List<byte[]> { varBlock });

        return BuildBlock("VS_VERSION_INFO", 0, (ushort)fixedInfo.Length, fixedInfo, new List<byte[]> { stringFileInfo, varFileInfo });
    }

    public static int Patch(
        string exePath,
        string icoPath,
        string versionStr,
        string companyName,
        string fileDescription,
        string internalName,
        string copyright,
        string originalFilename,
        string productName)
    {
        byte[] icoBytes = File.ReadAllBytes(icoPath);
        if (icoBytes.Length < 6) throw new InvalidDataException("ICO file too small");
        ushort reserved = BitConverter.ToUInt16(icoBytes, 0);
        ushort icoType = BitConverter.ToUInt16(icoBytes, 2);
        ushort count = BitConverter.ToUInt16(icoBytes, 4);
        if (reserved != 0 || icoType != 1 || count == 0)
            throw new InvalidDataException("Invalid Windows ICO header");
        if (6L + (long)count * 16L > icoBytes.Length)
            throw new InvalidDataException("ICO directory truncated");

        var oldGroupIcons = CollectResources(exePath, RT_GROUP_ICON);
        var oldIcons = CollectResources(exePath, RT_ICON);
        var oldVersions = CollectResources(exePath, RT_VERSION);

        IntPtr hUpdate = BeginUpdateResource(exePath, false);
        if (hUpdate == IntPtr.Zero)
            throw new InvalidOperationException("BeginUpdateResource failed, Win32Error=" + Marshal.GetLastWin32Error());

        bool commit = false;
        try
        {
            foreach (var r in oldIcons)
            {
                if (r.Name != IntPtr.Zero) UpdateResource(hUpdate, (IntPtr)RT_ICON, r.Name, r.Lang, null, 0);
            }
            foreach (var r in oldGroupIcons)
            {
                if (r.Name != IntPtr.Zero) UpdateResource(hUpdate, (IntPtr)RT_GROUP_ICON, r.Name, r.Lang, null, 0);
            }
            foreach (var r in oldVersions)
            {
                if (r.Name != IntPtr.Zero) UpdateResource(hUpdate, (IntPtr)RT_VERSION, r.Name, r.Lang, null, 0);
            }

            using (var grpMs = new MemoryStream())
            using (var grpBw = new BinaryWriter(grpMs))
            {
                grpBw.Write((ushort)0);     // idReserved
                grpBw.Write((ushort)1);     // idType = icon
                grpBw.Write((ushort)count); // idCount

                for (int i = 0; i < count; i++)
                {
                    int entryOff = 6 + i * 16;
                    byte bWidth = icoBytes[entryOff + 0];
                    byte bHeight = icoBytes[entryOff + 1];
                    byte bColorCount = icoBytes[entryOff + 2];
                    byte bReserved = icoBytes[entryOff + 3];
                    ushort wPlanes = BitConverter.ToUInt16(icoBytes, entryOff + 4);
                    ushort wBitCount = BitConverter.ToUInt16(icoBytes, entryOff + 6);
                    uint dwBytesInRes = BitConverter.ToUInt32(icoBytes, entryOff + 8);
                    uint dwImageOffset = BitConverter.ToUInt32(icoBytes, entryOff + 12);

                    if ((ulong)dwImageOffset + (ulong)dwBytesInRes > (ulong)icoBytes.Length
                        || dwImageOffset > int.MaxValue || dwBytesInRes > int.MaxValue)
                        throw new InvalidDataException("ICO frame out of bounds: index=" + i);

                    byte[] frameData = new byte[dwBytesInRes];
                    Buffer.BlockCopy(icoBytes, (int)dwImageOffset, frameData, 0, (int)dwBytesInRes);

                    ushort resId = checked((ushort)(i + 1));
                    if (!UpdateResource(hUpdate, (IntPtr)RT_ICON, (IntPtr)resId, LANG_EN_US, frameData, dwBytesInRes))
                        throw new InvalidOperationException("UpdateResource RT_ICON #" + resId + " failed, Win32Error=" + Marshal.GetLastWin32Error());

                    grpBw.Write(bWidth);
                    grpBw.Write(bHeight);
                    grpBw.Write(bColorCount);
                    grpBw.Write(bReserved);
                    grpBw.Write(wPlanes == 0 ? (ushort)1 : wPlanes);
                    grpBw.Write(wBitCount == 0 ? (ushort)32 : wBitCount);
                    grpBw.Write(dwBytesInRes);
                    grpBw.Write(resId);
                }

                byte[] grpBytes = grpMs.ToArray();
                if (!UpdateResource(hUpdate, (IntPtr)RT_GROUP_ICON, (IntPtr)1, LANG_EN_US, grpBytes, (uint)grpBytes.Length))
                    throw new InvalidOperationException("UpdateResource RT_GROUP_ICON #1 failed, Win32Error=" + Marshal.GetLastWin32Error());
            }

            byte[] verBytes = BuildVersionResource(
                versionStr, companyName, fileDescription, internalName, copyright, originalFilename, productName);
            if (!UpdateResource(hUpdate, (IntPtr)RT_VERSION, (IntPtr)1, LANG_EN_US, verBytes, (uint)verBytes.Length))
                throw new InvalidOperationException("UpdateResource RT_VERSION #1 failed, Win32Error=" + Marshal.GetLastWin32Error());

            commit = true;
            return count;
        }
        finally
        {
            if (!EndUpdateResource(hUpdate, !commit))
            {
                if (commit)
                    throw new InvalidOperationException("EndUpdateResource commit failed, Win32Error=" + Marshal.GetLastWin32Error());
            }
        }
    }
}
"@

$iconCount = [PeResourcePatcher]::Patch(
    $ExePath,
    $IcoPath,
    $Version,
    $CompanyName,
    $FileDescription,
    $InternalName,
    $Copyright,
    $OriginalFilename,
    $ProductName
)

$vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($ExePath)
if ($vi.ProductName -ne $ProductName -or $vi.FileVersion -ne $Version) {
    throw "Version mismatch: ProductName=$($vi.ProductName), FileVersion=$($vi.FileVersion)"
}

Write-Output ("PATCH_OK icons=" + $iconCount + " product=" + $vi.ProductName + " version=" + $vi.FileVersion + " desc=" + $vi.FileDescription)
