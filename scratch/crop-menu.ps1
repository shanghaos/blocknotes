Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('E:\workspace\Project\blocknotes\scratch\shape-menu.png')
$rect = New-Object System.Drawing.Rectangle(1010, 525, 280, 405)
$scale = 2.6
$bmp = New-Object System.Drawing.Bitmap([int](280 * $scale), [int](405 * $scale))
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.DrawImage($src, (New-Object System.Drawing.Rectangle(0, 0, [int](280 * $scale), [int](405 * $scale))), $rect, [System.Drawing.GraphicsUnit]::Pixel)
$g.Dispose()
$bmp.Save('E:\workspace\Project\blocknotes\scratch\shape-menu-zoom.png', [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose(); $src.Dispose()
