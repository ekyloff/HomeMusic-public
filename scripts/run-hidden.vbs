' Launches a PowerShell script completely hidden (no console window flash).
' Usage: wscript.exe //B //NoLogo run-hidden.vbs "<script.ps1>" [args...]
Option Explicit

If WScript.Arguments.Count < 1 Then WScript.Quit 1

Dim psExe, args, i, a, sh, rc
psExe = CreateObject("WScript.Shell").ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe")
args = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & WScript.Arguments(0) & """"

For i = 1 To WScript.Arguments.Count - 1
    a = WScript.Arguments(i)
    If InStr(a, " ") > 0 Or InStr(a, """") > 0 Then
        a = """" & Replace(a, """", "\""") & """"
    End If
    args = args & " " & a
Next

Set sh = CreateObject("WScript.Shell")
rc = sh.Run("""" & psExe & """ " & args, 0, True)
WScript.Quit rc
