Add-Type -AssemblyName System.Drawing
$srcPath = 'C:\Users\shang\.zcode\cli\image-cache\sess_9dbb1325-35e2-4e02-8121-bb0aea059d35\image-961c70cf133013bc9b5699c72efacfb5.png'
$src = [System.Drawing.Image]::FromFile($srcPath)
Write-Output "size: $($src.Width)x$($src.Height)"
function CropScale($x, $y, $w, $h, $scale, $out) {
  $rect = New-Object System.Drawing.Rectangle($x, $y, $w, $h)
  $bmp = New-Object System.Drawing.Bitmap(($w * $scale), ($h * $scale))
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
  $g.DrawImage($src, (New-Object System.Drawing.Rectangle(0, 0, ($w * $scale), ($h * $scale))), $rect, [System.Drawing.GraphicsUnit]::Pixel)
  $g.Dispose()
  $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}
CropScale 115 45 330 220 3 'E:\workspace\Project\blocknotes\scratch\shapes-top.png'
CropScale 115 265 330 210 3 'E:\workspace\Project\blocknotes\scratch\shapes-bottom.png'
$src.Dispose()
