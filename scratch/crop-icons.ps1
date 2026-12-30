Add-Type -AssemblyName System.Drawing
$srcPath = 'C:\Users\shang\.zcode\cli\image-cache\sess_9dbb1325-35e2-4e02-8121-bb0aea059d35\image-961c70cf133013bc9b5699c72efacfb5.png'
$src = [System.Drawing.Image]::FromFile($srcPath)
function CropScale($cx, $cy, $r, $scale, $out) {
  $w = $r * 2; $h = $r * 2
  $rect = New-Object System.Drawing.Rectangle(($cx - $r), ($cy - $r), $w, $h)
  $bmp = New-Object System.Drawing.Bitmap(($w * $scale), ($h * $scale))
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawImage($src, (New-Object System.Drawing.Rectangle(0, 0, ($w * $scale), ($h * $scale))), $rect, [System.Drawing.GraphicsUnit]::Pixel)
  $g.Dispose()
  $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}
# flowchart row2: pentagon-down (#5) and D-shape (#6)
CropScale 327 244 16 9 'E:\workspace\Project\blocknotes\scratch\icon-pentagon.png'
CropScale 372 244 16 9 'E:\workspace\Project\blocknotes\scratch\icon-delay.png'
# flowchart row3 single tag icon
CropScale 147 287 16 9 'E:\workspace\Project\blocknotes\scratch\icon-tag.png'
# network row2: arrows-box (#3) and storage (#6)
CropScale 236 394 16 9 'E:\workspace\Project\blocknotes\scratch\icon-arrows.png'
CropScale 372 394 16 9 'E:\workspace\Project\blocknotes\scratch\icon-storage.png'
# network row3 battery
CropScale 147 437 18 9 'E:\workspace\Project\blocknotes\scratch\icon-battery.png'
$src.Dispose()
