# one-off probe (not tracked): list blocknotes processes with pid / parent / command line.
Get-CimInstance Win32_Process -Filter "Name='blocknotes.exe'" | ForEach-Object {
    '{0} | parent={1} | {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine
}
