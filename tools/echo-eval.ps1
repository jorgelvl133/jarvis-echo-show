# Runs a JS expression inside the Jarvis WebView on the Echo (Chrome DevTools protocol over adb).
param([Parameter(Mandatory)][string]$Js)
# Usage: .\tools\echo-eval.ps1 -Js "interpret('que hora es').reply"   (Jarvis open on the Echo, USB debugging on)
$adb = Join-Path $PSScriptRoot "..\platform-tools\adb.exe"
$sock = (& $adb shell "cat /proc/net/unix" | Select-String -Pattern 'webview_devtools_remote_\d+' -AllMatches | ForEach-Object { $_.Matches.Value } | Select-Object -Last 1)
if (-not $sock) { throw 'No WebView debug socket (is Jarvis open?)' }
& $adb forward tcp:9333 "localabstract:$sock" | Out-Null
$page = (Invoke-RestMethod http://127.0.0.1:9333/json) | Where-Object { $_.type -eq 'page' } | Select-Object -First 1
$ws = [System.Net.WebSockets.ClientWebSocket]::new()
$ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
$msg = @{ id = 1; method = 'Runtime.evaluate'; params = @{ expression = $Js; awaitPromise = $true; returnByValue = $true } } | ConvertTo-Json -Depth 5 -Compress
$bytes = [Text.Encoding]::UTF8.GetBytes($msg)
$ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, [Threading.CancellationToken]::None).Wait()
$buf = New-Object byte[] 262144; $sb = [Text.StringBuilder]::new()
do { $r = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), [Threading.CancellationToken]::None).Result
     [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $r.Count)) } while (-not $r.EndOfMessage)
$ws.Dispose()
$res = $sb.ToString() | ConvertFrom-Json
if ($res.result.exceptionDetails) { "EXCEPTION: " + $res.result.exceptionDetails.exception.description } else { $res.result.result.value | ConvertTo-Json -Depth 6 }
