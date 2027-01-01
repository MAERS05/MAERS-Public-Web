# 将桌面启动器源码编译为项目根目录的 Maersy.exe。

$ErrorActionPreference = 'Stop'

function Export-MaersyIcon([string] $sourcePath, [string] $iconPath) {
    Add-Type -AssemblyName WindowsBase, PresentationCore
    [xml] $vector = Get-Content -LiteralPath $sourcePath -Raw
    $svg = $vector.DocumentElement
    $viewBox = $svg.GetAttribute('viewBox') -split '\s+'
    $background = $svg.SelectSingleNode("*[local-name()='rect']")
    $mark = $svg.SelectSingleNode("*[local-name()='path']")
    if ($viewBox.Count -ne 4 -or $viewBox[0] -ne '0' -or $viewBox[1] -ne '0' -or
        $viewBox[2] -ne $viewBox[3] -or !$background -or !$mark -or $mark.HasAttribute('transform')) {
        throw 'Expected the square launcher icon with a rounded rectangle and a path in SVG canvas coordinates.'
    }
    $canvasSize = [double] $viewBox[2]
    $bounds = [Windows.Rect]::new(0, 0, [double] $background.GetAttribute('width'), [double] $background.GetAttribute('height'))
    $radius = [double] $background.GetAttribute('rx')
    $paper = [Windows.Media.SolidColorBrush]::new([Windows.Media.ColorConverter]::ConvertFromString($background.GetAttribute('fill')))
    $ink = [Windows.Media.SolidColorBrush]::new([Windows.Media.ColorConverter]::ConvertFromString($mark.GetAttribute('fill')))
    $geometry = [Windows.Media.Geometry]::Parse($mark.GetAttribute('d'))

    # Render directly from the SVG geometry at every Windows icon size.
    $frames = @(foreach ($size in @(16, 20, 24, 32, 40, 48, 64, 96, 128, 256)) {
        $visual = [Windows.Media.DrawingVisual]::new()
        $drawing = $visual.RenderOpen()
        $scale = $size / $canvasSize
        try {
            $drawing.PushTransform([Windows.Media.ScaleTransform]::new($scale, $scale))
            $drawing.DrawRoundedRectangle($paper, $null, $bounds, $radius, $radius)
            $drawing.DrawGeometry($ink, $null, $geometry)
            $drawing.Pop()
        } finally { $drawing.Close() }

        $bitmap = [Windows.Media.Imaging.RenderTargetBitmap]::new($size, $size, 96, 96, [Windows.Media.PixelFormats]::Pbgra32)
        $bitmap.Render($visual)
        $encoder = [Windows.Media.Imaging.PngBitmapEncoder]::new()
        $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
        $png = [IO.MemoryStream]::new()
        try {
            $encoder.Save($png)
            [PSCustomObject]@{ Size = $size; Png = $png.ToArray() }
        } finally { $png.Dispose() }
    })

    $writer = [IO.BinaryWriter]::new([IO.File]::Create($iconPath))
    try {
        # An ICO has a header, a directory entry for each size, then the image data.
        $writer.Write([uint16] 0)
        $writer.Write([uint16] 1)
        $writer.Write([uint16] $frames.Count)
        $offset = 6 + 16 * $frames.Count
        foreach ($frame in $frames) {
            $dimension = [byte] ($frame.Size % 256)
            $writer.Write($dimension)
            $writer.Write($dimension)
            $writer.Write([uint16] 0)
            $writer.Write([uint16] 1)
            $writer.Write([uint16] 32)
            $writer.Write([uint32] $frame.Png.Length)
            $writer.Write([uint32] $offset)
            $offset += $frame.Png.Length
        }
        foreach ($frame in $frames) {
            $writer.Write([byte[]] $frame.Png)
        }
    } finally {
        $writer.Dispose()
    }
}

$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
    throw 'The Windows .NET Framework C# compiler is unavailable.'
}

$source = Join-Path $PSScriptRoot 'maersy.cs'
$executable = Join-Path $projectRoot 'Maersy.exe'
$iconSource = Join-Path $projectRoot 'frontend\public\pwa\app-icon.svg'
$icon = Join-Path ([IO.Path]::GetTempPath()) ('maersy-' + [Guid]::NewGuid().ToString('N') + '.ico')
try {
    Export-MaersyIcon $iconSource $icon
    & $compiler /nologo /target:winexe /reference:System.Windows.Forms.dll /platform:anycpu /optimize+ /codepage:65001 "/win32icon:$icon" "/out:$executable" $source
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    if (Test-Path -LiteralPath $icon) { Remove-Item -LiteralPath $icon }
}
Write-Output $executable
