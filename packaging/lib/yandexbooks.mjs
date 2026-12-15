// Builds the pinned upstream Yandex Books metadata provider as a self-contained Windows executable.
// The portable package runs it locally; no Docker daemon or user-installed runtime is needed.
import fs from 'node:fs';
import path from 'node:path';

import { log, mkdirp, sh } from './util.mjs';
import { parseCargoMetadata } from './cargo-metadata.mjs';

const COMMIT = /^[a-f0-9]{40}$/;
const TARGET = 'x86_64-pc-windows-msvc';
const git = (args, options = {}) => sh('git', args, { logName: 'yandexbooks', ...options });

export function patchYandexBooksListener(source) {
  const bind = 'tokio::net::TcpListener::bind(("0.0.0.0", port_number))';
  if (source.split(bind).length - 1 !== 1) throw new Error('Pinned Yandex Books listener changed; review its bind address before packaging');
  return source.replace(bind, 'tokio::net::TcpListener::bind(("127.0.0.1", port_number))');
}

export async function addYandexBooks(ctx, runtimeDir, licensesDir) {
  const pin = ctx.sources.yandexBooksProvider;
  if (!pin || !/^https:\/\/github\.com\/bookorbit\/bookorbit-metadata-providers\.git$/.test(pin.repo ?? '') || !COMMIT.test(pin.commit ?? '') || pin.version !== '0.1.0') {
    throw new Error('sources.json must pin the Yandex Books provider repository, commit, and version');
  }
  const sourceDir = path.join(ctx.paths.scratch, 'yandexbooks-source');
  await git(['-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', 'clone', '--no-checkout', pin.repo, sourceDir]);
  await git(['-C', sourceDir, 'checkout', '--quiet', '--detach', pin.commit]);
  const crate = path.join(sourceDir, 'providers', 'yandexbooks');
  const manifest = path.join(crate, 'Cargo.toml');
  const lock = path.join(crate, 'Cargo.lock');
  const main = path.join(crate, 'src', 'main.rs');
  for (const file of [manifest, lock, main]) if (!fs.existsSync(file)) throw new Error(`Pinned Yandex Books source is missing ${path.relative(sourceDir, file)}`);

  // The upstream provider defaults to 0.0.0.0 for container networking. In a desktop bundle the
  // only safe default is loopback; refuse a changed upstream anchor rather than expose the service.
  const source = patchYandexBooksListener(fs.readFileSync(main, 'utf8'));
  fs.writeFileSync(main, source);

  await sh('cargo', ['build', '--release', '--locked', '--target', TARGET, '--manifest-path', manifest], {
    cwd: crate, logName: 'yandexbooks', timeoutMs: 20 * 60 * 1000,
  });
  const binary = path.join(crate, 'target', TARGET, 'release', 'yandexbooks-provider.exe');
  if (!fs.existsSync(binary)) throw new Error('Cargo completed without producing yandexbooks-provider.exe');
  const metadataRun = await sh('cargo', ['metadata', '--format-version', '1', '--locked', '--manifest-path', manifest], {
    cwd: crate, logName: 'yandexbooks', timeoutMs: 5 * 60 * 1000, quiet: true,
  });
  const metadata = parseCargoMetadata(metadataRun.output);
  const dependencyLicenses = mkdirp(path.join(licensesDir, 'yandexbooks-rust-crates'));
  const packages = {};
  for (const pkg of metadata.packages ?? []) {
    packages[`${pkg.name}@${pkg.version}`] = pkg.license ?? 'see bundled crate license text';
    const packageDir = path.dirname(pkg.manifest_path);
    const licenseCandidates = [pkg.license_file && path.resolve(packageDir, pkg.license_file), ...fs.readdirSync(packageDir).filter((name) => /^(license|copying|notice|copyright)(\.|$)/i.test(name)).map((name) => path.join(packageDir, name))].filter(Boolean);
    const picked = [...new Set(licenseCandidates)].find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
    if (picked) {
      const safeName = `${pkg.name}-${pkg.version}`.replace(/[^A-Za-z0-9_.-]/g, '_');
      fs.copyFileSync(picked, path.join(dependencyLicenses, `${safeName}-${path.basename(picked)}`));
    }
  }
  const destination = mkdirp(path.join(runtimeDir, 'yandexbooks'));
  fs.copyFileSync(binary, path.join(destination, 'yandexbooks-provider.exe'));
  const licenseDir = mkdirp(path.join(licensesDir, 'yandexbooks-provider'));
  const license = path.join(sourceDir, 'LICENSE');
  if (!fs.existsSync(license)) throw new Error('Pinned Yandex Books source has no root LICENSE');
  fs.copyFileSync(license, path.join(licenseDir, 'LICENSE'));
  log(`Yandex Books provider ${pin.version} built for ${TARGET}, bound to loopback`);
  return {
    name: 'Yandex Books metadata provider', version: pin.version,
    source: `${pin.repo.replace(/\.git$/, '')}/tree/${pin.commit}`,
    sourceCode: `${pin.repo.replace(/\.git$/, '')}/tree/${pin.commit}/providers/yandexbooks`,
    license: 'MIT', licenseFile: 'licenses/yandexbooks-provider/LICENSE', packages,
    note: 'Pinned upstream provider, compiled for Windows x64 and bound to 127.0.0.1 for this portable package. Rust dependency versions are locked by the upstream Cargo.lock; available crate license texts are bundled under licenses/yandexbooks-rust-crates.',
  };
}
