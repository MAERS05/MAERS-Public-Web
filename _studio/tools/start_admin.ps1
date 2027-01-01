# 启动本机 Python 与 Vite，管理依赖、端口、运行日志和后台页面。

param([switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:PYTHONUTF8 = '1'
$env:PYTHONUNBUFFERED = '1'
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$frontendRoot = Join-Path $projectRoot 'frontend'
$launchPage = $null
$pauseRequest = $null

function Open-LaunchPage([string] $python) {
    $options = [Diagnostics.ProcessStartInfo]::new()
    $options.FileName = $python
    $options.Arguments = '-B "' + (Join-Path $PSScriptRoot 'launch_page.py') + '"'
    $options.UseShellExecute = $false
    $options.CreateNoWindow = $true
    $options.RedirectStandardInput = $true
    $options.RedirectStandardOutput = $true
    $page = [Diagnostics.Process]::Start($options)
    try {
        $url = $page.StandardOutput.ReadLine()
        if ($url -notmatch '\Ahttp://127\.0\.0\.1:\d+/#[-A-Za-z0-9_]{43}\z') {
            throw '无法启动本机加载页。'
        }
        Start-Process $url
        return $page
    } catch {
        $page.StandardInput.Close()
        $page.Dispose()
        throw
    }
}

function Send-LaunchState([hashtable] $state) {
    if (-not $launchPage) { return }
    $data = [Text.Encoding]::UTF8.GetBytes(($state | ConvertTo-Json -Compress) + "`n")
    try {
        $stream = $launchPage.StandardInput.BaseStream
        $stream.Write($data, 0, $data.Length)
        $stream.Flush()
    } catch {
        # 加载页进程提前退出时，仍可在后台就绪后直接打开管理页。
        $launchPage.Dispose()
        $script:launchPage = $null
    }
}

function Get-ServiceResponse([string] $url) {
    # Windows PowerShell 在端口未开放时会重试 HTTP 连接，先用短超时的 TCP 探测。
    if (-not (Test-Port ([Uri] $url).Port)) { return $null }
    try { return Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 3 }
    catch { return $null }
}

function Get-ServiceStatusCode([string] $url) {
    try { return [int] (Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 3).StatusCode }
    catch {
        if ($_.Exception.Response) { return [int] $_.Exception.Response.StatusCode }
        return 0
    }
}

function Test-Port([int] $port) {
    $client = New-Object Net.Sockets.TcpClient
    try { return $client.ConnectAsync('127.0.0.1', $port).Wait(100) }
    catch { return $false }
    finally { $client.Dispose() }
}

function Assert-ProjectResponse($response, [string] $header, [string] $expected, [string] $service) {
    $identity = if ($response) { $response.Headers[$header] } else { $null }
    if (-not $identity -or [Uri]::UnescapeDataString($identity).TrimEnd([char]92, [char]47) -ine $expected.TrimEnd([char]92, [char]47)) {
        throw ($service + '端口已有服务，但不是当前副本或需要重启。请先关闭该端口的旧服务，再运行 Maersy.exe。')
    }
}

function Invoke-StudioControl([string] $url, [string] $path) {
    $sessionResponse = Invoke-WebRequest -UseBasicParsing -Uri ($url + '/api/session') -Headers @{ 'X-MAERS-Client' = 'studio' } -TimeoutSec 5
    $session = $sessionResponse.Content | ConvertFrom-Json
    [void] (Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($url + $path) -ContentType 'application/json' -Body '{}' -Headers @{ 'X-MAERS-Token' = $session.token; 'Origin' = $url } -TimeoutSec 5)
}

function Wait-StudioStorage([string] $url, [string] $expected) {
    $lastMessage = $null
    $lastCanPause = $false
    while ($true) {
        $response = Get-ServiceResponse ($url + '/api/studio/status')
        Assert-ProjectResponse $response 'X-MAERS-Backend' $expected '后端'
        $state = $response.Content | ConvertFrom-Json
        if ($state.state -ne 'ready' -or $state.draining) { throw $state.message }
        $sync = $state.storageSync
        $canPause = $sync -and $sync.canPause -and -not $sync.pauseRequested
        if ($canPause -ne $lastCanPause) {
            Send-LaunchState @{ canPause = $canPause }
            $lastCanPause = $canPause
        }
        if (-not $sync) { return }
        $consolePause = $canPause -and $NoBrowser -and -not [Console]::IsInputRedirected
        $message = '{0}（{1}/{2}）。' -f $sync.message, $sync.done, $sync.total
        if ($sync.pauseRequested) { $message += ' 正在等待当前文件处理完成后暂停。' }
        if ($consolePause) { $message += ' 按 P 暂停同步。' }
        if ($message -ne $lastMessage) {
            Write-Host $message
            $lastMessage = $message
        }
        if ($canPause -and $launchPage -and -not $pauseRequest) {
            $script:pauseRequest = $launchPage.StandardOutput.ReadLineAsync()
        }
        $pagePause = $canPause -and $launchPage -and $pauseRequest.IsCompleted -and $pauseRequest.Result -eq 'pause'
        if ($pagePause -or ($consolePause -and [Console]::KeyAvailable -and [Console]::ReadKey($true).Key -eq [ConsoleKey]::P)) {
            Invoke-StudioControl $url '/api/studio/storage-pause'
            $script:pauseRequest = $null
        }
        Start-Sleep -Seconds 2
    }
}

try {
    $python = (Get-Command python.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    if (-not $NoBrowser) { $launchPage = Open-LaunchPage $python }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $configPath = Join-Path $projectRoot '_studio\config.py'
    $portValue = & $python -B $configPath --port
    if ($LASTEXITCODE -ne 0 -or $portValue -notmatch '^\d+$') { throw '无法读取后端端口，请检查 Python 环境。' }
    $backendVersion = & $python -B $configPath --admin-version
    if ($LASTEXITCODE -ne 0 -or $backendVersion -notmatch '^\d+$') { throw '无法读取后台接口版本，请检查 Python 环境。' }
    $backendPort = [int] $portValue
    $backendUrl = 'http://127.0.0.1:' + $backendPort
    $frontendUrl = 'http://127.0.0.1:5174'
    $env:MAERS_FRONTEND_ORIGINS = ((@($env:MAERS_FRONTEND_ORIGINS -split ',') + @($frontendUrl, 'http://localhost:5174')) | Where-Object { $_ } | Select-Object -Unique) -join ','
    $env:MAERS_BACKEND_URL = $backendUrl
    $env:MAERS_CLOSE_WITH_PAGES = '1'

    $vitePath = Join-Path $frontendRoot 'node_modules\vite\bin\vite.js'
    if (-not (Test-Path -LiteralPath $vitePath -PathType Leaf)) {
        Write-Host '正在安装前端依赖……'
        Push-Location -LiteralPath $frontendRoot
        try { & npm.cmd ci; if ($LASTEXITCODE -ne 0) { throw '前端依赖安装失败。' } }
        finally { Pop-Location }
    }

    $logRoot = Join-Path $projectRoot '_studio\.local'
    [void] [IO.Directory]::CreateDirectory($logRoot)
    $backend = Get-ServiceResponse ($backendUrl + '/api/studio/status')
    if ($backend) {
        Assert-ProjectResponse $backend 'X-MAERS-Backend' $projectRoot '后端'
        $state = $backend.Content | ConvertFrom-Json
        if ($state.draining -or $backend.Headers['X-MAERS-Admin-Version'] -ne $backendVersion) {
            Write-Host '正在等待本机后台完成当前操作并退出……'
            if (-not $state.draining) {
                if ($state.storageSync) { Wait-StudioStorage $backendUrl $projectRoot }
                Invoke-StudioControl $backendUrl '/api/studio/shutdown'
            }
            $shutdownDeadline = [DateTime]::UtcNow.AddMinutes(2)
            while (Test-Port $backendPort) {
                if ([DateTime]::UtcNow -ge $shutdownDeadline) { throw '旧后台仍在等待现有任务结束，请稍后重新运行 Maersy.exe。' }
                Start-Sleep -Milliseconds 500
            }
            $backend = $null
        }
    }
    if (-not $backend) {
        if (Test-Port $backendPort) { throw ('后端端口 ' + $backendPort + ' 已被占用，请关闭旧服务后重试。') }
        Write-Host '正在启动本机后端……'
        $serverPath = Join-Path $projectRoot '_studio\server.py'
        [void] (Start-Process -FilePath $python -ArgumentList @('-B', ('"' + $serverPath + '"')) -WorkingDirectory $projectRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logRoot 'admin-backend.stdout.log') -RedirectStandardError (Join-Path $logRoot 'admin-backend.stderr.log') -PassThru)
    }

    $deadline = [DateTime]::UtcNow.AddMinutes(2)
    $lastMessage = $null
    do {
        $backend = Get-ServiceResponse ($backendUrl + '/api/studio/status')
        if ($backend) {
            Assert-ProjectResponse $backend 'X-MAERS-Backend' $projectRoot '后端'
            $state = $backend.Content | ConvertFrom-Json
            if ($state.state -eq 'error') { throw $state.message }
            if ($state.state -eq 'ready') { break }
            if ($state.message -ne $lastMessage) {
                Write-Host $state.message
                $lastMessage = $state.message
            }
        }
        if ([DateTime]::UtcNow -ge $deadline) { throw '后端启动超时，请查看 _studio\.local\admin-backend.stderr.log。' }
        Start-Sleep -Milliseconds 100
    } while ($true)

    $frontend = Get-ServiceResponse ($frontendUrl + '/')
    if ($frontend) {
        Assert-ProjectResponse $frontend 'X-MAERS-Frontend' $frontendRoot '前端'
        if ($frontend.Headers['X-MAERS-Page-Lifecycle'] -ne '1' -or
            (Get-ServiceStatusCode ($frontendUrl + '/library/resource-categories.json')) -eq 404) {
            $owners = @(Get-NetTCPConnection -LocalPort 5174 -State Listen | Select-Object -ExpandProperty OwningProcess -Unique)
            if ($owners.Count -ne 1) { throw '无法确认旧前端的监听进程。' }
            $listener = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + [int] $owners[0])
            $commandLine = ([string] $listener.CommandLine).Replace('/', '\')
            if ($listener.Name -ine 'node.exe' -or $commandLine.IndexOf($vitePath, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
                throw '无法确认旧前端由本项目启动，请关闭该前端后重新运行 Maersy.exe。'
            }
            Write-Host '正在重启本项目前端……'
            Stop-Process -Id ([int] $owners[0])
            $frontendDeadline = [DateTime]::UtcNow.AddSeconds(10)
            while (Test-Port 5174) {
                if ([DateTime]::UtcNow -ge $frontendDeadline) { throw '旧前端尚未释放端口 5174。' }
                Start-Sleep -Milliseconds 300
            }
            $frontend = $null
        }
    }
    if (-not $frontend) {
        if (Test-Port 5174) { throw '前端端口 5174 已被占用，请关闭旧服务后重试。' }
        Write-Host '正在启动后台页面……'
        [void] (Start-Process -FilePath $node -ArgumentList @(('"' + $vitePath + '"'), '--host', '127.0.0.1', '--port', '5174', '--strictPort') -WorkingDirectory $frontendRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logRoot 'admin-frontend.stdout.log') -RedirectStandardError (Join-Path $logRoot 'admin-frontend.stderr.log') -PassThru)
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    do {
        $frontend = Get-ServiceResponse ($frontendUrl + '/admin.html')
        if ($frontend) { Assert-ProjectResponse $frontend 'X-MAERS-Frontend' $frontendRoot '前端'; break }
        if ([DateTime]::UtcNow -ge $deadline) { throw '页面启动超时，请查看 _studio\.local\admin-frontend.stderr.log。' }
        Start-Sleep -Milliseconds 100
    } while ($true)
    if (-not $NoBrowser) {
        Wait-StudioStorage $backendUrl $projectRoot
        $adminUrl = $frontendUrl + '/admin.html'
        Push-Location -LiteralPath (Join-Path $projectRoot '_studio')
        try {
            $launchTicket = & $python -B -m services.local_crypto_access
            if ($LASTEXITCODE -eq 0 -and $launchTicket -is [string] -and $launchTicket -cmatch '\A[A-Za-z0-9_-]{43}\z') {
                $adminUrl += '#launch=' + $launchTicket
            }
        } finally { Pop-Location }
        Send-LaunchState @{ url = $adminUrl }
        if (-not $launchPage) { Start-Process $adminUrl }
    }
    Write-Host '管理后台已就绪。关闭最后一个本机 MAERS 页面后，服务会自动退出。'
    exit 0
} catch {
    $message = '启动未完成：' + $_.Exception.Message
    Write-Host $message -ForegroundColor Red
    Send-LaunchState @{ error = $message }
    if (-not $launchPage -and -not $NoBrowser) {
        Add-Type -AssemblyName System.Windows.Forms
        [void] [Windows.Forms.MessageBox]::Show($message, 'Maersy')
    }
    exit 1
} finally {
    if ($launchPage) {
        $launchPage.StandardInput.Close()
        $launchPage.Dispose()
    }
}
