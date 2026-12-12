// Resolve a pair of immutable, checksummed inputs. Only the updater talks to the
// release feeds; the runtime builder consumes exact pins, never a "latest" URL.
const PROWLARR = 'Prowlarr/Prowlarr';
const API = 'https://api.github.com/repos';
const RAW = { Accept: 'application/vnd.github.raw+json' };

export function prowlarrPin(release) {
  const version = /^v(\d+\.\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1];
  if (!version || release.draft || release.prerelease) throw new Error('Expected a stable Prowlarr release');
  const name = `Prowlarr.master.${version}.windows-core-x64.zip`;
  const asset = release.assets.find((item) => item.name === name);
  const url = `https://github.com/${PROWLARR}/releases/download/v${version}/${name}`;
  const sha256 = /^sha256:([a-f0-9]{64})$/.exec(asset?.digest)?.[1];
  if (asset?.browser_download_url !== url || !sha256) throw new Error(`Missing official ${name} or its GitHub SHA-256 digest`);
  return { version, url, sha256 };
}

export function consoleChannel(project) {
  // The Windows tray application also targets WindowsDesktop. We run the console
  // server, for which the SDK version in global.json is NOT a runtime version.
  const match = /<TargetFrameworks?>\s*net(\d+\.\d+)\s*<\/TargetFrameworks?>/.exec(project);
  if (!match) throw new Error('Could not determine the .NET target of Prowlarr.Console');
  return match[1];
}

export function dotnetPin(channel, metadata) {
  const version = metadata['latest-runtime'];
  if (!/^\d+\.\d+\.\d+$/.test(version) || !version.startsWith(`${channel}.`) || metadata['channel-version'] !== channel) {
    throw new Error(`Expected a stable .NET ${channel} runtime`);
  }
  const release = metadata.releases.find((item) => item.runtime?.version === version);
  function archive(component, prefix) {
    const runtime = release?.[component];
    const name = `${prefix}-runtime-win-x64.zip`;
    const file = runtime?.files?.find((item) => item.rid === 'win-x64' && item.name === name);
    const url = `https://builds.dotnet.microsoft.com/dotnet/${prefix === 'aspnetcore' ? 'aspnetcore/' : ''}Runtime/${version}/${prefix}-runtime-${version}-win-x64.zip`;
    if (runtime?.version !== version || file?.url !== url || !/^[a-f0-9]{128}$/i.test(file?.hash)) {
      throw new Error(`Missing official .NET ${version} ${name} or its Microsoft SHA-512 digest`);
    }
    return { url, sha512: file.hash.toLowerCase() };
  }
  return { version, runtime: archive('runtime', 'dotnet'), aspnetcore: archive('aspnetcore-runtime', 'aspnetcore') };
}

export async function latestProwlarrPins(fetchText) {
  const release = JSON.parse(await fetchText(`${API}/${PROWLARR}/releases/latest`));
  const prowlarr = prowlarrPin(release);
  const project = await fetchText(`${API}/${PROWLARR}/contents/src/NzbDrone.Console/Prowlarr.Console.csproj?ref=v${prowlarr.version}`, RAW);
  const channel = consoleChannel(project);
  const metadata = JSON.parse(await fetchText(`${API}/dotnet/core/contents/release-notes/${channel}/releases.json?ref=main`, RAW));
  return { prowlarr, dotnet: dotnetPin(channel, metadata) };
}
