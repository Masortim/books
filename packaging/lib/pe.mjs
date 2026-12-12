// Minimal reader for the import tables of Windows PE files (.exe, .dll, .node).
// Used to prove that the bundle carries every DLL its programs need, so that it also
// starts on a clean Windows without Visual C++ redistributables or other runtimes.
import fs from 'node:fs';

/**
 * Returns { machine, is64, anyCpu, imports, delayImports } with DLL names as written in the file,
 * or null when the file is not a PE image.
 */
export function readPeImports(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const read = (offset, length) => {
      if (offset < 0 || offset >= size) return Buffer.alloc(0);
      const buffer = Buffer.alloc(Math.min(length, size - offset));
      fs.readSync(fd, buffer, 0, buffer.length, offset);
      return buffer;
    };

    const dos = read(0, 64);
    if (dos.length < 64 || dos.readUInt16LE(0) !== 0x5a4d) return null; // "MZ"
    const peOffset = dos.readUInt32LE(0x3c);
    const header = read(peOffset, 24);
    if (header.length < 24 || header.readUInt32LE(0) !== 0x00004550) return null; // "PE\0\0"
    const machine = header.readUInt16LE(4);
    const sectionCount = header.readUInt16LE(6);
    const optionalSize = header.readUInt16LE(20);
    const optional = read(peOffset + 24, optionalSize);
    if (optional.length < 2) return null;
    const magic = optional.readUInt16LE(0);
    const is64 = magic === 0x20b;
    if (!is64 && magic !== 0x10b) return null;
    const directoryStart = is64 ? 112 : 96;
    const directoryCount = optional.readUInt32LE(directoryStart - 4);
    const directory = (index) => {
      if (index >= directoryCount) return { rva: 0, size: 0 };
      const at = directoryStart + index * 8;
      if (at + 8 > optional.length) return { rva: 0, size: 0 };
      return { rva: optional.readUInt32LE(at), size: optional.readUInt32LE(at + 4) };
    };

    const sectionTable = read(peOffset + 24 + optionalSize, sectionCount * 40);
    const sections = [];
    for (let index = 0; index + 40 <= sectionTable.length; index += 40) {
      sections.push({
        virtualSize: sectionTable.readUInt32LE(index + 8),
        virtualAddress: sectionTable.readUInt32LE(index + 12),
        rawSize: sectionTable.readUInt32LE(index + 16),
        rawPointer: sectionTable.readUInt32LE(index + 20),
      });
    }
    const toOffset = (rva) => {
      for (const section of sections) {
        const span = Math.max(section.virtualSize, section.rawSize);
        if (rva >= section.virtualAddress && rva < section.virtualAddress + span) return rva - section.virtualAddress + section.rawPointer;
      }
      return -1;
    };
    const readName = (rva) => {
      const offset = toOffset(rva);
      if (offset < 0) return null;
      const buffer = read(offset, 260);
      const end = buffer.indexOf(0);
      const name = buffer.toString('latin1', 0, end < 0 ? buffer.length : end);
      return name || null;
    };

    const collect = (entry, recordSize, nameField) => {
      const names = [];
      if (!entry.rva) return names;
      let offset = toOffset(entry.rva);
      if (offset < 0) return names;
      for (let guard = 0; guard < 4096; guard++, offset += recordSize) {
        const record = read(offset, recordSize);
        if (record.length < recordSize || record.every((byte) => byte === 0)) break;
        const name = readName(record.readUInt32LE(nameField));
        if (name) names.push(name);
      }
      return names;
    };

    // A pure IL AnyCPU assembly has an i386 PE32 header even when loaded by
    // x64 CoreCLR. Never exempt native, mixed-mode or 32BITREQUIRED images.
    const cli = directory(14); // IMAGE_COR20_HEADER
    const cliOffset = cli.size >= 20 ? toOffset(cli.rva) : -1;
    const corHeader = cliOffset < 0 ? null : read(cliOffset, 20);
    const flags = corHeader?.length === 20 ? corHeader.readUInt32LE(16) : 0;
    const anyCpu = machine === 0x14c && !is64 && (flags & 3) === 1;

    return {
      machine,
      is64,
      anyCpu,
      imports: collect(directory(1), 20, 12), // IMAGE_IMPORT_DESCRIPTOR.Name
      delayImports: collect(directory(13), 32, 4), // ImgDelayDescr.rvaDLLName
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** DLLs that belong to the Visual C++ runtime: never part of Windows itself, so they must be bundled. */
export function isVcRuntimeDll(name) {
  return /^(vcruntime\d+(_\d+)?d?|msvcp\d+(_\d+|_atomic_wait|_codecvt_ids)?d?|concrt\d+d?|vcomp\d+d?|vccorlib\d+d?|vcamp\d+d?|mfc\d+u?d?|atl\d+|ucrtbased)\.dll$/i.test(
    name,
  );
}

/** API-set "virtual" DLLs, resolved by Windows itself. */
export function isApiSetDll(name) {
  return /^(api-ms-win-|ext-ms-)/i.test(name);
}

/** DLLs present in every supported Windows (10/11, Server 2016+). Lower-case, without ".dll". */
const WINDOWS_DLLS = new Set(
  `advapi32 authz avicap32 avifil32 avrt bcrypt bcryptprimitives cabinet cfgmgr32 combase comctl32 comdlg32 credui crypt32 cryptbase
   cryptsp d2d1 d3d10 d3d11 d3d12 d3d9 d3dcompiler_47 dbgeng dbghelp dcomp dhcpcsvc dnsapi dsound dwmapi dwrite dxgi dxva2 evr fwpuclnt gdi32 gdiplus
   glu32 hid imagehlp imm32 iphlpapi kernel32 kernelbase ksuser mf mfplat mfreadwrite mfuuid mpr mscoree msacm32 msi msimg32 msvcrt
   msvfw32 mswsock ncrypt netapi32 normaliz nsi ntdll odbc32 ole32 oleacc oleaut32 opengl32 pdh powrprof profapi propsys psapi rpcrt4
   rstrtmgr samcli secur32 sechost setupapi shcore shell32 shlwapi sspicli ucrtbase urlmon user32 userenv usp10 uxtheme version
   wevtapi winhttp wininet winmm winspool.drv wintrust wkscli wldap32 ws2_32 wsock32 wtsapi32 xinput1_4 xmllite`
    .split(/\s+/)
    .filter(Boolean),
);
export function isWindowsDll(name) {
  const lower = name.toLowerCase();
  if (isApiSetDll(lower)) return true;
  return WINDOWS_DLLS.has(lower.replace(/\.dll$/, ''));
}
