# Windows x64. Run npm ci and npm run build before this script.
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$root = (Get-Location).Path
$cache = Join-Path $root 'tmp'
$build = Join-Path $cache ("desktop-" + [Guid]::NewGuid().ToString("N"))
$app = Join-Path $build 'app'
$out = Join-Path $root 'output\releases'
New-Item -ItemType Directory -Path $app,$out -Force | Out-Null
function Get-VerifiedAsset($url,$name,$sha){
    $file = Join-Path $cache $name
    if(!(Test-Path -LiteralPath $file)){ Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $file }
    if((Get-FileHash $file).Hash -ne $sha){ throw "Unexpected checksum: $name" }
}
Get-VerifiedAsset 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.2903.40/microsoft.web.webview2.1.0.2903.40.nupkg' 'webview.zip' 'EF128016DD1E51C59178C827ED5B8AA3322C57AFA8675D930F8109505542AD74'
Get-VerifiedAsset 'https://raw.githubusercontent.com/nodejs/node/v24.15.0/LICENSE' 'node-license.txt' '4573185D56580DA2B890BA34A85A409257640F1C5632EADE4300137266194D18'
$node = (Get-Command node.exe).Source
if((Get-FileHash $node).Hash -ne '3331E1FFE19874215472217C5E94F5A0C6D8E18C4AC7111D3937AA0AD5E9B4A5'){throw 'Use official Node.js Windows x64 24.15.0 to package.'}
Add-Type -AssemblyName System.IO.Compression.FileSystem,System.Drawing
[IO.Compression.ZipFile]::ExtractToDirectory("$cache\webview.zip","$build\sdk")
Copy-Item -LiteralPath $node,"$cache\node-license.txt","$build\sdk\lib\net462\Microsoft.Web.WebView2.Core.dll","$build\sdk\lib\net462\Microsoft.Web.WebView2.WinForms.dll","$build\sdk\build\native\x64\WebView2Loader.dll" -Destination $app
foreach($name in 'LICENSE','NOTICE'){Copy-Item "$build\sdk\$name.txt" "$app\webview-$name.txt"}
foreach($name in 'react','react-dom','scheduler'){Copy-Item "node_modules\$name\LICENSE" "$app\$name-LICENSE.txt"}
# Only the runtime source, built static files and in-memory example. No local settings.
foreach($dir in 'apps\service\src','packages\contracts\src','packages\core\src','packages\storage\src','packages\codex-adapter\src','apps\web\dist','apps\web\dist\assets','scripts','tests\fixtures'){
    New-Item -ItemType Directory -Path "$app\$dir" -Force | Out-Null
    if($dir.EndsWith('src')){Copy-Item "$dir\*.ts" "$app\$dir"}
}
Copy-Item 'apps\web\dist\index.html' "$app\apps\web\dist"
Copy-Item 'apps\web\dist\assets\*.js','apps\web\dist\assets\*.css' "$app\apps\web\dist\assets"
Copy-Item 'scripts\serve-observation-demo.ts' "$app\scripts"
Copy-Item 'tests\fixtures\progress-fixture.ts' "$app\tests\fixtures"
Copy-Item 'package.json' $app
$bitmap = New-Object Drawing.Bitmap 64,64
$g = [Drawing.Graphics]::FromImage($bitmap)
$g.Clear([Drawing.ColorTranslator]::FromHtml('#122337'))
$bar = New-Object Drawing.SolidBrush ([Drawing.ColorTranslator]::FromHtml('#61D9CD'))
$g.FillRectangle($bar,10,31,11,20)
$g.FillRectangle($bar,26,12,11,39)
$g.FillRectangle([Drawing.Brushes]::White,42,21,11,30)
$icon = [Drawing.Icon]::FromHandle($bitmap.GetHicon())
$file = [IO.File]::Create("$build\meter.ico")
$icon.Save($file)
$file.Dispose()
$g.Dispose()
$bitmap.Dispose()
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$common = @('/nologo','/target:winexe','/platform:x64','/codepage:65001','/optimize+',"/win32icon:$build\meter.ico")
& $csc @common "/out:$app\AgentMeter.exe" "/reference:$app\Microsoft.Web.WebView2.Core.dll" "/reference:$app\Microsoft.Web.WebView2.WinForms.dll" desktop\AgentMeter.cs
if($LASTEXITCODE){throw 'App compilation failed'}
[IO.Compression.ZipFile]::CreateFromDirectory($app,"$build\app.zip")
$setup = "$out\AgentMeter-1.2.0-win-x64-Setup.exe"
& $csc @common "/out:$setup" "/resource:$build\app.zip,app.zip" /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll desktop\Setup.cs
if($LASTEXITCODE){throw 'Installer compilation failed'}
Write-Output $app
Get-FileHash $setup | Format-List Hash,Path
