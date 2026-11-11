# Used by the smoke test on Windows: delivers a console event to a program that runs in its
# own console window, the way a person would by pressing Ctrl+C or closing the window.
#
#   console-event.ps1 -ProcessId <pid> -Event ctrl-c
#   console-event.ps1 -ProcessId <pid> -Event close
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][ValidateSet('ctrl-c', 'close')][string]$Event
)

$ErrorActionPreference = 'Stop'

Add-Type -Namespace BookOrbitSmoke -Name ConsoleApi -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint processId);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint processGroupId);
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
[DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
'@

$api = [BookOrbitSmoke.ConsoleApi]

# Leave our own (hidden) console and join the console of the target program.
[void]$api::FreeConsole()
if (-not $api::AttachConsole([uint32]$ProcessId)) {
  $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  [Console]::Error.WriteLine("AttachConsole($ProcessId) failed with error $code")
  exit 2
}

if ($Event -eq 'ctrl-c') {
  # Do not die from the Ctrl+C ourselves.
  [void]$api::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
  if (-not $api::GenerateConsoleCtrlEvent(0, 0)) {
    $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    [void]$api::FreeConsole()
    [Console]::Error.WriteLine("GenerateConsoleCtrlEvent failed with error $code")
    exit 3
  }
  Start-Sleep -Milliseconds 300
  [void]$api::FreeConsole()
  exit 0
}

$window = $api::GetConsoleWindow()
if ($window -eq [IntPtr]::Zero) {
  [void]$api::FreeConsole()
  [Console]::Error.WriteLine('The target program has no console window')
  exit 4
}
# WM_CLOSE: the same message the window's close button sends.
$posted = $api::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
# Detach at once, or the close event would be delivered to this script as well.
[void]$api::FreeConsole()
if (-not $posted) { exit 5 }
exit 0
