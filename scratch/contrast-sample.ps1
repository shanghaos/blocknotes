param(
  [string]$PathA = 'C:\Users\shang\.zcode\cli\image-cache\sess_a30dfe0c-3884-413e-90e2-daa57d5da887\image-da5c6d682ccc3bce0dc373401c95098a.png',
  [string]$PathB = 'C:\Users\shang\.zcode\cli\image-cache\sess_a30dfe0c-3884-413e-90e2-daa57d5da887\image-73ac39e6989e5f5d65a8cdf7340210d8.png'
)
Add-Type -AssemblyName System.Drawing

function Lin([double]$c) { if ($c -le 0.03928) { return $c / 12.92 } else { return [math]::Pow(($c + 0.055) / 1.055, 2.4) } }
function Lum($col) { return 0.2126 * (Lin ($col.R / 255)) + 0.7152 * (Lin ($col.G / 255)) + 0.0722 * (Lin ($col.B / 255)) }
function Hex($col) { return ('#{0:X2}{1:X2}{2:X2}' -f $col.R, $col.G, $col.B) }
function Contrast($c1, $c2) {
  $l1 = Lum $c1; $l2 = Lum $c2
  if ($l1 -lt $l2) { $t = $l1; $l1 = $l2; $l2 = $t }
  return [math]::Round(($l1 + 0.05) / ($l2 + 0.05), 2)
}
function Dist($a, $b) { $dr = $a.R - $b.R; $dg = $a.G - $b.G; $db = $a.B - $b.B; return [math]::Sqrt($dr * $dr + $dg * $dg + $db * $db) }

# region stats: mode colour (background), darkest, lightest, farthest-from-mode
function Region($bmp, $name, $x, $y, $w, $h) {
  $hist = @{}
  $dark = $null; $light = $null
  for ($i = $x; $i -lt $x + $w; $i++) {
    for ($j = $y; $j -lt $y + $h; $j++) {
      $c = $bmp.GetPixel($i, $j)
      $k = ('{0},{1},{2}' -f $c.R, $c.G, $c.B)
      if ($hist.ContainsKey($k)) { $hist[$k]++ } else { $hist[$k] = 1 }
      $l = Lum $c
      if ($null -eq $dark -or $l -lt $dark.L) { $dark = @{ C = $c; L = $l } }
      if ($null -eq $light -or $l -gt $light.L) { $light = @{ C = $c; L = $l } }
    }
  }
  $top = $hist.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 1
  $p = $top.Key -split ','
  $mode = [System.Drawing.Color]::FromArgb([int]$p[0], [int]$p[1], [int]$p[2])
  $far = $null
  for ($i = $x; $i -lt $x + $w; $i++) {
    for ($j = $y; $j -lt $y + $h; $j++) {
      $c = $bmp.GetPixel($i, $j)
      $d = Dist $c $mode
      if ($null -eq $far -or $d -gt $far.D) { $far = @{ C = $c; D = $d } }
    }
  }
  '{0,-20} mode={1} ({2}%) dark={3} [{4}] light={5} [{6}] far={7} [{8}]' -f $name, (Hex $mode), [math]::Round(100 * $top.Value / ($w * $h)), (Hex $dark.C), (Contrast $mode $dark.C), (Hex $light.C), (Contrast $mode $light.C), (Hex $far.C), (Contrast $mode $far.C)
}

# horizontal scan: x positions where the colour changes by more than $thr from the previous pixel
function HScan($bmp, $name, $y, $x0, $x1, $thr) {
  $prev = $bmp.GetPixel($x0, $y); $out = @()
  for ($i = $x0 + 1; $i -le $x1; $i++) {
    $c = $bmp.GetPixel($i, $y)
    if ((Dist $c $prev) -gt $thr) { $out += ('{0}->{1}' -f $i, (Hex $c)) }
    $prev = $c
  }
  '{0,-20} y={1} edges: {2}' -f $name, $y, ($out -join ' ')
}

# vertical scan
function VScan($bmp, $name, $x, $y0, $y1, $thr) {
  $prev = $bmp.GetPixel($x, $y0); $out = @()
  for ($j = $y0 + 1; $j -le $y1; $j++) {
    $c = $bmp.GetPixel($x, $j)
    if ((Dist $c $prev) -gt $thr) { $out += ('{0}->{1}' -f $j, (Hex $c)) }
    $prev = $c
  }
  '{0,-20} x={1} edges: {2}' -f $name, $x, ($out -join ' ')
}

foreach ($pair in @(@('A', $PathA), @('B', $PathB))) {
  $tag = $pair[0]
  $bmp = [System.Drawing.Bitmap]::FromFile($pair[1])
  '=== {0} {1}x{2} ===' -f $tag, $bmp.Width, $bmp.Height
  if ($tag -eq 'A') {
    Region $bmp 'page-bg' 5 400 20 20
    Region $bmp 'hero-card-bg' 200 228 40 14
    Region $bmp 'greeting' 48 210 80 28
    Region $bmp 'meta' 48 247 165 13
    Region $bmp 'search' 48 274 270 32
    Region $bmp 'stamp' 268 210 40 40
    Region $bmp 'logo-tile' 31 149 23 23
    Region $bmp 'space-title' 62 145 55 16
    Region $bmp 'space-status' 62 164 75 13
    Region $bmp 'icon-circle' 50 336 30 30
    Region $bmp 'alert' 200 404 60 22
    Region $bmp 'todo-card' 200 520 60 20
    Region $bmp 'badge' 292 478 28 17
    Region $bmp 'todo-time' 150 506 70 16
    Region $bmp 'section-label' 31 443 30 14
    Region $bmp 'fab' 162 750 38 36
    Region $bmp 'tabbar' 100 748 40 10
    HScan $bmp 'h-space-row' 160 0 370 40
    HScan $bmp 'h-hero-mid' 245 0 370 12
    HScan $bmp 'h-search' 277 0 370 8
    HScan $bmp 'h-tiles' 385 0 370 12
    HScan $bmp 'h-tabbar' 745 0 370 12
    VScan $bmp 'v-x250' 250 85 330 10
    VScan $bmp 'v-x10' 10 85 330 10
  } else {
    Region $bmp 'board-bg' 10 400 30 30
    Region $bmp 'page-bg' 85 400 13 30
    Region $bmp 'red-block' 200 95 120 25
    Region $bmp 'wordmark' 100 122 45 25
    Region $bmp 'top-icons' 444 122 46 22
    Region $bmp 'greeting' 120 180 105 45
    Region $bmp 'meta' 120 230 175 18
    Region $bmp 'search' 122 253 345 40
    Region $bmp 'stamp' 400 180 66 64
    Region $bmp 'icon-circle' 128 330 44 44
    Region $bmp 'alert' 250 415 100 25
    Region $bmp 'todo-card' 300 520 60 20
    Region $bmp 'badge' 432 506 32 22
    Region $bmp 'todo-time' 420 546 46 16
    Region $bmp 'fab' 270 895 46 44
    Region $bmp 'tabbar' 130 900 60 30
    HScan $bmp 'h-wordmark' 135 60 530 40
    HScan $bmp 'h-greeting' 222 60 530 40
    HScan $bmp 'h-meta-top' 231 60 530 14
    HScan $bmp 'h-search' 256 60 530 10
    HScan $bmp 'h-tiles' 388 60 530 12
    HScan $bmp 'h-tabbar' 890 60 530 12
    VScan $bmp 'v-x300' 300 40 330 10
    VScan $bmp 'v-x90' 90 40 330 10
  }
  $bmp.Dispose()
}
