param([string]$Dir, [string]$Manifest)
# 采样截图上的像素点：清单是 [{ file, points: [[x,y],...] }]，逐张逐点打印 RGB
Add-Type -AssemblyName System.Drawing
$m = Get-Content -Raw -LiteralPath $Manifest | ConvertFrom-Json
foreach ($img in $m.manifest) {
  $bmp = [System.Drawing.Bitmap]::FromFile((Join-Path $Dir $img.file))
  $out = @()
  foreach ($p in $img.points) {
    $c = $bmp.GetPixel([int]$p[0], [int]$p[1])
    $out += ("{0:X2}{1:X2}{2:X2}" -f $c.R, $c.G, $c.B)
  }
  "{0}: {1}" -f $img.file, ($out -join " ")
  $bmp.Dispose()
}
