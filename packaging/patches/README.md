# Patches to upstream BookOrbit

The portable Windows build applies the patch files listed in `packaging/sources.json` to the
pinned upstream BookOrbit checkout during the `upstream` stage (`packaging/lib/app.mjs`).
Every patch is checked by SHA-256 and by a post-apply marker before anything is built.

## `bookorbit-windows-drives.patch`

Upstream BookOrbit is designed for a Linux container where every mounted volume sits below a
single directory (`LIBRARY_BROWSE_ROOT`, `/`). On Windows each disk has its own drive root
(`C:\`, `D:\`, `E:\`, ...), so a single `LIBRARY_BROWSE_ROOT` limited libraries to the one drive
holding the portable folder.

With this patch and the launcher's runtime drive links (`data\drives`):

- **Server (`PathPolicyService`, `PathService`, `folder-walk.ts`):** on Windows (`win32`),
  directory junctions placed directly in `LIBRARY_BROWSE_ROOT` are listed and opened by the
  folder picker, and their real target roots are accepted by `isWithinBrowseRoot`. Symlinks
  anywhere deeper in the tree remain refused, and non-Windows platforms behave identically to
  upstream.
- **Server (`LibraryService`):** library folder paths are stored as their canonical `realpath`
  targets (for example `E:\Books` rather than `<app>\data\drives\E\Books`), so moving the
  portable application folder to another folder or another drive keeps existing libraries
  working. Folder overlap checks normalize Windows backslashes and resolve drive links during
  `prescan`.
- **Web client (`folder-paths.ts`, `folder-picker-rules.ts`, `useLibraryFolderSelection.ts`,
  `LibraryCreatorFolders.vue`):** normalizes Windows backslashes, preserves drive roots (`C:/`),
  and accepts pasted Windows drive paths (`E:\Books`) in the manual folder field.

## Licensing and modified-version notice

Upstream BookOrbit is licensed under GNU AGPL-3.0 with the additional terms in
`ADDITIONAL_TERMS.md`. Because this build modifies BookOrbit:

1. `LICENSE`, `NOTICE`, and `ADDITIONAL_TERMS.md` are preserved in the root of the archive and
   in `app\`.
2. A prominent notice stating that this is an unofficial modified version, together with the
   modification date and summary of changes, is appended to `ADDITIONAL_TERMS.md` and placed at
   the top of `README.txt` and `THIRD-PARTY-NOTICES.txt`.
3. The exact patch file is shipped inside the archive at `app\patches\bookorbit-windows-drives.patch`
   alongside the upstream tag and commit recorded in `build-info.json`, providing the complete
   corresponding source for the modified version together with this packaging repository.
