Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Bitmap]::FromFile("E:\workspace\Project\blocknotes\scratch\m-tabbar-kernel2.png")
Write-Host ("src {0}x{1}" -f $src.Width, $src.Height)
# 裁出页签栏区域（CSS 390x844 @2x → 780x1688；胶囊 y=760..832 → 像素 1520..1664，左右留边）
$rect = New-Object System.Drawing.Rectangle(0, 1500, 780, 188)
$crop = $src.Clone($rect, $src.PixelFormat)
$big = New-Object System.Drawing.Bitmap($crop, 1170, 282)
$big.Save("E:\workspace\Project\blocknotes\scratch\m-tabbar-crop.png")
$big.Dispose(); $crop.Dispose(); $src.Dispose()
Write-Host "saved crop"
